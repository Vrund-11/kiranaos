import { ROLE_ENUM } from '@kiranaos/contracts';
import { cn } from '@kiranaos/ui';
import type { IDBPDatabase } from 'idb';
import { describe, expect, it } from 'vitest';
import { getAccessToken, setAccessToken } from './lib/api.js';
import { getDefaultRouteForRole } from './lib/auth.js';
import {
  calculatePosEstimate,
  formatFixed4,
  formatINR,
  formatQty,
  getExpiryState,
  parseRupeesToMinor,
} from './lib/format.js';
import {
  clearLocalReceiptsOnLogout,
  clearSensitiveSnapshotsOnLogout,
  computePendingDeductionsByProduct,
  enqueueOfflineCommand,
  getSyncMetadata,
  listQueuedCommands,
  markCommandConflict,
  saveLocalReceipt,
  setSyncMetaValues,
  type KiranaOfflineSchema,
} from './lib/offline-db.js';
import { extractConflictAvailableQty } from './lib/sync-engine.js';
import type { LocalReceiptRecord, OfflineCommandRecord, ProductDto } from './lib/types.js';

function createMockOfflineDb() {
  const stores: Record<string, Map<string, unknown>> = {
    commands: new Map(),
    catalog_snapshot: new Map(),
    stock_snapshot: new Map(),
    customers_snapshot: new Map(),
    local_receipts: new Map(),
    sync_meta: new Map(),
  };

  const keyFor = (storeName: string, value: Record<string, unknown>): string => {
    if (storeName === 'commands') return String(value.commandId);
    if (storeName === 'local_receipts') return String(value.localRef);
    if (storeName === 'sync_meta') return String(value.key);
    if (storeName === 'stock_snapshot') {
      return `${String(value.storeId)}::${String(value.productId)}`;
    }
    return String(value.id);
  };

  const makeStoreApi = (storeName: string) => ({
    async get(key: string) {
      return stores[storeName]!.get(key);
    },
    async put(value: Record<string, unknown>) {
      stores[storeName]!.set(keyFor(storeName, value), structuredClone(value));
      return keyFor(storeName, value);
    },
    async delete(key: string) {
      stores[storeName]!.delete(key);
    },
    async getAll() {
      return Array.from(stores[storeName]!.values()).map((v) => structuredClone(v));
    },
  });

  const db = {
    transaction(storeNames: string | string[]) {
      const names = Array.isArray(storeNames) ? storeNames : [storeNames];
      const primary = makeStoreApi(names[0]!);
      return {
        ...primary,
        store: primary,
        objectStore(name: string) {
          return makeStoreApi(name);
        },
        done: Promise.resolve(),
      };
    },
    async getAll(storeName: string) {
      return makeStoreApi(storeName).getAll();
    },
    async put(storeName: string, value: Record<string, unknown>) {
      return makeStoreApi(storeName).put(value);
    },
    async delete(storeName: string, key: string) {
      return makeStoreApi(storeName).delete(key);
    },
    async clear(storeName: string) {
      stores[storeName]!.clear();
    },
  };

  return {
    db: db as unknown as IDBPDatabase<KiranaOfflineSchema>,
    stores,
  };
}

