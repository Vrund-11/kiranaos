import crypto from 'node:crypto';
import { Writable } from 'node:stream';
import { loadDotEnvFile, loadEnv } from '@kiranaos/config';
import { ERROR_CODES } from '@kiranaos/contracts';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, PINO_REDACT_PATHS } from '../../app.js';
import { createDbClient, type DbClient } from '../../db/client.js';
import { runMigrations } from '../../db/migrate.js';
import {
  inventoryLedger,
  organisations,
  products,
  stockBalances,
  stores,
  users,
} from '../../db/schema/index.js';
import { seedDatabase } from '../../db/seed.js';
import {
  hashPassword,
  hashRefreshToken,
  signAccessToken,
  verifyAccessToken,
  verifyPassword,
} from '../../lib/crypto.js';

loadDotEnvFile();
const testEnv = loadEnv({
  NODE_ENV: 'test',
  RATE_LIMIT_ENABLED: 'false',
  LOG_LEVEL: 'info',
});

async function canConnectPostgres(dsn: string): Promise<boolean> {
  const client = createDbClient(dsn, 1);
  try {
    await client.pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  } finally {
    await client.pool.end().catch(() => undefined);
  }
}

const migrateDsn = testEnv.DATABASE_MIGRATE_URL ?? testEnv.DATABASE_URL;
const dbAvailable = await canConnectPostgres(migrateDsn);
if (process.env.CI === 'true' && !dbAvailable) {
  throw new Error('PostgreSQL must be reachable when running tests in CI.');
}

describe('auth & security unit checks', () => {
  it('hashes and verifies passwords with Argon2id ($argon2id$)', async () => {
    const hashed = await hashPassword('KiranaDev123!');
    expect(hashed.startsWith('$argon2id$')).toBe(true);
    expect(await verifyPassword(hashed, 'KiranaDev123!')).toBe(true);
    expect(await verifyPassword(hashed, 'WrongPassword!')).toBe(false);
  });

  it('signs, verifies, and rejects tampered or expired access JWTs', () => {
    const secret = 'test_secret_with_at_least_32_characters_here';
    const token = signAccessToken(
      {
        sub: 'user-1',
        orgId: 'org-1',
        sid: 'sid-1',
        roleScopes: [{ role: 'CASHIER', storeId: 'store-1' }],
        isPlatformAdmin: false,
      },
      secret,
      60,
    );

    const ok = verifyAccessToken(token, secret);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.claims.sub).toBe('user-1');
      expect(ok.claims.roleScopes).toEqual([{ role: 'CASHIER', storeId: 'store-1' }]);
    }

    const tampered = `${token.slice(0, -4)}xxxx`;
    expect(verifyAccessToken(tampered, secret)).toEqual({ ok: false, reason: 'INVALID' });

    const expired = signAccessToken(
      {
        sub: 'user-1',
        orgId: 'org-1',
        sid: 'sid-1',
        roleScopes: [],
        isPlatformAdmin: false,
      },
      secret,
      -5,
    );
    expect(verifyAccessToken(expired, secret)).toEqual({ ok: false, reason: 'EXPIRED' });
  });

  it('hashes refresh tokens deterministically with HMAC-SHA256 pepper', () => {
    const h1 = hashRefreshToken('pepper-123', 'opaque-token-abc');
    const h2 = hashRefreshToken('pepper-123', 'opaque-token-abc');
    const h3 = hashRefreshToken('pepper-999', 'opaque-token-abc');
    expect(h1).toHaveLength(64);
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
  });

  it('includes mandatory Pino PII and secret redaction paths', () => {
    expect(PINO_REDACT_PATHS).toContain('req.headers.authorization');
    expect(PINO_REDACT_PATHS).toContain('req.headers.cookie');
    expect(PINO_REDACT_PATHS).toContain('res.headers["set-cookie"]');
    expect(PINO_REDACT_PATHS).toContain('*.password');
    expect(PINO_REDACT_PATHS).toContain('*.passwordHash');
    expect(PINO_REDACT_PATHS).toContain('*.phone');
    expect(PINO_REDACT_PATHS).toContain('*.email');
  });
});

