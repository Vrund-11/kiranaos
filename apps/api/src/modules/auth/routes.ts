import crypto from 'node:crypto';
import { type Env } from '@kiranaos/config';
import {
  AcceptInvitationRequestSchema,
  DeviceRegistrationRequestSchema,
  ERROR_CODES,
  LoginRequestSchema,
  RegisterRequestSchema,
  type Role,
} from '@kiranaos/contracts';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { type FastifyInstance, type FastifyReply } from 'fastify';
import { type Database } from '../../db/client.js';
import {
  deviceRegistrations,
  memberships,
  organisations,
  refreshSessions,
  stores,
  users,
} from '../../db/schema/index.js';
import {
  generateOpaqueToken,
  hashInviteToken,
  hashIpAddress,
  hashPassword,
  hashRefreshToken,
  signAccessToken,
  verifyPassword,
} from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { type DbTx } from '../../lib/idempotency.js';
import {
  assertCsrfOrigin,
  createAuthHelpers,
  requireStoreAccess,
} from '../../plugins/auth.js';

export const REFRESH_COOKIE_NAME = 'kirana_rt';
const DUMMY_PASSWORD_HASH_PROMISE = hashPassword('KiranaDummyTimingCheck!2026');

function setRefreshCookie(reply: FastifyReply, token: string, env: Env): void {
  reply.setCookie(REFRESH_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/api/v1/auth',
    maxAge: env.REFRESH_TOKEN_TTL_DAYS * 86_400,
    secure: env.NODE_ENV === 'production',
  });
}

function clearRefreshCookie(reply: FastifyReply, env: Env): void {
  reply.clearCookie(REFRESH_COOKIE_NAME, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/api/v1/auth',
    secure: env.NODE_ENV === 'production',
  });
}

