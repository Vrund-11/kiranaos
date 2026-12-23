import { formatCommandId, type SyncCommandType } from '@kiranaos/contracts';
import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type {
  CustomerDto,
  LocalCommandStatus,
  LocalReceiptRecord,
  OfflineCommandRecord,
  ProductDto,
  StockBalanceDto,
  SyncConflictInfo,
} from './types.js';

export const OFFLINE_DB_NAME = 'kiranaos_offline_v1';
export const OFFLINE_DB_VERSION = 1;

export interface SyncMetaEntry {
  key: string;
  value: string | number | null;
}

export interface KiranaOfflineSchema extends DBSchema {
  commands: {
    key: string;
    value: OfflineCommandRecord;
    indexes: {
      by_status_seq: [LocalCommandStatus, number];
    };
  };
  catalog_snapshot: {
    key: string;
    value: ProductDto;
    indexes: {
      by_barcode: string;
      by_sku: string;
      by_name: string;
    };
  };
  stock_snapshot: {
    key: [string, string];
    value: StockBalanceDto;
    indexes: {
      by_store: string;
    };
  };
  customers_snapshot: {
    key: string;
    value: CustomerDto;
    indexes: {
      by_phone: string;
      by_name: string;
    };
  };
  local_receipts: {
    key: string;
    value: LocalReceiptRecord;
    indexes: {
      by_created: string;
    };
  };
  sync_meta: {
    key: string;
    value: SyncMetaEntry;
  };
}

let dbPromise: Promise<IDBPDatabase<KiranaOfflineSchema>> | null = null;

function ensureValidDeviceId(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
    .slice(0, 40);
  if (cleaned.length >= 3) return cleaned;
  return 'dev_pos1';
}

export function generateDefaultDeviceId(): string {
  const rand = Math.random().toString(36).slice(2, 8).replace(/[^a-z0-9]/g, '0');
  return ensureValidDeviceId(`dev_${rand}`);
}

export async function getOfflineDb(): Promise<IDBPDatabase<KiranaOfflineSchema>> {
  if (!dbPromise) {
    dbPromise = openDB<KiranaOfflineSchema>(OFFLINE_DB_NAME, OFFLINE_DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('commands')) {
          const store = db.createObjectStore('commands', { keyPath: 'commandId' });
          store.createIndex('by_status_seq', ['status', 'deviceSeq']);
        }
        if (!db.objectStoreNames.contains('catalog_snapshot')) {
          const store = db.createObjectStore('catalog_snapshot', { keyPath: 'id' });
          store.createIndex('by_barcode', 'barcode');
          store.createIndex('by_sku', 'sku');
          store.createIndex('by_name', 'name');
        }
        if (!db.objectStoreNames.contains('stock_snapshot')) {
          const store = db.createObjectStore('stock_snapshot', {
            keyPath: ['storeId', 'productId'],
          });
          store.createIndex('by_store', 'storeId');
        }
        if (!db.objectStoreNames.contains('customers_snapshot')) {
          const store = db.createObjectStore('customers_snapshot', { keyPath: 'id' });
          store.createIndex('by_phone', 'phone');
          store.createIndex('by_name', 'name');
        }
        if (!db.objectStoreNames.contains('local_receipts')) {
          const store = db.createObjectStore('local_receipts', { keyPath: 'localRef' });
          store.createIndex('by_created', 'createdAt');
        }
        if (!db.objectStoreNames.contains('sync_meta')) {
          db.createObjectStore('sync_meta', { keyPath: 'key' });
        }
      },
    });
  }
  return dbPromise;
}

export function resetOfflineDbInstanceForTest(): void {
  dbPromise = null;
}

export interface SyncMetadataState {
  deviceId: string;
  storeId: string | null;
  nextSeq: number;
  lastSyncCursor: string | null;
  lastSyncedAt: string | null;
}