describe.skipIf(!dbAvailable)('auth, RBAC, isolation & trigger integration tests', () => {
  let adminClient: DbClient;
  let appClient: DbClient;
  let logLines: string[] = [];
  let app: Awaited<ReturnType<typeof buildApp>>['app'];

  const SEED_STORES = {
    mainBazaar: '20000000-0000-4000-8000-000000000001',
    stationRoad: '20000000-0000-4000-8000-000000000002',
    cornerMain: '20000000-0000-4000-8000-000000000003',
  };

  beforeAll(async () => {
    await runMigrations(migrateDsn);
    adminClient = createDbClient(migrateDsn, 4);
    await seedDatabase(adminClient.db);
    appClient = createDbClient(testEnv.DATABASE_URL, 6);

    const logStream = new Writable({
      write(chunk, _enc, cb) {
        logLines.push(chunk.toString('utf8'));
        cb();
      },
    });

    const built = await buildApp({
      env: testEnv,
      dbClient: appClient,
      redis: null,
      logger: { stream: logStream },
    });
    app = built.app;
  });

  afterAll(async () => {
    await app?.close();
    await appClient?.pool.end();
    await adminClient?.pool.end();
  });

  function extractCookieValue(setCookieHeader: string | string[] | undefined, name: string): string {
    const headers = Array.isArray(setCookieHeader)
      ? setCookieHeader
      : setCookieHeader
        ? [setCookieHeader]
        : [];
    for (const h of headers) {
      const prefix = `${name}=`;
      if (h.startsWith(prefix)) {
        return h.slice(prefix.length).split(';')[0]!;
      }
    }
    throw new Error(`Cookie ${name} not found in Set-Cookie header`);
  }

  async function loginAs(email: string, password = 'KiranaDev123!') {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email, password },
    });
    return res;
  }

  it('serves /health, /api/v1/health, /ready, and OpenAPI /docs/json', async () => {
    const health = await app.inject({ method: 'GET', url: '/api/v1/health' });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toEqual({ status: 'ok' });
    expect(health.headers['x-request-id']).toBeTruthy();

    const ready = await app.inject({ method: 'GET', url: '/api/v1/ready' });
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toMatchObject({ postgres: 'ok' });

    const docs = await app.inject({ method: 'GET', url: '/docs/json' });
    expect(docs.statusCode).toBe(200);
    expect(docs.json()).toMatchObject({ openapi: '3.1.0', info: { title: 'KiranaOS API' } });
  });

  it('registers a new org + store + owner and rejects duplicate registration', async () => {
    const suffix = crypto.randomBytes(4).toString('hex');
    const payload = {
      organisationName: `Test Mart ${suffix}`,
      organisationSlug: `test-mart-${suffix}`,
      storeName: 'Primary Branch',
      storeCode: 'PRI',
      fullName: 'Test Owner',
      email: `owner-${suffix}@example.com`,
      phone: '+919988776655',
      password: 'StrongPassword123!',
    };

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload,
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.accessToken).toBeTypeOf('string');
    expect(body.user.email).toBe(payload.email);
    expect(body.organisation.slug).toBe(payload.organisationSlug);
    expect(body.memberships[0].role).toBe('OWNER');
    expect(res.headers['set-cookie']).toBeTruthy();

    const dup = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload,
    });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error.code).toBe(ERROR_CODES.DUPLICATE_KEY);
  });

  it('authenticates all 6 seeded roles and rejects bad passwords', async () => {
    const emails = [
      'platform@kiranaos.example',
      'owner@lakshmi.example',
      'manager@lakshmi.example',
      'cashier@lakshmi.example',
      'clerk@lakshmi.example',
      'accountant@lakshmi.example',
    ];

    for (const email of emails) {
      const res = await loginAs(email);
      expect(res.statusCode).toBe(200);
      expect(res.json().accessToken).toBeTypeOf('string');
    }

    const bad = await loginAs('cashier@lakshmi.example', 'WrongPass123!');
    expect(bad.statusCode).toBe(401);
    expect(bad.json().error.code).toBe(ERROR_CODES.UNAUTHENTICATED);
  });

  it('SEC-04: rotates refresh tokens, enforces CSRF origin, and revokes entire family on reuse', async () => {
    const loginRes = await loginAs('cashier@lakshmi.example');
    expect(loginRes.statusCode).toBe(200);
    const rt1 = extractCookieValue(loginRes.headers['set-cookie'], 'kirana_rt');

    // Missing Origin and X-Requested-With -> 403
    const csrfMissing = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      cookies: { kirana_rt: rt1 },
    });
    expect(csrfMissing.statusCode).toBe(403);

    // Mismatched Origin -> 403
    const csrfBadOrigin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      headers: { origin: 'https://evil.example' },
      cookies: { kirana_rt: rt1 },
    });
    expect(csrfBadOrigin.statusCode).toBe(403);

    // Valid Origin -> rotates rt1 -> rt2
    const refresh1 = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      headers: { origin: testEnv.WEB_ORIGIN },
      cookies: { kirana_rt: rt1 },
    });
    expect(refresh1.statusCode).toBe(200);
    const rt2 = extractCookieValue(refresh1.headers['set-cookie'], 'kirana_rt');
    const at2 = refresh1.json().accessToken as string;
    expect(rt2).not.toBe(rt1);

    // Reuse old rt1 -> 401 and revokes entire family
    const replay = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      headers: { 'x-requested-with': 'KiranaOS' },
      cookies: { kirana_rt: rt1 },
    });
    expect(replay.statusCode).toBe(401);

    // Now rt2 in the same family must ALSO be rejected
    const rt2AfterRevoke = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      headers: { origin: testEnv.WEB_ORIGIN },
      cookies: { kirana_rt: rt2 },
    });
    expect(rt2AfterRevoke.statusCode).toBe(401);

    // And access token at2 from the revoked session must be rejected
    const meRes = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { authorization: `Bearer ${at2}` },
    });
    expect(meRes.statusCode).toBe(401);
  });

  it('revokes session on logout and invalidates bearer token', async () => {
    const loginRes = await loginAs('manager@lakshmi.example');
    const at = loginRes.json().accessToken as string;
    const rt = extractCookieValue(loginRes.headers['set-cookie'], 'kirana_rt');

    const meBefore = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { authorization: `Bearer ${at}` },
    });
    expect(meBefore.statusCode).toBe(200);
    expect(meBefore.json().user.email).toBe('manager@lakshmi.example');

    const logoutRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: { origin: testEnv.WEB_ORIGIN, authorization: `Bearer ${at}` },
      cookies: { kirana_rt: rt },
    });
    expect(logoutRes.statusCode).toBe(200);

    const meAfter = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { authorization: `Bearer ${at}` },
    });
    expect(meAfter.statusCode).toBe(401);
  });

  it('SEC-01/SEC-02/SEC-03: enforces store-level 403 and cross-org 404 isolation', async () => {
    const cashierLogin = await loginAs('cashier@lakshmi.example');
    const cashierAt = cashierLogin.json().accessToken as string;

    // Own store -> 200
    const ownStore = await app.inject({
      method: 'GET',
      url: `/api/v1/stores/${SEED_STORES.mainBazaar}`,
      headers: { authorization: `Bearer ${cashierAt}` },
    });
    expect(ownStore.statusCode).toBe(200);

    // Other store in same org -> 403 FORBIDDEN
    const otherStore = await app.inject({
      method: 'GET',
      url: `/api/v1/stores/${SEED_STORES.stationRoad}`,
      headers: { authorization: `Bearer ${cashierAt}` },
    });
    expect(otherStore.statusCode).toBe(403);
    expect(otherStore.json().error.code).toBe(ERROR_CODES.FORBIDDEN);

    // Foreign org store -> 404 NOT_FOUND (never leaks existence)
    const foreignStore = await app.inject({
      method: 'GET',
      url: `/api/v1/stores/${SEED_STORES.cornerMain}`,
      headers: { authorization: `Bearer ${cashierAt}` },
    });
    expect(foreignStore.statusCode).toBe(404);
    expect(foreignStore.json().error.code).toBe(ERROR_CODES.NOT_FOUND);

    // Device registration: cashier allowed on own store, 403 on unassigned store, 404 on foreign org
    const devId = `dev_c_${crypto.randomBytes(3).toString('hex')}`;
    const devOk = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/devices',
      headers: { authorization: `Bearer ${cashierAt}` },
      payload: { storeId: SEED_STORES.mainBazaar, deviceId: devId, label: 'Counter 1' },
    });
    expect(devOk.statusCode).toBe(201);

    const devForbidden = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/devices',
      headers: { authorization: `Bearer ${cashierAt}` },
      payload: { storeId: SEED_STORES.stationRoad, deviceId: `${devId}_2`, label: 'Counter 2' },
    });
    expect(devForbidden.statusCode).toBe(403);

    const devForeign = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/devices',
      headers: { authorization: `Bearer ${cashierAt}` },
      payload: { storeId: SEED_STORES.cornerMain, deviceId: `${devId}_3`, label: 'Counter 3' },
    });
    expect(devForeign.statusCode).toBe(404);

    // Accountant cannot register POS device (403)
    const accLogin = await loginAs('accountant@lakshmi.example');
    const accAt = accLogin.json().accessToken as string;
    const accDev = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/devices',
      headers: { authorization: `Bearer ${accAt}` },
      payload: { storeId: SEED_STORES.mainBazaar, deviceId: `${devId}_4`, label: 'Acc Device' },
    });
    expect(accDev.statusCode).toBe(403);

    // Owner sees both org stores in GET /stores
    const ownerLogin = await loginAs('owner@lakshmi.example');
    const ownerStores = await app.inject({
      method: 'GET',
      url: '/api/v1/stores',
      headers: { authorization: `Bearer ${ownerLogin.json().accessToken}` },
    });
    expect(ownerStores.statusCode).toBe(200);
    expect(ownerStores.json().data).toHaveLength(2);
  });

  it('IT-08: blocks inventory_ledger tampering and negative stock on strict stores at DB level', async () => {
    const [ledgerRow] = await appClient.db.select().from(inventoryLedger).limit(1);
    expect(ledgerRow).toBeTruthy();

    const extractPgErr = (err: unknown) => {
      const e = err as { code?: string; message?: string; cause?: { code?: string; message?: string } };
      return e.cause ?? e;
    };

    try {
      await appClient.db
        .update(inventoryLedger)
        .set({ reason: 'tampered' })
        .where(eq(inventoryLedger.id, ledgerRow!.id));
      expect.unreachable('app role must not update inventory_ledger');
    } catch (err) {
      expect(extractPgErr(err).code).toBe('42501');
    }

    try {
      await adminClient.db
        .update(inventoryLedger)
        .set({ reason: 'tampered' })
        .where(eq(inventoryLedger.id, ledgerRow!.id));
      expect.unreachable('append-only trigger must block inventory_ledger update');
    } catch (err) {
      const pgErr = extractPgErr(err);
      expect(pgErr.code).toBe('42501');
      expect(pgErr.message).toMatch(/append-only/);
    }

    const [orgRow] = await adminClient.db
      .select()
      .from(organisations)
      .where(eq(organisations.slug, 'lakshmi-mart'))
      .limit(1);
    const [storeRow] = await adminClient.db
      .select()
      .from(stores)
      .where(eq(stores.id, SEED_STORES.mainBazaar))
      .limit(1);
    const [prodRow] = await adminClient.db
      .select()
      .from(products)
      .where(eq(products.organisationId, orgRow!.id))
      .limit(1);
    const [userRow] = await adminClient.db
      .select()
      .from(users)
      .where(eq(users.email, 'owner@lakshmi.example'))
      .limit(1);
    expect(storeRow?.allowNegativeStock).toBe(false);
    expect(userRow).toBeTruthy();

    try {
      await appClient.db
        .update(stockBalances)
        .set({ quantityOnHand: '-1.0000' })
        .where(eq(stockBalances.productId, prodRow!.id));
      expect.unreachable('strict store must reject negative stock_balances');
    } catch (err) {
      const pgErr = extractPgErr(err);
      expect(pgErr.code).toBe('23514');
      expect(pgErr.message).toMatch(/negative or under-reserved stock/);
    }
  });

  it('SEC-06: redacts secrets and PII from Pino logs', async () => {
    logLines = [];
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: {
        authorization: 'Bearer secret-bearer-should-be-redacted',
        cookie: 'kirana_rt=secret-cookie-should-be-redacted',
      },
      payload: {
        email: 'cashier@lakshmi.example',
        password: 'KiranaDev123!',
      },
    });
    expect(res.statusCode).toBe(200);

    const joined = logLines.join('\n');
    expect(joined).not.toContain('KiranaDev123!');
    expect(joined).not.toContain('secret-bearer-should-be-redacted');
    expect(joined).not.toContain('secret-cookie-should-be-redacted');
  });

  it('invites staff with CSPRNG token, enforces role/store check, and refuses password overwrite on ACTIVE users', async () => {
    const ownerRes = await loginAs('owner@lakshmi.example');
    const ownerAt = ownerRes.json().accessToken as string;

    // Invalid MANAGER without storeId -> 400
    const badInvite = await app.inject({
      method: 'POST',
      url: '/api/v1/staff/invites',
      headers: { authorization: `Bearer ${ownerAt}` },
      payload: {
        email: `bad-mgr-${crypto.randomBytes(3).toString('hex')}@example.com`,
        fullName: 'Bad Mgr',
        role: 'MANAGER',
        storeId: null,
      },
    });
    expect(badInvite.statusCode).toBe(400);

    // Valid invite for new user
    const invEmail = `new-cashier-${crypto.randomBytes(3).toString('hex')}@example.com`;
    const invRes = await app.inject({
      method: 'POST',
      url: '/api/v1/staff/invites',
      headers: { authorization: `Bearer ${ownerAt}` },
      payload: {
        email: invEmail,
        fullName: 'Invited Cashier',
        role: 'CASHIER',
        storeId: SEED_STORES.mainBazaar,
      },
    });
    expect(invRes.statusCode).toBe(201);
    const inviteToken = invRes.json().inviteToken as string;
    expect(inviteToken.length).toBeGreaterThanOrEqual(32);

    // Accept invite activates user
    const accRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/invitations/accept',
      payload: { inviteToken, password: 'NewStrongPass123!' },
    });
    expect(accRes.statusCode).toBe(200);

    // Replay same invite token -> 404
    const replayAcc = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/invitations/accept',
      payload: { inviteToken, password: 'AnotherPass123!' },
    });
    expect(replayAcc.statusCode).toBe(404);

    // Invite already-ACTIVE user to another store -> must authenticate & cannot overwrite password
    const inv2 = await app.inject({
      method: 'POST',
      url: '/api/v1/staff/invites',
      headers: { authorization: `Bearer ${ownerAt}` },
      payload: {
        email: invEmail,
        fullName: 'Invited Cashier',
        role: 'CASHIER',
        storeId: SEED_STORES.stationRoad,
      },
    });
    expect(inv2.statusCode).toBe(201);
    const token2 = inv2.json().inviteToken as string;

    const unauthAccept = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/invitations/accept',
      payload: { inviteToken: token2, password: 'OverwriteAttempt123!' },
    });
    expect(unauthAccept.statusCode).toBe(401);

    const newUserLogin = await loginAs(invEmail, 'NewStrongPass123!');
    expect(newUserLogin.statusCode).toBe(200);
    const newUserAt = newUserLogin.json().accessToken as string;

    const overwriteAttempt = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/invitations/accept',
      headers: { authorization: `Bearer ${newUserAt}` },
      payload: { inviteToken: token2, password: 'OverwriteAttempt123!' },
    });
    expect(overwriteAttempt.statusCode).toBe(403);

    const authAccept = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/invitations/accept',
      headers: { authorization: `Bearer ${newUserAt}` },
      payload: { inviteToken: token2 },
    });
    expect(authAccept.statusCode).toBe(200);

    // Concurrent refresh race -> exactly 1 succeeds, 1 rejects
    const rt = extractCookieValue(newUserLogin.headers['set-cookie'], 'kirana_rt');
    const [r1, r2] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/v1/auth/refresh',
        headers: { origin: testEnv.WEB_ORIGIN },
        cookies: { kirana_rt: rt },
      }),
      app.inject({
        method: 'POST',
        url: '/api/v1/auth/refresh',
        headers: { origin: testEnv.WEB_ORIGIN },
        cookies: { kirana_rt: rt },
      }),
    ]);
    const codes = [r1.statusCode, r2.statusCode].sort((a, b) => a - b);
    expect(codes).toEqual([200, 401]);
  });
});