function toSlug(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

async function loadUserAuthPayload(db: Database | DbTx, userId: string) {
  const [user] = await db
    .select({
      id: users.id,
      email: users.email,
      fullName: users.fullName,
      phone: users.phone,
      isPlatformAdmin: users.isPlatformAdmin,
      status: users.status,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  if (!user) return null;

  const userMemberships = await db
    .select({
      id: memberships.id,
      organisationId: memberships.organisationId,
      storeId: memberships.storeId,
      role: memberships.role,
      status: memberships.status,
    })
    .from(memberships)
    .where(and(eq(memberships.userId, userId), eq(memberships.status, 'ACTIVE')))
    .orderBy(asc(memberships.createdAt), asc(memberships.id));

  const orgId = userMemberships[0]?.organisationId ?? null;
  let organisation: {
    id: string;
    name: string;
    slug: string;
    currency: string;
    taxMode: string;
    timezone: string;
    status: string;
  } | null = null;

  if (orgId) {
    const [orgRow] = await db
      .select({
        id: organisations.id,
        name: organisations.name,
        slug: organisations.slug,
        currency: organisations.currency,
        taxMode: organisations.taxMode,
        timezone: organisations.timezone,
        status: organisations.status,
      })
      .from(organisations)
      .where(eq(organisations.id, orgId))
      .limit(1);
    organisation = orgRow ?? null;
  }

  return {
    user,
    organisation,
    memberships: userMemberships.map((m) => ({
      ...m,
      role: m.role as Role,
    })),
  };
}

export async function registerAuthRoutes(
  app: FastifyInstance,
  deps: { db: Database; env: Env },
): Promise<void> {
  const { db, env } = deps;
  const { authenticate } = createAuthHelpers(db, env);

  app.post(
    '/register',
    {
      config: {
        rateLimit: {
          max: 5,
          timeWindow: '1 minute',
        },
      },
    },
    async (request, reply) => {
    const body = RegisterRequestSchema.parse(request.body);
    const slug = body.organisationSlug ?? toSlug(body.organisationName);
    if (slug.length < 2) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Invalid organisation slug.');
    }

    const passwordHash = await hashPassword(body.password);
    const rawRefreshToken = generateOpaqueToken();
    const tokenHash = hashRefreshToken(env.JWT_REFRESH_PEPPER, rawRefreshToken);
    const sessionId = crypto.randomUUID();
    const familyId = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + env.REFRESH_TOKEN_TTL_DAYS * 86_400_000);

    const created = await db.transaction(async (tx) => {
      const [existingUser] = await tx
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, body.email))
        .limit(1);
      if (existingUser) {
        throw new AppError(409, ERROR_CODES.DUPLICATE_KEY, 'Email is already registered.');
      }

      const [existingOrg] = await tx
        .select({ id: organisations.id })
        .from(organisations)
        .where(eq(organisations.slug, slug))
        .limit(1);
      if (existingOrg) {
        throw new AppError(409, ERROR_CODES.DUPLICATE_KEY, 'Organisation slug already exists.');
      }

      const [org] = await tx
        .insert(organisations)
        .values({
          name: body.organisationName,
          slug,
          currency: body.currency,
          taxMode: body.taxMode,
          timezone: body.timezone,
        })
        .returning();

      const [store] = await tx
        .insert(stores)
        .values({
          organisationId: org!.id,
          code: body.storeCode,
          name: body.storeName,
          timezone: body.timezone,
        })
        .returning();

      const [user] = await tx
        .insert(users)
        .values({
          email: body.email,
          passwordHash,
          fullName: body.fullName,
          phone: body.phone ?? null,
          status: 'ACTIVE',
          lastLoginAt: new Date(),
        })
        .returning({
          id: users.id,
          email: users.email,
          fullName: users.fullName,
          phone: users.phone,
          isPlatformAdmin: users.isPlatformAdmin,
          status: users.status,
        });

      const [membership] = await tx
        .insert(memberships)
        .values({
          organisationId: org!.id,
          userId: user!.id,
          storeId: null,
          role: 'OWNER',
          status: 'ACTIVE',
        })
        .returning({
          id: memberships.id,
          organisationId: memberships.organisationId,
          storeId: memberships.storeId,
          role: memberships.role,
          status: memberships.status,
        });

      await tx.insert(refreshSessions).values({
        id: sessionId,
        userId: user!.id,
        familyId,
        tokenHash,
        userAgent: request.headers['user-agent']?.slice(0, 255) ?? null,
        ipHash: hashIpAddress(env.JWT_REFRESH_PEPPER, request.ip),
        expiresAt,
      });

      return { org: org!, store: store!, user: user!, membership: membership! };
    });

    const accessToken = signAccessToken(
      {
        sub: created.user.id,
        orgId: created.org.id,
        sid: sessionId,
        roleScopes: [{ role: 'OWNER', storeId: null }],
        isPlatformAdmin: false,
      },
      env.JWT_ACCESS_SECRET,
      env.ACCESS_TOKEN_TTL_SEC,
    );

    setRefreshCookie(reply, rawRefreshToken, env);
    return reply.status(201).send({
      accessToken,
      user: created.user,
      organisation: {
        id: created.org.id,
        name: created.org.name,
        slug: created.org.slug,
        currency: created.org.currency,
        taxMode: created.org.taxMode,
        timezone: created.org.timezone,
        status: created.org.status,
      },
      store: {
        id: created.store.id,
        organisationId: created.store.organisationId,
        code: created.store.code,
        name: created.store.name,
        timezone: created.store.timezone,
        allowNegativeStock: created.store.allowNegativeStock,
      },
      memberships: [created.membership],
    });
  });

  app.post(
    '/login',
    {
      config: {
        rateLimit: {
          max: 10,
          timeWindow: '1 minute',
        },
      },
    },
    async (request, reply) => {
      const body = LoginRequestSchema.parse(request.body);
      const [userRow] = await db
        .select()
        .from(users)
        .where(eq(users.email, body.email))
        .limit(1);

      if (!userRow) {
        const dummyHash = await DUMMY_PASSWORD_HASH_PROMISE;
        await verifyPassword(dummyHash, body.password);
        throw new AppError(401, ERROR_CODES.UNAUTHENTICATED, 'Invalid email or password.');
      }

      const validPassword = await verifyPassword(userRow.passwordHash, body.password);
      if (!validPassword || userRow.status !== 'ACTIVE') {
        throw new AppError(401, ERROR_CODES.UNAUTHENTICATED, 'Invalid email or password.');
      }

      const authData = await loadUserAuthPayload(db, userRow.id);
      if (!authData) {
        throw new AppError(401, ERROR_CODES.UNAUTHENTICATED, 'Invalid email or password.');
      }
      if (authData.organisation && authData.organisation.status !== 'ACTIVE') {
        throw new AppError(403, ERROR_CODES.FORBIDDEN, 'Organisation is suspended.');
      }

      const rawRefreshToken = generateOpaqueToken();
      const tokenHash = hashRefreshToken(env.JWT_REFRESH_PEPPER, rawRefreshToken);
      const sessionId = crypto.randomUUID();
      const familyId = crypto.randomUUID();
      const expiresAt = new Date(Date.now() + env.REFRESH_TOKEN_TTL_DAYS * 86_400_000);

      await db.transaction(async (tx) => {
        await tx.insert(refreshSessions).values({
          id: sessionId,
          userId: userRow.id,
          familyId,
          tokenHash,
          deviceId: body.deviceId ?? null,
          userAgent: request.headers['user-agent']?.slice(0, 255) ?? null,
          ipHash: hashIpAddress(env.JWT_REFRESH_PEPPER, request.ip),
          expiresAt,
        });
        await tx
          .update(users)
          .set({ lastLoginAt: new Date() })
          .where(eq(users.id, userRow.id));
      });

      const accessToken = signAccessToken(
        {
          sub: authData.user.id,
          orgId: authData.organisation?.id ?? null,
          sid: sessionId,
          roleScopes: authData.memberships.map((m) => ({
            role: m.role,
            storeId: m.storeId,
          })),
          isPlatformAdmin: authData.user.isPlatformAdmin,
        },
        env.JWT_ACCESS_SECRET,
        env.ACCESS_TOKEN_TTL_SEC,
      );

      setRefreshCookie(reply, rawRefreshToken, env);
      return reply.status(200).send({
        accessToken,
        user: authData.user,
        organisation: authData.organisation,
        memberships: authData.memberships,
      });
    },
  );

  app.post('/refresh', async (request, reply) => {
    assertCsrfOrigin(request, env);

    const rawToken = request.cookies?.[REFRESH_COOKIE_NAME];
    if (!rawToken) {
      throw new AppError(401, ERROR_CODES.UNAUTHENTICATED, 'Missing refresh session cookie.');
    }

    const tokenHash = hashRefreshToken(env.JWT_REFRESH_PEPPER, rawToken);
    const nextRawToken = generateOpaqueToken();
    const nextTokenHash = hashRefreshToken(env.JWT_REFRESH_PEPPER, nextRawToken);
    const nextSessionId = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + env.REFRESH_TOKEN_TTL_DAYS * 86_400_000);

    const txResult = await db.transaction(async (tx) => {
      const [session] = await tx
        .select()
        .from(refreshSessions)
        .where(eq(refreshSessions.tokenHash, tokenHash))
        .for('update')
        .limit(1);

      if (!session) {
        return { status: 'INVALID' as const };
      }

      if (session.revokedAt !== null) {
        await tx
          .update(refreshSessions)
          .set({ revokedAt: new Date() })
          .where(and(eq(refreshSessions.familyId, session.familyId), isNull(refreshSessions.revokedAt)));
        return {
          status: 'REUSE' as const,
          familyId: session.familyId,
          userId: session.userId,
        };
      }

      if (session.expiresAt <= new Date()) {
        await tx
          .update(refreshSessions)
          .set({ revokedAt: new Date() })
          .where(and(eq(refreshSessions.id, session.id), isNull(refreshSessions.revokedAt)));
        return { status: 'EXPIRED' as const };
      }

      const authData = await loadUserAuthPayload(tx, session.userId);
      if (!authData || authData.user.status !== 'ACTIVE') {
        return { status: 'INACTIVE' as const };
      }
      if (authData.organisation && authData.organisation.status !== 'ACTIVE') {
        return { status: 'ORG_SUSPENDED' as const };
      }

      await tx.insert(refreshSessions).values({
        id: nextSessionId,
        userId: session.userId,
        familyId: session.familyId,
        tokenHash: nextTokenHash,
        deviceId: session.deviceId,
        userAgent: request.headers['user-agent']?.slice(0, 255) ?? null,
        ipHash: hashIpAddress(env.JWT_REFRESH_PEPPER, request.ip),
        expiresAt,
      });

      const [revokedRow] = await tx
        .update(refreshSessions)
        .set({ revokedAt: new Date(), replacedById: nextSessionId })
        .where(and(eq(refreshSessions.id, session.id), isNull(refreshSessions.revokedAt)))
        .returning({ id: refreshSessions.id });

      if (!revokedRow) {
        return {
          status: 'REUSE' as const,
          familyId: session.familyId,
          userId: session.userId,
        };
      }

      return { status: 'OK' as const, authData };
    });

    if (txResult.status === 'INVALID') {
      clearRefreshCookie(reply, env);
      throw new AppError(401, ERROR_CODES.UNAUTHENTICATED, 'Invalid refresh session.');
    }
    if (txResult.status === 'REUSE') {
      request.log.warn(
        { event: 'auth.refresh_reuse_detected', familyId: txResult.familyId, userId: txResult.userId },
        'Refresh token reuse detected; revoked token family',
      );
      clearRefreshCookie(reply, env);
      throw new AppError(401, ERROR_CODES.UNAUTHENTICATED, 'Refresh token reuse detected.');
    }
    if (txResult.status === 'EXPIRED') {
      clearRefreshCookie(reply, env);
      throw new AppError(401, ERROR_CODES.TOKEN_EXPIRED, 'Refresh session expired.');
    }
    if (txResult.status === 'INACTIVE') {
      clearRefreshCookie(reply, env);
      throw new AppError(401, ERROR_CODES.UNAUTHENTICATED, 'User account is inactive.');
    }
    if (txResult.status === 'ORG_SUSPENDED') {
      clearRefreshCookie(reply, env);
      throw new AppError(403, ERROR_CODES.FORBIDDEN, 'Organisation is suspended.');
    }

    const { authData } = txResult;
    const accessToken = signAccessToken(
      {
        sub: authData.user.id,
        orgId: authData.organisation?.id ?? null,
        sid: nextSessionId,
        roleScopes: authData.memberships.map((m) => ({
          role: m.role,
          storeId: m.storeId,
        })),
        isPlatformAdmin: authData.user.isPlatformAdmin,
      },
      env.JWT_ACCESS_SECRET,
      env.ACCESS_TOKEN_TTL_SEC,
    );

    setRefreshCookie(reply, nextRawToken, env);
    return reply.status(200).send({
      accessToken,
      user: authData.user,
      organisation: authData.organisation,
      memberships: authData.memberships,
    });
  });

  app.post('/logout', async (request, reply) => {
    assertCsrfOrigin(request, env);

    const rawToken = request.cookies?.[REFRESH_COOKIE_NAME];
    if (rawToken) {
      const tokenHash = hashRefreshToken(env.JWT_REFRESH_PEPPER, rawToken);
      await db
        .update(refreshSessions)
        .set({ revokedAt: new Date() })
        .where(eq(refreshSessions.tokenHash, tokenHash));
    }

    const authHeader = request.headers.authorization;
    if (authHeader?.startsWith('Bearer ')) {
      try {
        await authenticate(request, reply);
        if (request.auth?.sessionId) {
          await db
            .update(refreshSessions)
            .set({ revokedAt: new Date() })
            .where(eq(refreshSessions.id, request.auth.sessionId));
        }
      } catch {
        // Best-effort bearer revocation on logout; cookie session already cleared
      }
    }

    clearRefreshCookie(reply, env);
    return reply.status(200).send({ ok: true });
  });

  app.get('/me', { preHandler: [authenticate] }, async (request, reply) => {
    const authData = await loadUserAuthPayload(db, request.auth!.userId);
    if (!authData) {
      throw new AppError(401, ERROR_CODES.UNAUTHENTICATED, 'User not found.');
    }
    return reply.status(200).send(authData);
  });

  app.post('/devices', { preHandler: [authenticate] }, async (request, reply) => {
    const body = DeviceRegistrationRequestSchema.parse(request.body);
    await requireStoreAccess(db, request.auth!, body.storeId, ['OWNER', 'MANAGER', 'CASHIER']);

    const [existing] = await db
      .select()
      .from(deviceRegistrations)
      .where(
        and(
          eq(deviceRegistrations.organisationId, request.auth!.orgId!),
          eq(deviceRegistrations.deviceId, body.deviceId),
        ),
      )
      .limit(1);

    if (existing && existing.storeId !== body.storeId) {
      throw new AppError(
        409,
        ERROR_CODES.DUPLICATE_KEY,
        'Device ID is already registered to another store.',
      );
    }

    if (existing) {
      const [updated] = await db
        .update(deviceRegistrations)
        .set({ label: body.label, status: 'ACTIVE', updatedAt: new Date() })
        .where(eq(deviceRegistrations.id, existing.id))
        .returning();
      return reply.status(201).send(updated);
    }

    const [created] = await db
      .insert(deviceRegistrations)
      .values({
        organisationId: request.auth!.orgId!,
        storeId: body.storeId,
        deviceId: body.deviceId,
        label: body.label,
      })
      .returning();

    return reply.status(201).send(created);
  });

  app.post(
    '/invitations/accept',
    {
      config: {
        rateLimit: {
          max: 5,
          timeWindow: '1 minute',
        },
      },
    },
    async (request, reply) => {
      const body = AcceptInvitationRequestSchema.parse(request.body);
      const tokenHash = hashInviteToken(env.JWT_REFRESH_PEPPER, body.inviteToken);

      const authHeader = request.headers.authorization;
      if (authHeader?.startsWith('Bearer ')) {
        await authenticate(request, reply);
      }

      const acceptedId = await db.transaction(async (tx) => {
        const [membership] = await tx
          .select()
          .from(memberships)
          .where(and(eq(memberships.inviteTokenHash, tokenHash), eq(memberships.status, 'INVITED')))
          .for('update')
          .limit(1);

        if (
          !membership ||
          !membership.inviteExpiresAt ||
          membership.inviteExpiresAt <= new Date()
        ) {
          throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Invitation not found or expired.');
        }

        const [user] = await tx
          .select()
          .from(users)
          .where(eq(users.id, membership.userId))
          .for('update')
          .limit(1);

        if (!user || user.status === 'SUSPENDED') {
          throw new AppError(403, ERROR_CODES.FORBIDDEN, 'User account is suspended.');
        }

        if (user.status === 'ACTIVE') {
          if (!request.auth || request.auth.userId !== user.id) {
            throw new AppError(
              401,
              ERROR_CODES.UNAUTHENTICATED,
              'Active users must authenticate to accept an invitation.',
            );
          }
          if (body.password !== undefined) {
            throw new AppError(
              403,
              ERROR_CODES.FORBIDDEN,
              'Cannot overwrite password for an already-active user.',
            );
          }
        } else {
          if (!body.password) {
            throw new AppError(
              400,
              ERROR_CODES.VALIDATION_ERROR,
              'Password is required to activate invited account.',
            );
          }
          const passwordHash = await hashPassword(body.password);
          await tx
            .update(users)
            .set({
              passwordHash,
              status: 'ACTIVE',
              ...(body.fullName ? { fullName: body.fullName } : {}),
            })
            .where(eq(users.id, user.id));
        }

        await tx
          .update(memberships)
          .set({
            status: 'ACTIVE',
            inviteTokenHash: null,
            inviteExpiresAt: null,
          })
          .where(eq(memberships.id, membership.id));

        return membership.id;
      });

      return reply.status(200).send({ ok: true, membershipId: acceptedId });
    },
  );
}