export async function getSyncMetadata(
  dbArg?: IDBPDatabase<KiranaOfflineSchema>,
): Promise<SyncMetadataState> {
  const db = dbArg ?? (await getOfflineDb());
  const tx = db.transaction('sync_meta', 'readwrite');
  const store = tx.objectStore('sync_meta');

  const deviceRow = await store.get('deviceId');
  let deviceId = typeof deviceRow?.value === 'string' ? deviceRow.value : '';
  if (!/^[a-z0-9_]{3,40}$/.test(deviceId)) {
    deviceId = generateDefaultDeviceId();
    await store.put({ key: 'deviceId', value: deviceId });
  }

  const nextSeqRow = await store.get('nextSeq');
  const nextSeq = typeof nextSeqRow?.value === 'number' && nextSeqRow.value >= 1 ? nextSeqRow.value : 1;
  if (!nextSeqRow) {
    await store.put({ key: 'nextSeq', value: nextSeq });
  }

  const storeRow = await store.get('storeId');
  const cursorRow = await store.get('lastSyncCursor');
  const syncedRow = await store.get('lastSyncedAt');
  await tx.done;

  return {
    deviceId,
    storeId: typeof storeRow?.value === 'string' ? storeRow.value : null,
    nextSeq,
    lastSyncCursor: typeof cursorRow?.value === 'string' ? cursorRow.value : null,
    lastSyncedAt: typeof syncedRow?.value === 'string' ? syncedRow.value : null,
  };
}

export async function setSyncMetaValues(
  updates: Partial<{
    deviceId: string;
    storeId: string | null;
    lastSyncCursor: string | null;
    lastSyncedAt: string | null;
  }>,
  dbArg?: IDBPDatabase<KiranaOfflineSchema>,
): Promise<void> {
  const db = dbArg ?? (await getOfflineDb());
  const tx = db.transaction('sync_meta', 'readwrite');
  const store = tx.objectStore('sync_meta');
  for (const [key, value] of Object.entries(updates)) {
    if (value !== undefined) {
      await store.put({
        key,
        value: key === 'deviceId' && typeof value === 'string' ? ensureValidDeviceId(value) : value,
      });
    }
  }
  await tx.done;
}

/**
 * Atomically allocates the next monotonic device sequence inside the same IDB readwrite
 * transaction that writes the queued command. Never stores passwords or tokens.
 */
export async function enqueueOfflineCommand(
  input: {
    storeId: string;
    type: SyncCommandType;
    payload: Record<string, unknown>;
    clientCreatedAt?: string;
  },
  dbArg?: IDBPDatabase<KiranaOfflineSchema>,
): Promise<OfflineCommandRecord> {
  const db = dbArg ?? (await getOfflineDb());
  const tx = db.transaction(['sync_meta', 'commands'], 'readwrite');
  const metaStore = tx.objectStore('sync_meta');
  const cmdStore = tx.objectStore('commands');

  const deviceRow = await metaStore.get('deviceId');
  let deviceId = typeof deviceRow?.value === 'string' ? deviceRow.value : '';
  if (!/^[a-z0-9_]{3,40}$/.test(deviceId)) {
    deviceId = generateDefaultDeviceId();
    await metaStore.put({ key: 'deviceId', value: deviceId });
  }

  const seqRow = await metaStore.get('nextSeq');
  const deviceSeq = typeof seqRow?.value === 'number' && seqRow.value >= 1 ? seqRow.value : 1;
  const commandId = formatCommandId(deviceId, deviceSeq);

  const record: OfflineCommandRecord = {
    commandId,
    deviceId,
    deviceSeq,
    storeId: input.storeId,
    type: input.type,
    payload: input.payload,
    clientCreatedAt: input.clientCreatedAt ?? new Date().toISOString(),
    status: 'LOCAL_QUEUED',
    attempts: 0,
    lastError: null,
    conflict: null,
    serverResult: null,
  };

  await cmdStore.put(record);
  await metaStore.put({ key: 'nextSeq', value: deviceSeq + 1 });
  await metaStore.put({ key: 'storeId', value: input.storeId });
  await tx.done;

  return record;
}