describe('@kiranaos/web formatting & BigInt POS estimates', () => {
  it('resolves workspace contracts and ui helpers', () => {
    expect(ROLE_ENUM).toHaveLength(5);
    expect(cn('p-2', 'p-4')).toBe('p-4');
  });

  it('formats INR minor units with Indian grouping', () => {
    expect(formatINR(0)).toBe('₹0.00');
    expect(formatINR(5250)).toBe('₹52.50');
    expect(formatINR(12500000)).toBe('₹1,25,000.00');
    expect(formatINR(-450)).toBe('-₹4.50');
  });

  it('parses decimal rupee strings into integer paise cleanly', () => {
    expect(parseRupeesToMinor('52.50')).toBe(5250);
    expect(parseRupeesToMinor('100')).toBe(10000);
    expect(() => parseRupeesToMinor('-10')).toThrow();
    expect(() => parseRupeesToMinor('12.345')).toThrow();
  });

  it('formats quantities and detects expiry states', () => {
    expect(formatQty('2.5000', 'kg')).toBe('2.5 kg');
    expect(formatFixed4('3')).toBe('3.0000');

    const refNow = new Date('2026-12-20T00:00:00Z');
    expect(getExpiryState(null, refNow)).toBe('NONE');
    expect(getExpiryState('2026-12-19', refNow)).toBe('EXPIRED');
    expect(getExpiryState('2026-12-20', refNow)).toBe('EXPIRED');
    expect(getExpiryState('2026-12-28', refNow)).toBe('EXPIRING_SOON');
    expect(getExpiryState('2027-06-30', refNow)).toBe('OK');
  });

  it('computes INCLUSIVE and EXCLUSIVE POS estimates without float drift', () => {
    const inclusive = calculatePosEstimate(
      [
        {
          unitPriceMinor: 6400,
          taxRateBps: 500,
          inputQuantity: '500',
          factorToBase: '0.001000',
          allowFractional: true,
        },
        {
          unitPriceMinor: 2800,
          taxRateBps: 0,
          inputQuantity: '2',
          factorToBase: '1.000000',
          allowFractional: false,
        },
      ],
      'INCLUSIVE',
    );
    expect(inclusive.totalAmountMinor).toBe(8800);
    expect(inclusive.taxMinor).toBe(152);
    expect(inclusive.subtotalMinor).toBe(8800);
    expect(inclusive.lines[0]?.netMinor).toBe(3048);

    const exclusive = calculatePosEstimate(
      [
        {
          unitPriceMinor: 10000,
          taxRateBps: 1800,
          inputQuantity: '1',
          factorToBase: '1.000000',
          allowFractional: false,
        },
      ],
      'EXCLUSIVE',
    );
    expect(exclusive.subtotalMinor).toBe(10000);
    expect(exclusive.taxMinor).toBe(1800);
    expect(exclusive.totalAmountMinor).toBe(11800);
  });
});

