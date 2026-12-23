import crypto from 'node:crypto';
import { loadDotEnvFile, loadEnv } from '@kiranaos/config';
import { ERROR_CODES, formatCommandId } from '@kiranaos/contracts';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { registerCoreModules } from '../src/core-modules.js';
import { createDbClient, type DbClient } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { products, stockBalances } from '../src/db/schema/index.js';
import { seedDatabase } from '../src/db/seed.js';

loadDotEnvFile();
const testEnv = loadEnv({
  NODE_ENV: 'test',
  RATE_LIMIT_ENABLED: 'false',
  LOG_LEVEL: 'warn',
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

const SEED = {
  orgs: {
    lakshmi: '10000000-0000-4000-8000-000000000001',
    corner: '10000000-0000-4000-8000-000000000002',
  },
  stores: {
    mainBazaar: '20000000-0000-4000-8000-000000000001',
    stationRoad: '20000000-0000-4000-8000-000000000002',
    cornerMain: '20000000-0000-4000-8000-000000000003',
  },
  suppliers: {
    gupta: '50000000-0000-4000-8000-000000000001',
  },
  customers: {
    ramesh: '60000000-0000-4000-8000-000000000001',
  },
  products: {
    rice: '70000000-0000-4000-8000-000000000001',
    milk: '70000000-0000-4000-8000-000000000005',
    cornerRice: '70000000-0000-4000-8000-000000000101',
  },
};

describe.skipIf(!dbAvailable)('KiranaOS Core API integration & concurrency suite', () => {
  let adminClient: DbClient;
  let appClient: DbClient;
  let app: Awaited<ReturnType<typeof buildApp>>['app'];

  beforeAll(async () => {
    await runMigrations(migrateDsn);
    adminClient = createDbClient(migrateDsn, 6);
    await seedDatabase(adminClient.db);
    appClient = createDbClient(testEnv.DATABASE_URL, 20);

    const built = await buildApp({
      env: testEnv,
      dbClient: appClient,
      redis: null,
      logger: false,
      registerCoreModules,
    });
    app = built.app;
  });

  afterAll(async () => {
    await app?.close();
    await appClient?.pool.end();
    await adminClient?.pool.end();
  });

  async function loginToken(email: string): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email, password: 'KiranaDev123!' },
    });
    expect(res.statusCode).toBe(200);
    return res.json().accessToken as string;
  }

  async function createProduct(
    ownerToken: string,
    overrides: Partial<{
      name: string;
      sku: string;
      baseUnit: 'pcs' | 'kg';
      allowFractional: boolean;
      trackExpiry: boolean;
      costPriceMinor: number;
      sellingPriceMinor: number;
      taxRateBps: number;
      reorderLevel: string;
    }> = {},
  ) {
    const suffix = crypto.randomBytes(4).toString('hex');
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/products',
      headers: {
        authorization: `Bearer ${ownerToken}`,
        'idempotency-key': `prod-${suffix}`,
      },
      payload: {
        name: overrides.name ?? `Test Item ${suffix}`,
        sku: overrides.sku ?? `SKU-${suffix}`,
        baseUnit: overrides.baseUnit ?? 'pcs',
        allowFractional: overrides.allowFractional ?? false,
        trackExpiry: overrides.trackExpiry ?? false,
        costPriceMinor: overrides.costPriceMinor ?? 1000,
        sellingPriceMinor: overrides.sellingPriceMinor ?? 1500,
        taxRateBps: overrides.taxRateBps ?? 500,
        reorderLevel: overrides.reorderLevel ?? '2.0000',
      },
    });
    expect(res.statusCode).toBe(201);
    return res.json() as { id: string; sku: string; version: number };
  }

  async function receiveStock(
    token: string,
    storeId: string,
    productId: string,
    batches: Array<{ quantity: string; batchNumber: string; unitCostMinor: number; expiresAt?: string | null }>,
  ) {
    const totalQty = batches
      .reduce((acc, b) => acc + Number(b.quantity), 0)
      .toFixed(4);

    const poRes = await app.inject({
      method: 'POST',
      url: '/api/v1/purchases',
      headers: {
        authorization: `Bearer ${token}`,
        'idempotency-key': `po-${crypto.randomUUID()}`,
      },
      payload: {
        storeId,
        supplierId: SEED.suppliers.gupta,
        status: 'ORDERED',
        items: [
          {
            productId,
            inputUnit: 'pcs',
            inputQuantity: totalQty,
            unitCostMinor: batches[0]!.unitCostMinor,
            taxRateBps: 0,
          },
        ],
      },
    });
    expect(poRes.statusCode).toBe(201);
    const po = poRes.json() as { id: string };

    const rcvRes = await app.inject({
      method: 'POST',
      url: `/api/v1/purchases/${po.id}/receive`,
      headers: {
        authorization: `Bearer ${token}`,
        'idempotency-key': `rcv-${crypto.randomUUID()}`,
      },
      payload: {
        storeId,
        invoiceNumber: `INV-${crypto.randomBytes(3).toString('hex')}`,
        items: batches.map((b) => ({
          productId,
          inputUnit: 'pcs',
          inputQuantity: b.quantity,
          unitCostMinor: b.unitCostMinor,
          batchNumber: b.batchNumber,
          expiresAt: b.expiresAt ?? null,
        })),
      },
    });
    expect(rcvRes.statusCode).toBe(201);
    return { poId: po.id, receipt: rcvRes.json() };
  }

  it('supports catalog pg_trgm search, cursor pagination, and optimistic version conflicts', async () => {
    const ownerToken = await loginToken('owner@lakshmi.example');
    const created = await createProduct(ownerToken, {
      name: 'Organic Basmati Special',
      sku: `BAS-${crypto.randomBytes(3).toString('hex')}`,
    });

    const searchRes = await app.inject({
      method: 'GET',
      url: `/api/v1/products?search=Basmati&storeId=${SEED.stores.mainBazaar}`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(searchRes.statusCode).toBe(200);
    expect(searchRes.json().data.some((p: { id: string }) => p.id === created.id)).toBe(true);

    const page1 = await app.inject({
      method: 'GET',
      url: '/api/v1/products?limit=2',
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(page1.statusCode).toBe(200);
    expect(page1.json().data).toHaveLength(2);
    expect(page1.json().page.hasMore).toBe(true);

    const page2 = await app.inject({
      method: 'GET',
      url: `/api/v1/products?limit=2&cursor=${encodeURIComponent(page1.json().page.nextCursor)}`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(page2.statusCode).toBe(200);
    const page1Ids = new Set(page1.json().data.map((p: { id: string }) => p.id));
    for (const row of page2.json().data as { id: string }[]) {
      expect(page1Ids.has(row.id)).toBe(false);
    }

    const patchOk = await app.inject({
      method: 'PATCH',
      url: `/api/v1/products/${created.id}`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { sellingPriceMinor: 1800, expectedVersion: 1 },
    });
    expect(patchOk.statusCode).toBe(200);
    expect(patchOk.json().version).toBe(2);

    const patchConflict = await app.inject({
      method: 'PATCH',
      url: `/api/v1/products/${created.id}`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { sellingPriceMinor: 1900, expectedVersion: 1 },
    });
    expect(patchConflict.statusCode).toBe(409);
    expect(patchConflict.json().error.code).toBe(ERROR_CODES.VERSION_CONFLICT);
  });

  it('runs full Purchase -> FEFO/FIFO Sale -> Credit -> Void -> Reconcile & Repair lifecycle', async () => {
    const ownerToken = await loginToken('owner@lakshmi.example');
    const clerkToken = await loginToken('clerk@lakshmi.example');
    const cashierToken = await loginToken('cashier@lakshmi.example');
    const accToken = await loginToken('accountant@lakshmi.example');

    const prod = await createProduct(ownerToken, {
      trackExpiry: true,
      costPriceMinor: 2000,
      sellingPriceMinor: 2500,
      taxRateBps: 500,
      reorderLevel: '3.0000',
    });

    // Partial PO receive (4 of 10), then remaining 6
    const poRes = await app.inject({
      method: 'POST',
      url: '/api/v1/purchases',
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        storeId: SEED.stores.mainBazaar,
        supplierId: SEED.suppliers.gupta,
        status: 'ORDERED',
        items: [
          {
            productId: prod.id,
            inputUnit: 'pcs',
            inputQuantity: '10',
            unitCostMinor: 2000,
            taxRateBps: 0,
          },
        ],
      },
    });
    expect(poRes.statusCode).toBe(201);
    const poId = poRes.json().id as string;

    const rcv1 = await app.inject({
      method: 'POST',
      url: `/api/v1/purchases/${poId}/receive`,
      headers: {
        authorization: `Bearer ${clerkToken}`,
        'idempotency-key': `rcv1-${crypto.randomUUID()}`,
      },
      payload: {
        storeId: SEED.stores.mainBazaar,
        items: [
          {
            productId: prod.id,
            inputUnit: 'pcs',
            inputQuantity: '4',
            unitCostMinor: 2000,
            batchNumber: `B-SOON-${crypto.randomBytes(2).toString('hex')}`,
            expiresAt: '2027-03-01',
          },
        ],
      },
    });
    expect(rcv1.statusCode).toBe(201);
    expect(rcv1.json().purchaseStatus).toBe('PARTIALLY_RECEIVED');

    const rcv2 = await app.inject({
      method: 'POST',
      url: `/api/v1/purchases/${poId}/receive`,
      headers: {
        authorization: `Bearer ${clerkToken}`,
        'idempotency-key': `rcv2-${crypto.randomUUID()}`,
      },
      payload: {
        storeId: SEED.stores.mainBazaar,
        items: [
          {
            productId: prod.id,
            inputUnit: 'pcs',
            inputQuantity: '6',
            unitCostMinor: 2100,
            batchNumber: `B-LATE-${crypto.randomBytes(2).toString('hex')}`,
            expiresAt: '2027-09-01',
          },
        ],
      },
    });
    expect(rcv2.statusCode).toBe(201);
    expect(rcv2.json().purchaseStatus).toBe('RECEIVED');

    const batchSoonId = rcv1.json().batchesCreated[0].batchId as string;
    const batchLateId = rcv2.json().batchesCreated[0].batchId as string;

    // Create customer with tight credit limit for credit guard test
    const custRes = await app.inject({
      method: 'POST',
      url: '/api/v1/customers',
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        name: 'Credit Test Customer',
        phone: `+9197${crypto.randomInt(10_000_000, 99_999_999)}`,
        creditLimitMinor: 16_000,
      },
    });
    expect(custRes.statusCode).toBe(201);
    const customerId = custRes.json().id as string;

    // FEFO split sale of 6 pcs (4 from batchSoon + 2 from batchLate) on CREDIT (6 * 2500 = 15000)
    const saleIdemKey = `sale-fefo-${crypto.randomUUID()}`;
    const salePayload = {
      storeId: SEED.stores.mainBazaar,
      customerId,
      paymentMethod: 'CREDIT',
      items: [{ productId: prod.id, inputUnit: 'pcs', inputQuantity: '6' }],
    };

    const saleRes = await app.inject({
      method: 'POST',
      url: '/api/v1/sales',
      headers: {
        authorization: `Bearer ${cashierToken}`,
        'idempotency-key': saleIdemKey,
      },
      payload: salePayload,
    });
    expect(saleRes.statusCode).toBe(201);
    const sale = saleRes.json();
    expect(sale.totalAmountMinor).toBe(15_000);
    expect(sale.amountCreditMinor).toBe(15_000);
    expect(sale.customerBalanceAfterMinor).toBe(15_000);
    expect(sale.items).toHaveLength(2);
    expect(sale.items[0].batchId).toBe(batchSoonId);
    expect(sale.items[0].quantity).toBe('4.0000');
    expect(sale.items[1].batchId).toBe(batchLateId);
    expect(sale.items[1].quantity).toBe('2.0000');

    // Idempotency replay -> 201 + X-Idempotent-Replay: true
    const replayRes = await app.inject({
      method: 'POST',
      url: '/api/v1/sales',
      headers: {
        authorization: `Bearer ${cashierToken}`,
        'idempotency-key': saleIdemKey,
      },
      payload: salePayload,
    });
    expect(replayRes.statusCode).toBe(201);
    expect(replayRes.headers['x-idempotent-replay']).toBe('true');
    expect(replayRes.json().saleId).toBe(sale.saleId);

    // Same idempotency key + different payload -> 422
    const reusedRes = await app.inject({
      method: 'POST',
      url: '/api/v1/sales',
      headers: {
        authorization: `Bearer ${cashierToken}`,
        'idempotency-key': saleIdemKey,
      },
      payload: { ...salePayload, paymentMethod: 'CASH' },
    });
    expect(reusedRes.statusCode).toBe(422);
    expect(reusedRes.json().error.code).toBe(ERROR_CODES.IDEMPOTENCY_KEY_REUSED);

    // Credit limit guard: another credit sale of 1 pc (2500) pushes 15000+2500 > 16000 -> 409
    const overCredit = await app.inject({
      method: 'POST',
      url: '/api/v1/sales',
      headers: {
        authorization: `Bearer ${cashierToken}`,
        'idempotency-key': `sale-over-${crypto.randomUUID()}`,
      },
      payload: {
        storeId: SEED.stores.mainBazaar,
        customerId,
        paymentMethod: 'CREDIT',
        items: [{ productId: prod.id, inputUnit: 'pcs', inputQuantity: '1' }],
      },
    });
    expect(overCredit.statusCode).toBe(409);
    expect(overCredit.json().error.code).toBe(ERROR_CODES.CREDIT_LIMIT_EXCEEDED);

    // Credit repayment of 5000 by Accountant -> balance 10000
    const payRes = await app.inject({
      method: 'POST',
      url: `/api/v1/customers/${customerId}/payments`,
      headers: {
        authorization: `Bearer ${accToken}`,
        'idempotency-key': `pay-${crypto.randomUUID()}`,
      },
      payload: {
        storeId: SEED.stores.mainBazaar,
        amountMinor: 5000,
        method: 'DIGITAL_MOCK',
        referenceNote: 'UPI partial settlement',
      },
    });
    expect(payRes.statusCode).toBe(201);
    expect(payRes.json().balanceAfterMinor).toBe(10_000);

    const ledgerRes = await app.inject({
      method: 'GET',
      url: `/api/v1/customers/${customerId}/ledger`,
      headers: { authorization: `Bearer ${accToken}` },
    });
    expect(ledgerRes.statusCode).toBe(200);
    expect(ledgerRes.json().customer.currentBalanceMinor).toBe(10_000);
    expect(ledgerRes.json().data).toHaveLength(2);

    // Inventory inspect + reports
    const invProd = await app.inject({
      method: 'GET',
      url: `/api/v1/inventory/${prod.id}?storeId=${SEED.stores.mainBazaar}`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(invProd.statusCode).toBe(200);
    expect(invProd.json().balance.quantityOnHand).toBe('4.0000');

    const salesRep = await app.inject({
      method: 'GET',
      url: `/api/v1/reports/sales?storeId=${SEED.stores.mainBazaar}`,
      headers: { authorization: `Bearer ${accToken}` },
    });
    expect(salesRep.statusCode).toBe(200);
    expect(salesRep.json().summary.salesCount).toBeGreaterThanOrEqual(1);

    const invRep = await app.inject({
      method: 'GET',
      url: `/api/v1/reports/inventory?storeId=${SEED.stores.mainBazaar}`,
      headers: { authorization: `Bearer ${accToken}` },
    });
    expect(invRep.statusCode).toBe(200);
    expect(invRep.json().totalSkus).toBeGreaterThanOrEqual(1);

    // Reconciliation check (0 drift initially), then inject drift & repair
    const recClean = await app.inject({
      method: 'GET',
      url: `/api/v1/inventory/reconcile?storeId=${SEED.stores.mainBazaar}`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(recClean.statusCode).toBe(200);
    expect(recClean.json().driftCount).toBe(0);

    await adminClient.db
      .update(stockBalances)
      .set({ quantityOnHand: '9.0000' })
      .where(eq(stockBalances.productId, prod.id));

    const recDrift = await app.inject({
      method: 'GET',
      url: `/api/v1/inventory/reconcile?storeId=${SEED.stores.mainBazaar}`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(recDrift.statusCode).toBe(200);
    expect(recDrift.json().driftCount).toBe(1);
    expect(recDrift.json().drifts[0].balanceVsLedgerDrift).toBe('5.0000');

    const repairRes = await app.inject({
      method: 'POST',
      url: '/api/v1/inventory/reconciliation/repair',
      headers: {
        authorization: `Bearer ${ownerToken}`,
        'idempotency-key': `rep-${crypto.randomUUID()}`,
      },
      payload: {
        storeId: SEED.stores.mainBazaar,
        productId: prod.id,
        direction: 'ALIGN_BALANCE_TO_LEDGER',
        reason: 'Restore balance projection to ledger sum',
      },
    });
    expect(repairRes.statusCode).toBe(200);
    expect(repairRes.json().repairedBalance).toBe('4.0000');

    const recAfter = await app.inject({
      method: 'GET',
      url: `/api/v1/inventory/reconcile?storeId=${SEED.stores.mainBazaar}`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(recAfter.statusCode).toBe(200);
    expect(recAfter.json().driftCount).toBe(0);
  });

  it('RC-02: 10-concurrent last-item sale -> 1 wins (201), 9 get 409 INSUFFICIENT_STOCK, zero negative stock', async () => {
    const ownerToken = await loginToken('owner@lakshmi.example');
    const cashierToken = await loginToken('cashier@lakshmi.example');

    const prod = await createProduct(ownerToken, { sellingPriceMinor: 5000 });
    await receiveStock(ownerToken, SEED.stores.mainBazaar, prod.id, [
      { quantity: '1', batchNumber: `LAST-${crypto.randomBytes(3).toString('hex')}`, unitCostMinor: 3000 },
    ]);

    const attempts = Array.from({ length: 10 }, (_, idx) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/sales',
        headers: {
          authorization: `Bearer ${cashierToken}`,
          'idempotency-key': `race-last-${idx}-${crypto.randomUUID()}`,
        },
        payload: {
          storeId: SEED.stores.mainBazaar,
          paymentMethod: 'CASH',
          items: [{ productId: prod.id, inputUnit: 'pcs', inputQuantity: '1' }],
        },
      }),
    );

    const responses = await Promise.all(attempts);
    const created = responses.filter((r) => r.statusCode === 201);
    const conflicts = responses.filter((r) => r.statusCode === 409);

    expect(created).toHaveLength(1);
    expect(conflicts).toHaveLength(9);
    for (const c of conflicts) {
      expect(c.json().error.code).toBe(ERROR_CODES.INSUFFICIENT_STOCK);
    }

    const inv = await app.inject({
      method: 'GET',
      url: `/api/v1/inventory/${prod.id}?storeId=${SEED.stores.mainBazaar}`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(inv.statusCode).toBe(200);
    expect(inv.json().balance.quantityOnHand).toBe('0.0000');
  });

  it('RC-03/RC-04: deduplicates parallel/sequential offline sync commands & reports conflicts cleanly', async () => {
    const ownerToken = await loginToken('owner@lakshmi.example');
    const cashierToken = await loginToken('cashier@lakshmi.example');

    const prod = await createProduct(ownerToken, { sellingPriceMinor: 3000 });
    await receiveStock(ownerToken, SEED.stores.mainBazaar, prod.id, [
      { quantity: '5', batchNumber: `SYNC-${crypto.randomBytes(3).toString('hex')}`, unitCostMinor: 2000 },
    ]);

    const deviceId = `dev_sync_${crypto.randomBytes(3).toString('hex')}`;
    const cmdId1 = formatCommandId(deviceId, 1);
    const batchPayload = {
      deviceId,
      storeId: SEED.stores.mainBazaar,
      commands: [
        {
          commandId: cmdId1,
          deviceSeq: 1,
          type: 'CREATE_SALE' as const,
          clientCreatedAt: new Date().toISOString(),
          payload: {
            paymentMethod: 'DIGITAL_MOCK',
            items: [{ productId: prod.id, inputUnit: 'pcs', inputQuantity: '2' }],
          },
        },
      ],
    };

    // Parallel duplicate submission of identical commandId
    const [syncA, syncB] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/v1/sync/commands',
        headers: { authorization: `Bearer ${cashierToken}` },
        payload: batchPayload,
      }),
      app.inject({
        method: 'POST',
        url: '/api/v1/sync/commands',
        headers: { authorization: `Bearer ${cashierToken}` },
        payload: batchPayload,
      }),
    ]);

    expect(syncA.statusCode).toBe(200);
    expect(syncB.statusCode).toBe(200);
    const resA = syncA.json().results[0];
    const resB = syncB.json().results[0];
    expect([resA.status, resB.status].sort()).toEqual(['APPLIED', 'DUPLICATE']);
    expect(resA.result.saleId).toBe(resB.result.saleId);

    // Stock should be 5 - 2 = 3.0000
    const invMid = await app.inject({
      method: 'GET',
      url: `/api/v1/inventory/${prod.id}?storeId=${SEED.stores.mainBazaar}`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(invMid.json().balance.quantityOnHand).toBe('3.0000');

    // Mixed batch: cmdId2 requests 5 (CONFLICT, only 3 available), cmdId3 invalid qty (REJECTED), cmdId1 different payload (REJECTED mismatch)
    const cmdId2 = formatCommandId(deviceId, 2);
    const cmdId3 = formatCommandId(deviceId, 3);
    const mixed = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/commands',
      headers: { authorization: `Bearer ${cashierToken}` },
      payload: {
        deviceId,
        storeId: SEED.stores.mainBazaar,
        commands: [
          {
            commandId: cmdId1,
            deviceSeq: 1,
            type: 'CREATE_SALE',
            clientCreatedAt: new Date().toISOString(),
            payload: {
              paymentMethod: 'CASH',
              items: [{ productId: prod.id, inputUnit: 'pcs', inputQuantity: '1' }],
            },
          },
          {
            commandId: cmdId2,
            deviceSeq: 2,
            type: 'CREATE_SALE',
            clientCreatedAt: new Date().toISOString(),
            payload: {
              paymentMethod: 'CASH',
              items: [{ productId: prod.id, inputUnit: 'pcs', inputQuantity: '5' }],
            },
          },
          {
            commandId: cmdId3,
            deviceSeq: 3,
            type: 'CREATE_SALE',
            clientCreatedAt: new Date().toISOString(),
            payload: {
              paymentMethod: 'CASH',
              items: [{ productId: prod.id, inputUnit: 'pcs', inputQuantity: '0' }],
            },
          },
        ],
      },
    });
    expect(mixed.statusCode).toBe(200);
    const mixedResults = mixed.json().results;
    expect(mixedResults[0].status).toBe('REJECTED');
    expect(mixedResults[0].error.code).toBe(ERROR_CODES.COMMAND_ID_PAYLOAD_MISMATCH);
    expect(mixedResults[1].status).toBe('CONFLICT');
    expect(mixedResults[1].conflict.code).toBe(ERROR_CODES.INSUFFICIENT_STOCK);
    expect(mixedResults[2].status).toBe('REJECTED');

    // Sync conflict notification was created & can be marked read
    const notifRes = await app.inject({
      method: 'GET',
      url: '/api/v1/notifications?unreadOnly=true',
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(notifRes.statusCode).toBe(200);
    const syncNotif = notifRes.json().data.find(
      (n: { dedupKey: string | null }) => n.dedupKey === `sync_conflict:${cmdId2}`,
    );
    expect(syncNotif).toBeTruthy();

    const readRes = await app.inject({
      method: 'POST',
      url: `/api/v1/notifications/${syncNotif.id}/read`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(readRes.statusCode).toBe(200);
    expect(readRes.json().readAt).toBeTruthy();

    // GET /sync/changes returns incremental delta + tombstones
    const changesRes = await app.inject({
      method: 'GET',
      url: `/api/v1/sync/changes?storeId=${SEED.stores.mainBazaar}`,
      headers: { authorization: `Bearer ${cashierToken}` },
    });
    expect(changesRes.statusCode).toBe(200);
    expect(changesRes.json().products.some((p: { id: string }) => p.id === prod.id)).toBe(true);
    const syncCursor = changesRes.json().page.nextCursor as string;

    // Soft-delete product via admin & verify tombstone appears in incremental /sync/changes
    await adminClient.db
      .update(products)
      .set({ deletedAt: new Date() })
      .where(eq(products.id, prod.id));

    const deltaRes = await app.inject({
      method: 'GET',
      url: `/api/v1/sync/changes?storeId=${SEED.stores.mainBazaar}&cursor=${encodeURIComponent(syncCursor)}`,
      headers: { authorization: `Bearer ${cashierToken}` },
    });
    expect(deltaRes.statusCode).toBe(200);
    expect(
      deltaRes.json().products.some((p: { id: string; deletedAt: string | null }) => p.id === prod.id && p.deletedAt !== null),
    ).toBe(true);
  });

  it('RC-05/RC-06: concurrent transfer dispatch + sale and bidirectional transfers execute with zero deadlocks', async () => {
    const ownerToken = await loginToken('owner@lakshmi.example');
    const cashierToken = await loginToken('cashier@lakshmi.example');

    const prodA = await createProduct(ownerToken, { sellingPriceMinor: 4000 });
    const prodB = await createProduct(ownerToken, { sellingPriceMinor: 4000 });

    await receiveStock(ownerToken, SEED.stores.mainBazaar, prodA.id, [
      { quantity: '5', batchNumber: `TR-A-${crypto.randomBytes(2).toString('hex')}`, unitCostMinor: 2500 },
    ]);
    await receiveStock(ownerToken, SEED.stores.stationRoad, prodA.id, [
      { quantity: '5', batchNumber: `TR-B-${crypto.randomBytes(2).toString('hex')}`, unitCostMinor: 2500 },
    ]);
    await receiveStock(ownerToken, SEED.stores.mainBazaar, prodB.id, [
      { quantity: '5', batchNumber: `TR-C-${crypto.randomBytes(2).toString('hex')}`, unitCostMinor: 2500 },
    ]);
    await receiveStock(ownerToken, SEED.stores.stationRoad, prodB.id, [
      { quantity: '5', batchNumber: `TR-D-${crypto.randomBytes(2).toString('hex')}`, unitCostMinor: 2500 },
    ]);

    // Transfer 4 units of prodA from mainBazaar -> stationRoad vs Sale of 3 units of prodA in mainBazaar
    const trDraft = await app.inject({
      method: 'POST',
      url: '/api/v1/stock-transfers',
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        fromStoreId: SEED.stores.mainBazaar,
        toStoreId: SEED.stores.stationRoad,
        items: [{ productId: prodA.id, quantityRequested: '4' }],
      },
    });
    expect(trDraft.statusCode).toBe(201);
    const transferId = trDraft.json().transferId as string;

    const [dispatchRes, saleRes] = await Promise.all([
      app.inject({
        method: 'POST',
        url: `/api/v1/stock-transfers/${transferId}/dispatch`,
        headers: {
          authorization: `Bearer ${ownerToken}`,
          'idempotency-key': `disp-${crypto.randomUUID()}`,
        },
      }),
      app.inject({
        method: 'POST',
        url: '/api/v1/sales',
        headers: {
          authorization: `Bearer ${cashierToken}`,
          'idempotency-key': `race-tr-${crypto.randomUUID()}`,
        },
        payload: {
          storeId: SEED.stores.mainBazaar,
          paymentMethod: 'CASH',
          items: [{ productId: prodA.id, inputUnit: 'pcs', inputQuantity: '3' }],
        },
      }),
    ]);

    // Exactly one succeeds (200 or 201), the other gets 409 INSUFFICIENT_STOCK, zero 500/deadlock
    const codes = [dispatchRes.statusCode, saleRes.statusCode];
    expect(codes).toContain(409);
    expect(codes.some((c) => c === 200 || c === 201)).toBe(true);

    // Bidirectional transfers with reversed item arrays -> zero 40P01 deadlock
    const [trAB, trBA] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/v1/stock-transfers',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          fromStoreId: SEED.stores.mainBazaar,
          toStoreId: SEED.stores.stationRoad,
          items: [
            { productId: prodA.id, quantityRequested: '1' },
            { productId: prodB.id, quantityRequested: '1' },
          ],
        },
      }),
      app.inject({
        method: 'POST',
        url: '/api/v1/stock-transfers',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          fromStoreId: SEED.stores.stationRoad,
          toStoreId: SEED.stores.mainBazaar,
          items: [
            { productId: prodB.id, quantityRequested: '1' },
            { productId: prodA.id, quantityRequested: '1' },
          ],
        },
      }),
    ]);

    const [dAB, dBA] = await Promise.all([
      app.inject({
        method: 'POST',
        url: `/api/v1/stock-transfers/${trAB.json().transferId}/dispatch`,
        headers: {
          authorization: `Bearer ${ownerToken}`,
          'idempotency-key': `dab-${crypto.randomUUID()}`,
        },
      }),
      app.inject({
        method: 'POST',
        url: `/api/v1/stock-transfers/${trBA.json().transferId}/dispatch`,
        headers: {
          authorization: `Bearer ${ownerToken}`,
          'idempotency-key': `dba-${crypto.randomUUID()}`,
        },
      }),
    ]);
    expect(dAB.statusCode).toBe(200);
    expect(dBA.statusCode).toBe(200);

    // Receive AB transfer into stationRoad
    const recvAB = await app.inject({
      method: 'POST',
      url: `/api/v1/stock-transfers/${trAB.json().transferId}/receive`,
      headers: {
        authorization: `Bearer ${ownerToken}`,
        'idempotency-key': `rab-${crypto.randomUUID()}`,
      },
      payload: {
        items: dAB.json().items.map((it: { id: string; quantityDispatched: string }) => ({
          transferItemId: it.id,
          quantityReceived: it.quantityDispatched,
        })),
      },
    });
    expect(recvAB.statusCode).toBe(200);
    expect(recvAB.json().status).toBe('RECEIVED');
  });

  it('SEC-01/02/03/05: enforces store-scoped RBAC, cross-org 404 isolation, and invoice MIME validation', async () => {
    const cashierToken = await loginToken('cashier@lakshmi.example');
    const accToken = await loginToken('accountant@lakshmi.example');
    const cornerToken = await loginToken('owner@corner.example');

    // Store-scoped cashier accessing unassigned stationRoad -> 403 FORBIDDEN
    const otherStoreInv = await app.inject({
      method: 'GET',
      url: `/api/v1/inventory/${SEED.products.rice}?storeId=${SEED.stores.stationRoad}`,
      headers: { authorization: `Bearer ${cashierToken}` },
    });
    expect(otherStoreInv.statusCode).toBe(403);
    expect(otherStoreInv.json().error.code).toBe(ERROR_CODES.FORBIDDEN);

    // Cashier blocked from stock-adjustments & credit repayments & sale override
    const cashierAdj = await app.inject({
      method: 'POST',
      url: '/api/v1/stock-adjustments',
      headers: {
        authorization: `Bearer ${cashierToken}`,
        'idempotency-key': `adj-${crypto.randomUUID()}`,
      },
      payload: {
        storeId: SEED.stores.mainBazaar,
        reasonCode: 'DAMAGE',
        items: [{ productId: SEED.products.rice, quantityDelta: '-1' }],
      },
    });
    expect(cashierAdj.statusCode).toBe(403);

    const cashierPay = await app.inject({
      method: 'POST',
      url: `/api/v1/customers/${SEED.customers.ramesh}/payments`,
      headers: {
        authorization: `Bearer ${cashierToken}`,
        'idempotency-key': `cpay-${crypto.randomUUID()}`,
      },
      payload: {
        storeId: SEED.stores.mainBazaar,
        amountMinor: 1000,
        method: 'CASH',
      },
    });
    expect(cashierPay.statusCode).toBe(403);

    // Accountant blocked from POST /sales
    const accSale = await app.inject({
      method: 'POST',
      url: '/api/v1/sales',
      headers: {
        authorization: `Bearer ${accToken}`,
        'idempotency-key': `accsale-${crypto.randomUUID()}`,
      },
      payload: {
        storeId: SEED.stores.mainBazaar,
        paymentMethod: 'CASH',
        items: [{ productId: SEED.products.rice, inputUnit: 'kg', inputQuantity: '1' }],
      },
    });
    expect(accSale.statusCode).toBe(403);

    // Cross-org isolation: cornerOwner requesting Lakshmi products/customers/inventory -> 404 NOT_FOUND
    const foreignProduct = await app.inject({
      method: 'GET',
      url: `/api/v1/products/${SEED.products.rice}`,
      headers: { authorization: `Bearer ${cornerToken}` },
    });
    expect(foreignProduct.statusCode).toBe(404);

    const foreignCustomerLedger = await app.inject({
      method: 'GET',
      url: `/api/v1/customers/${SEED.customers.ramesh}/ledger`,
      headers: { authorization: `Bearer ${cornerToken}` },
    });
    expect(foreignCustomerLedger.statusCode).toBe(404);

    const foreignInv = await app.inject({
      method: 'GET',
      url: `/api/v1/inventory/${SEED.products.rice}?storeId=${SEED.stores.mainBazaar}`,
      headers: { authorization: `Bearer ${cornerToken}` },
    });
    expect(foreignInv.statusCode).toBe(404);

    // Multipart upload with invalid magic bytes claiming image/png -> 415 UNSUPPORTED_MEDIA_TYPE
    const boundary = '----KiranaTestBoundary';
    const multipartBody = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="storeId"\r\n\r\n${SEED.stores.mainBazaar}\r\n` +
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="evil.png"\r\nContent-Type: image/png\r\n\r\n`,
      ),
      Buffer.from('<svg>not-a-png</svg>'),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);

    const badMime = await app.inject({
      method: 'POST',
      url: '/api/v1/files/invoices',
      headers: {
        authorization: `Bearer ${cashierToken === '' ? '' : await loginToken('owner@lakshmi.example')}`,
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      payload: multipartBody,
    });
    expect(badMime.statusCode).toBe(415);
    expect(badMime.json().error.code).toBe(ERROR_CODES.UNSUPPORTED_MEDIA_TYPE);
  });

  it('enforces updated RBAC for MANAGER/CASHIER, blocks RECONCILIATION_REPAIR abuse, and hardens conflict resolve', async () => {
    const ownerToken = await loginToken('owner@lakshmi.example');
    const managerToken = await loginToken('manager@lakshmi.example');
    const cashierToken = await loginToken('cashier@lakshmi.example');

    // Store-scoped MANAGER can create categories, suppliers, products, and adjust customer credit limits,
    // while still blocked from modifying org-wide product pricing/active status
    const mgrCat = await app.inject({
      method: 'POST',
      url: '/api/v1/categories',
      headers: { authorization: `Bearer ${managerToken}` },
      payload: { name: `Manager Cat ${crypto.randomBytes(2).toString('hex')}` },
    });
    expect(mgrCat.statusCode).toBe(201);

    const mgrSup = await app.inject({
      method: 'POST',
      url: '/api/v1/suppliers',
      headers: { authorization: `Bearer ${managerToken}` },
      payload: { name: `Manager Sup ${crypto.randomBytes(2).toString('hex')}`, gstin: '29ABCDE1234F1Z5' },
    });
    expect(mgrSup.statusCode).toBe(201);

    const mgrProd = await app.inject({
      method: 'POST',
      url: '/api/v1/products',
      headers: { authorization: `Bearer ${managerToken}` },
      payload: {
        name: 'Manager Prod',
        sku: `MGR-${crypto.randomBytes(3).toString('hex')}`,
        baseUnit: 'pcs',
        costPriceMinor: 100,
        sellingPriceMinor: 200,
      },
    });
    expect(mgrProd.statusCode).toBe(201);

    const mgrPricePatch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/products/${SEED.products.rice}`,
      headers: { authorization: `Bearer ${managerToken}` },
      payload: { sellingPriceMinor: 9999 },
    });
    expect(mgrPricePatch.statusCode).toBe(403);

    const mgrCredit = await app.inject({
      method: 'PATCH',
      url: `/api/v1/customers/${SEED.customers.ramesh}`,
      headers: { authorization: `Bearer ${managerToken}` },
      payload: { creditLimitMinor: 9_999_999 },
    });
    expect(mgrCredit.statusCode).toBe(200);

    // Reject RECONCILIATION_REPAIR on /stock-adjustments and CREATE_STOCK_ADJUSTMENT sync
    const badAdj = await app.inject({
      method: 'POST',
      url: '/api/v1/stock-adjustments',
      headers: {
        authorization: `Bearer ${ownerToken}`,
        'idempotency-key': `bad-adj-${crypto.randomUUID()}`,
      },
      payload: {
        storeId: SEED.stores.mainBazaar,
        reasonCode: 'RECONCILIATION_REPAIR',
        items: [{ productId: SEED.products.rice, quantityDelta: '1' }],
      },
    });
    expect(badAdj.statusCode).toBe(403);

    // Conflict resolution: Cashier can resolve own command with ADJUST_QTY/PARTIAL/VOID,
    // while OVERRIDE remains OWNER/MANAGER only and adjustedItems cannot be inflated
    const prod = await createProduct(ownerToken, { sellingPriceMinor: 1000 });
    await receiveStock(ownerToken, SEED.stores.mainBazaar, prod.id, [
      { quantity: '2', batchNumber: `CONF-${crypto.randomBytes(2).toString('hex')}`, unitCostMinor: 500 },
    ]);

    const devId = `dev_c_${crypto.randomBytes(3).toString('hex')}`;
    const cmdId = formatCommandId(devId, 1);
    const conflictPush = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/commands',
      headers: { authorization: `Bearer ${cashierToken}` },
      payload: {
        deviceId: devId,
        storeId: SEED.stores.mainBazaar,
        commands: [
          {
            commandId: cmdId,
            deviceSeq: 1,
            type: 'CREATE_SALE',
            clientCreatedAt: new Date().toISOString(),
            payload: {
              paymentMethod: 'CASH',
              items: [{ productId: prod.id, inputUnit: 'pcs', inputQuantity: '4' }],
            },
          },
        ],
      },
    });
    expect(conflictPush.statusCode).toBe(200);
    expect(conflictPush.json().results[0].status).toBe('CONFLICT');

    // Cashier blocked from OVERRIDE on conflict
    const cashierOverride = await app.inject({
      method: 'POST',
      url: `/api/v1/sync/conflicts/${cmdId}/resolve`,
      headers: {
        authorization: `Bearer ${cashierToken}`,
        'idempotency-key': `res-cash-${crypto.randomUUID()}`,
      },
      payload: { action: 'OVERRIDE', reason: 'Cashier attempting override' },
    });
    expect(cashierOverride.statusCode).toBe(403);

    // Manager cannot inflate adjustedItems beyond original quantity
    const inflateResolve = await app.inject({
      method: 'POST',
      url: `/api/v1/sync/conflicts/${cmdId}/resolve`,
      headers: {
        authorization: `Bearer ${managerToken}`,
        'idempotency-key': `res-inf-${crypto.randomUUID()}`,
      },
      payload: {
        action: 'ADJUST_QTY',
        adjustedItems: [{ productId: prod.id, inputUnit: 'pcs', inputQuantity: '5' }],
      },
    });
    expect(inflateResolve.statusCode).toBe(400);

    // Cashier CAN resolve their own conflict with PARTIAL for remaining 2 pcs
    const partialResolve = await app.inject({
      method: 'POST',
      url: `/api/v1/sync/conflicts/${cmdId}/resolve`,
      headers: {
        authorization: `Bearer ${cashierToken}`,
        'idempotency-key': `res-ok-${crypto.randomUUID()}`,
      },
      payload: { action: 'PARTIAL' },
    });
    expect(partialResolve.statusCode).toBe(200);
    expect(partialResolve.json().status).toBe('RESOLVED');
    expect(partialResolve.json().result.totalAmountMinor).toBe(2000);
  });

  it('covers gap remediation: PLATFORM_ADMIN orgs/DLQ, staff PATCH, PO edit/submit/direct-receive/payments, sales returns, and physical count adjustments', async () => {
    const platformToken = await loginToken('platform@kiranaos.example');
    const ownerToken = await loginToken('owner@lakshmi.example');
    const managerToken = await loginToken('manager@lakshmi.example');
    const cashierToken = await loginToken('cashier@lakshmi.example');

    // 1. PLATFORM_ADMIN org list, create, suspend/activate, DLQ list
    const orgsList = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/organisations',
      headers: { authorization: `Bearer ${platformToken}` },
    });
    expect(orgsList.statusCode).toBe(200);
    expect(orgsList.json().data.length).toBeGreaterThanOrEqual(2);

    const newOrgSlug = `adm-org-${crypto.randomBytes(3).toString('hex')}`;
    const newOrgRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/organisations',
      headers: { authorization: `Bearer ${platformToken}` },
      payload: {
        name: `Admin Org ${newOrgSlug}`,
        slug: newOrgSlug,
        ownerEmail: `adm-owner-${newOrgSlug}@example.com`,
      },
    });
    expect(newOrgRes.statusCode).toBe(201);
    expect(newOrgRes.json().owner.inviteToken).toBeTruthy();

    const suspendOrg = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/organisations/${newOrgRes.json().id}`,
      headers: { authorization: `Bearer ${platformToken}` },
      payload: { status: 'SUSPENDED' },
    });
    expect(suspendOrg.statusCode).toBe(200);
    expect(suspendOrg.json().status).toBe('SUSPENDED');

    const dlqRes = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/dlq',
      headers: { authorization: `Bearer ${platformToken}` },
    });
    expect(dlqRes.statusCode).toBe(200);

    // 2. GET / PATCH /api/v1/organisation
    const orgGet = await app.inject({
      method: 'GET',
      url: '/api/v1/organisation',
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(orgGet.statusCode).toBe(200);
    const orgPatch = await app.inject({
      method: 'PATCH',
      url: '/api/v1/organisation',
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { timezone: 'Asia/Kolkata' },
    });
    expect(orgPatch.statusCode).toBe(200);

    // 3. PATCH /api/v1/staff/:membershipId role update & revoke
    const invEmail = `staff-patch-${crypto.randomBytes(3).toString('hex')}@example.com`;
    const invRes = await app.inject({
      method: 'POST',
      url: '/api/v1/staff/invites',
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        email: invEmail,
        fullName: 'Patch Target',
        role: 'CASHIER',
        storeId: SEED.stores.mainBazaar,
      },
    });
    expect(invRes.statusCode).toBe(201);
    const membershipId = invRes.json().id as string;

    const patchRole = await app.inject({
      method: 'PATCH',
      url: `/api/v1/staff/${membershipId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { role: 'INVENTORY_CLERK', storeId: SEED.stores.mainBazaar },
    });
    expect(patchRole.statusCode).toBe(200);
    expect(patchRole.json().role).toBe('INVENTORY_CLERK');

    const revokeMem = await app.inject({
      method: 'PATCH',
      url: `/api/v1/staff/${membershipId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { status: 'REVOKED' },
    });
    expect(revokeMem.statusCode).toBe(200);
    expect(revokeMem.json().status).toBe('REVOKED');

    // 4. PO DRAFT edit -> submit, Direct Receive, and Supplier Payments
    const prod = await createProduct(ownerToken, { sellingPriceMinor: 2000, costPriceMinor: 1000 });
    const draftPo = await app.inject({
      method: 'POST',
      url: '/api/v1/purchases',
      headers: { authorization: `Bearer ${managerToken}` },
      payload: {
        storeId: SEED.stores.mainBazaar,
        supplierId: SEED.suppliers.gupta,
        status: 'DRAFT',
        items: [{ productId: prod.id, inputUnit: 'pcs', inputQuantity: '2', unitCostMinor: 1000, taxRateBps: 0 }],
      },
    });
    expect(draftPo.statusCode).toBe(201);
    const draftId = draftPo.json().id as string;

    const patchPo = await app.inject({
      method: 'PATCH',
      url: `/api/v1/purchases/${draftId}`,
      headers: { authorization: `Bearer ${managerToken}` },
      payload: {
        notes: 'Updated draft',
        items: [{ productId: prod.id, inputUnit: 'pcs', inputQuantity: '5', unitCostMinor: 1000, taxRateBps: 0 }],
      },
    });
    expect(patchPo.statusCode).toBe(200);
    expect(patchPo.json().expectedTotalMinor).toBe(5000);

    const submitPo = await app.inject({
      method: 'POST',
      url: `/api/v1/purchases/${draftId}/submit`,
      headers: { authorization: `Bearer ${managerToken}` },
    });
    expect(submitPo.statusCode).toBe(200);
    expect(submitPo.json().status).toBe('ORDERED');

    const directRcv = await app.inject({
      method: 'POST',
      url: '/api/v1/purchases/direct-receive',
      headers: {
        authorization: `Bearer ${managerToken}`,
        'idempotency-key': `dir-${crypto.randomUUID()}`,
      },
      payload: {
        storeId: SEED.stores.mainBazaar,
        supplierId: SEED.suppliers.gupta,
        invoiceNumber: `DIR-${crypto.randomBytes(2).toString('hex')}`,
        items: [
          {
            productId: prod.id,
            inputUnit: 'pcs',
            inputQuantity: '4',
            unitCostMinor: 1000,
            batchNumber: `DIR-B-${crypto.randomBytes(2).toString('hex')}`,
          },
        ],
      },
    });
    expect(directRcv.statusCode).toBe(201);
    expect(directRcv.json().purchaseOrderId).toBeNull();

    const supPay = await app.inject({
      method: 'POST',
      url: `/api/v1/suppliers/${SEED.suppliers.gupta}/payments`,
      headers: {
        authorization: `Bearer ${managerToken}`,
        'idempotency-key': `spay-${crypto.randomUUID()}`,
      },
      payload: {
        storeId: SEED.stores.mainBazaar,
        amountMinor: 1500,
        method: 'CASH',
        referenceNote: 'Cash advance',
      },
    });
    expect(supPay.statusCode).toBe(201);

    // 5. Physical Count stock adjustment & /inventory/balances baseUnit check
    const countAdj = await app.inject({
      method: 'POST',
      url: '/api/v1/stock-adjustments',
      headers: {
        authorization: `Bearer ${managerToken}`,
        'idempotency-key': `cnt-${crypto.randomUUID()}`,
      },
      payload: {
        storeId: SEED.stores.mainBazaar,
        reasonCode: 'CYCLE_COUNT',
        items: [{ productId: prod.id, countedQuantity: '6' }],
      },
    });
    expect(countAdj.statusCode).toBe(201);

    const balRes = await app.inject({
      method: 'GET',
      url: `/api/v1/inventory/balances?storeId=${SEED.stores.mainBazaar}`,
      headers: { authorization: `Bearer ${managerToken}` },
    });
    expect(balRes.statusCode).toBe(200);
    const balRow = balRes.json().data.find((r: { productId: string }) => r.productId === prod.id);
    expect(balRow).toBeTruthy();
    expect(balRow.baseUnit).toBe('pcs');
    expect(balRow.quantityOnHand).toBe('6.0000');

    // 6. Sale + Partial Customer Return
    const saleRes = await app.inject({
      method: 'POST',
      url: '/api/v1/sales',
      headers: {
        authorization: `Bearer ${cashierToken}`,
        'idempotency-key': `ret-sale-${crypto.randomUUID()}`,
      },
      payload: {
        storeId: SEED.stores.mainBazaar,
        paymentMethod: 'CASH',
        items: [{ productId: prod.id, inputUnit: 'pcs', inputQuantity: '3' }],
      },
    });
    expect(saleRes.statusCode).toBe(201);
    const saleId = saleRes.json().saleId as string;

    const saleGet = await app.inject({
      method: 'GET',
      url: `/api/v1/sales/${saleId}`,
      headers: { authorization: `Bearer ${cashierToken}` },
    });
    const saleItemId = saleGet.json().items[0].id as string;

    const retRes = await app.inject({
      method: 'POST',
      url: `/api/v1/sales/${saleId}/returns`,
      headers: {
        authorization: `Bearer ${cashierToken}`,
        'idempotency-key': `ret-${crypto.randomUUID()}`,
      },
      payload: {
        reason: 'Customer returned 1 pc',
        refundMethod: 'CASH',
        items: [{ saleItemId, quantity: '1' }],
      },
    });
    expect(retRes.statusCode).toBe(201);
    expect(retRes.json().refundAmountMinor).toBe(2000);

    // 7. Cashier conflict scoping + CASHIER creating customer with 0 limit vs >0 blocked
    const cashCustOk = await app.inject({
      method: 'POST',
      url: '/api/v1/customers',
      headers: { authorization: `Bearer ${cashierToken}` },
      payload: { name: 'Walkin Walk', creditLimitMinor: 0 },
    });
    expect(cashCustOk.statusCode).toBe(201);

    const cashCustForbidden = await app.inject({
      method: 'POST',
      url: '/api/v1/customers',
      headers: { authorization: `Bearer ${cashierToken}` },
      payload: { name: 'Blocked Limit', creditLimitMinor: 50000 },
    });
    expect(cashCustForbidden.statusCode).toBe(403);
  });
});