export async function listOfflineCommands(
  dbArg?: IDBPDatabase<KiranaOfflineSchema>,
): Promise<OfflineCommandRecord[]> {
  const db = dbArg ?? (await getOfflineDb());
  const all = await db.getAll('commands');
  return all.sort((a, b) => a.deviceSeq - b.deviceSeq);
}

export async function listQueuedCommands(
  storeId?: string,
  dbArg?: IDBPDatabase<KiranaOfflineSchema>,
): Promise<OfflineCommandRecord[]> {
  const all = await listOfflineCommands(dbArg);
  return all.filter(
    (c) => c.status === 'LOCAL_QUEUED' && (!storeId || c.storeId === storeId),
  );
}

export async function updateOfflineCommand(
  commandId: string,
  patch: Partial<
    Pick<
      OfflineCommandRecord,
      'status' | 'attempts' | 'lastError' | 'conflict' | 'serverResult' | 'payload'
    >
  >,
  dbArg?: IDBPDatabase<KiranaOfflineSchema>,
): Promise<OfflineCommandRecord | null> {
  const db = dbArg ?? (await getOfflineDb());
  const tx = db.transaction('commands', 'readwrite');
  const existing = await tx.store.get(commandId);
  if (!existing) {
    await tx.done;
    return null;
  }
  const updated: OfflineCommandRecord = { ...existing, ...patch };
  await tx.store.put(updated);
  await tx.done;
  return updated;
}

export async function markCommandConflict(
  commandId: string,
  conflict: SyncConflictInfo,
  dbArg?: IDBPDatabase<KiranaOfflineSchema>,
): Promise<OfflineCommandRecord | null> {
  return updateOfflineCommand(
    commandId,
    {
      status: 'CONFLICT',
      conflict,
      lastError: conflict.message,
    },
    dbArg,
  );
}

export async function deleteOfflineCommand(
  commandId: string,
  dbArg?: IDBPDatabase<KiranaOfflineSchema>,
): Promise<void> {
  const db = dbArg ?? (await getOfflineDb());
  await db.delete('commands', commandId);
}

export async function upsertCatalogSnapshot(
  items: readonly ProductDto[],
  dbArg?: IDBPDatabase<KiranaOfflineSchema>,
): Promise<void> {
  if (items.length === 0) return;
  const db = dbArg ?? (await getOfflineDb());
  const tx = db.transaction('catalog_snapshot', 'readwrite');
  for (const item of items) {
    if (item.deletedAt || item.active === false) {
      await tx.store.delete(item.id);
    } else {
      await tx.store.put(item);
    }
  }
  await tx.done;
}

export async function getCatalogSnapshot(
  dbArg?: IDBPDatabase<KiranaOfflineSchema>,
): Promise<ProductDto[]> {
  const db = dbArg ?? (await getOfflineDb());
  return db.getAll('catalog_snapshot');
}

export async function upsertStockSnapshot(
  items: readonly StockBalanceDto[],
  dbArg?: IDBPDatabase<KiranaOfflineSchema>,
): Promise<void> {
  if (items.length === 0) return;
  const db = dbArg ?? (await getOfflineDb());
  const tx = db.transaction('stock_snapshot', 'readwrite');
  for (const item of items) {
    await tx.store.put(item);
  }
  await tx.done;
}

export async function getStoreStockSnapshot(
  storeId: string,
  dbArg?: IDBPDatabase<KiranaOfflineSchema>,
): Promise<StockBalanceDto[]> {
  const db = dbArg ?? (await getOfflineDb());
  return db.getAllFromIndex('stock_snapshot', 'by_store', storeId);
}

export async function upsertCustomersSnapshot(
  items: readonly CustomerDto[],
  dbArg?: IDBPDatabase<KiranaOfflineSchema>,
): Promise<void> {
  if (items.length === 0) return;
  const db = dbArg ?? (await getOfflineDb());
  const tx = db.transaction('customers_snapshot', 'readwrite');
  for (const item of items) {
    if (item.deletedAt || item.active === false) {
      await tx.store.delete(item.id);
    } else {
      await tx.store.put(item);
    }
  }
  await tx.done;
}