describe('@kiranaos/web offline queue, security invariants & routing', () => {
  it('allocates monotonic device sequences and stores zero auth tokens in IndexedDB', async () => {
    const { db, stores } = createMockOfflineDb();

    await setSyncMetaValues(
      { deviceId: 'dev_pos1', storeId: 'store-1' },
      db,
    );

    const cmd1 = await enqueueOfflineCommand(
      {
        storeId: 'store-1',
        type: 'CREATE_SALE',
        payload: {
          paymentMethod: 'CASH',
          amountPaidMinor: 6400,
          items: [{ productId: 'prod-1', inputUnit: 'kg', inputQuantity: '1' }],
        },
      },
      db,
    );
    const cmd2 = await enqueueOfflineCommand(
      {
        storeId: 'store-1',
        type: 'CREATE_SALE',
        payload: {
          paymentMethod: 'CASH',
          amountPaidMinor: 2800,
          items: [{ productId: 'prod-2', inputUnit: 'pcs', inputQuantity: '2' }],
        },
      },
      db,
    );

    expect(cmd1.deviceSeq).toBe(1);
    expect(cmd1.commandId).toBe('dev_pos1-0000000001');
    expect(cmd2.deviceSeq).toBe(2);
    expect(cmd2.commandId).toBe('dev_pos1-0000000002');

    const meta = await getSyncMetadata(db);
    expect(meta.nextSeq).toBe(3);

    const queued = await listQueuedCommands('store-1', db);
    expect(queued).toHaveLength(2);

    const receipt: LocalReceiptRecord = {
      localRef: cmd1.commandId,
      commandId: cmd1.commandId,
      storeId: 'store-1',
      storeName: 'Main Bazaar',
      receiptNumber: null,
      syncState: 'PENDING_SYNC',
      currency: 'INR',
      taxMode: 'INCLUSIVE',
      paymentMethod: 'CASH',
      subtotalMinor: 6095,
      taxMinor: 305,
      totalAmountMinor: 6400,
      amountPaidMinor: 6400,
      amountCreditMinor: 0,
      customerName: null,
      items: [],
      createdAt: cmd1.clientCreatedAt,
    };
    await saveLocalReceipt(receipt, db);

    const serializedAllStores = JSON.stringify(
      Object.fromEntries(
        Object.entries(stores).map(([k, v]) => [k, Array.from(v.entries())]),
      ),
    );
    expect(serializedAllStores).not.toMatch(/accessToken|refreshToken|password|kirana_rt/i);

    await clearLocalReceiptsOnLogout(db);
    expect(stores.local_receipts?.size).toBe(0);

    stores.catalog_snapshot?.set('p1', { id: 'p1', name: 'Rice' });
    stores.stock_snapshot?.set('store-1::p1', { storeId: 'store-1', productId: 'p1' });
    stores.customers_snapshot?.set('c1', { id: 'c1', name: 'Ramesh' });
    await clearSensitiveSnapshotsOnLogout(db);
    expect(stores.catalog_snapshot?.size).toBe(0);
    expect(stores.stock_snapshot?.size).toBe(0);
    expect(stores.customers_snapshot?.size).toBe(0);
    expect(stores.commands?.size).toBe(2);
  });

  it('tracks pending offline deductions scaled by unitConversions.factorToBase', async () => {
    const { db } = createMockOfflineDb();
    await setSyncMetaValues({ deviceId: 'dev_c1' }, db);

    const c1 = await enqueueOfflineCommand(
      {
        storeId: 'store-a',
        type: 'CREATE_SALE',
        payload: { items: [{ productId: 'p1', inputQuantity: '2.5' }] },
      },
      db,
    );
    const c2 = await enqueueOfflineCommand(
      {
        storeId: 'store-a',
        type: 'CREATE_SALE',
        payload: { items: [{ productId: 'p1', inputQuantity: '1.5' }] },
      },
      db,
    );
    await markCommandConflict(
      c2.commandId,
      {
        code: 'INSUFFICIENT_STOCK',
        message: 'Only 1 left',
        expected: { requestedQty: '1.5000' },
        actual: { availableSellableQty: '1.0000' },
        suggestedResolutions: ['ADJUST_QTY', 'VOID'],
      },
      db,
    );

    const all: OfflineCommandRecord[] = await (db as unknown as {
      getAll: (s: string) => Promise<OfflineCommandRecord[]>;
    }).getAll('commands');
    const deductions = computePendingDeductionsByProduct(all, 'store-a');
    expect(deductions.get('p1')).toBe(2.5);
    expect(c1.status).toBe('LOCAL_QUEUED');

    const prodMap = new Map<string, ProductDto>([
      [
        'p1',
        {
          id: 'p1',
          categoryId: null,
          name: 'Rice',
          sku: 'RICE-1',
          barcode: null,
          baseUnit: 'kg',
          allowFractional: true,
          trackExpiry: false,
          costPriceMinor: 5000,
          sellingPriceMinor: 6000,
          taxRateBps: 500,
          reorderLevel: '5',
          active: true,
          unitConversions: [{ id: 'uc1', unitCode: 'g', factorToBase: '0.001000' }],
        },
      ],
    ]);
    const scaledCmd: OfflineCommandRecord = {
      ...c1,
      payload: { items: [{ productId: 'p1', inputUnit: 'g', inputQuantity: '500' }] },
    };
    const scaledDeductions = computePendingDeductionsByProduct([scaledCmd], 'store-a', prodMap);
    expect(scaledDeductions.get('p1')).toBe(0.5);

    expect(
      extractConflictAvailableQty({
        code: 'INSUFFICIENT_STOCK',
        message: 'Conflict',
        expected: {},
        actual: { availableSellableQty: '2.0000' },
        suggestedResolutions: ['ADJUST_QTY'],
      }),
    ).toBe('2.0000');
  });

  it('keeps access tokens in memory only and routes roles accurately', () => {
    setAccessToken('jwt-in-memory-test');
    expect(getAccessToken()).toBe('jwt-in-memory-test');
    setAccessToken(null);
    expect(getAccessToken()).toBeNull();

    const baseUser = {
      id: 'u1',
      email: 'test@lakshmi.example',
      fullName: 'Test',
      phone: null,
      isPlatformAdmin: false,
      status: 'ACTIVE' as const,
    };

    expect(getDefaultRouteForRole(null, [])).toBe('/login');
    expect(
      getDefaultRouteForRole({ ...baseUser, isPlatformAdmin: true }, []),
    ).toBe('/admin/organisations');
    expect(
      getDefaultRouteForRole(baseUser, [
        {
          id: 'm1',
          organisationId: 'o1',
          storeId: 's1',
          role: 'INVENTORY_CLERK',
          status: 'ACTIVE',
        },
      ]),
    ).toBe('/inventory');
    expect(
      getDefaultRouteForRole(baseUser, [
        {
          id: 'm2',
          organisationId: 'o1',
          storeId: null,
          role: 'ACCOUNTANT',
          status: 'ACTIVE',
        },
      ]),
    ).toBe('/reports');
    expect(
      getDefaultRouteForRole(baseUser, [
        {
          id: 'm3',
          organisationId: 'o1',
          storeId: 's1',
          role: 'CASHIER',
          status: 'ACTIVE',
        },
      ]),
    ).toBe('/pos');
    expect(
      getDefaultRouteForRole(baseUser, [
        {
          id: 'm4',
          organisationId: 'o1',
          storeId: null,
          role: 'OWNER',
          status: 'ACTIVE',
        },
      ]),
    ).toBe('/dashboard');
  });
});