export async function getCustomersSnapshot(
  dbArg?: IDBPDatabase<KiranaOfflineSchema>,
): Promise<CustomerDto[]> {
  const db = dbArg ?? (await getOfflineDb());
  return db.getAll('customers_snapshot');
}

export async function saveLocalReceipt(
  receipt: LocalReceiptRecord,
  dbArg?: IDBPDatabase<KiranaOfflineSchema>,
): Promise<void> {
  const db = dbArg ?? (await getOfflineDb());
  await db.put('local_receipts', receipt);
}

export async function updateLocalReceiptSync(
  commandId: string,
  patch: Partial<Pick<LocalReceiptRecord, 'receiptNumber' | 'syncState'>>,
  dbArg?: IDBPDatabase<KiranaOfflineSchema>,
): Promise<void> {
  const db = dbArg ?? (await getOfflineDb());
  const tx = db.transaction('local_receipts', 'readwrite');
  const all = await tx.store.getAll();
  for (const row of all) {
    if (row.commandId === commandId) {
      await tx.store.put({ ...row, ...patch });
    }
  }
  await tx.done;
}

export async function listLocalReceipts(
  storeId?: string,
  dbArg?: IDBPDatabase<KiranaOfflineSchema>,
): Promise<LocalReceiptRecord[]> {
  const db = dbArg ?? (await getOfflineDb());
  const all = await db.getAll('local_receipts');
  return all
    .filter((r) => !storeId || r.storeId === storeId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function clearLocalReceiptsOnLogout(
  dbArg?: IDBPDatabase<KiranaOfflineSchema>,
): Promise<void> {
  const db = dbArg ?? (await getOfflineDb());
  await db.clear('local_receipts');
}

export async function clearSensitiveSnapshotsOnLogout(
  dbArg?: IDBPDatabase<KiranaOfflineSchema>,
): Promise<void> {
  const db = dbArg ?? (await getOfflineDb());
  await Promise.all([
    db.clear('local_receipts'),
    db.clear('catalog_snapshot'),
    db.clear('stock_snapshot'),
    db.clear('customers_snapshot'),
  ]);
  const tx = db.transaction('sync_meta', 'readwrite');
  await tx.store.delete('lastSyncCursor');
  await tx.store.delete('lastSyncedAt');
  await tx.done;
}

/**
 * Computes pending local quantity deductions per productId for a store from LOCAL_QUEUED commands
 * so POS tiles show estimated available stock while offline, scaled by unit conversion factors.
 */
export function computePendingDeductionsByProduct(
  commands: readonly OfflineCommandRecord[],
  storeId: string,
  productsById?: ReadonlyMap<string, ProductDto>,
): Map<string, number> {
  const map = new Map<string, number>();
  for (const cmd of commands) {
    if (
      cmd.storeId !== storeId ||
      cmd.type !== 'CREATE_SALE' ||
      (cmd.status !== 'LOCAL_QUEUED' && cmd.status !== 'IN_FLIGHT')
    ) {
      continue;
    }
    const items = Array.isArray(cmd.payload.items) ? cmd.payload.items : [];
    for (const raw of items) {
      if (raw && typeof raw === 'object') {
        const item = raw as { productId?: unknown; inputQuantity?: unknown; inputUnit?: unknown };
        if (typeof item.productId === 'string') {
          const qty = Number(item.inputQuantity ?? 0);
          if (Number.isFinite(qty) && qty > 0) {
            let factor = 1;
            const prod = productsById?.get(item.productId);
            if (prod && typeof item.inputUnit === 'string' && item.inputUnit !== prod.baseUnit) {
              const conv = prod.unitConversions?.find((u) => u.unitCode === item.inputUnit);
              const parsedFactor = conv ? Number(conv.factorToBase) : 1;
              if (Number.isFinite(parsedFactor) && parsedFactor > 0) {
                factor = parsedFactor;
              }
            }
            map.set(item.productId, (map.get(item.productId) ?? 0) + qty * factor);
          }
        }
      }
    }
  }
  return map;
}
