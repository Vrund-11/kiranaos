import type { StockAdjustmentReason, SyncResolutionAction } from '@kiranaos/contracts';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { api, ApiClientError, isNetworkError } from './api.js';
import { useAuth } from './auth.js';
import {
  deleteOfflineCommand,
  enqueueOfflineCommand,
  getCatalogSnapshot,
  getSyncMetadata,
  listOfflineCommands,
  listQueuedCommands,
  markCommandConflict,
  setSyncMetaValues,
  updateLocalReceiptSync,
  updateOfflineCommand,
  upsertCatalogSnapshot,
  upsertCustomersSnapshot,
  upsertStockSnapshot,
} from './offline-db.js';
import type { OfflineCommandRecord, SyncConflictInfo, UnitConversionDto } from './types.js';

export type DrawerTab = 'conflicts' | 'queue';

interface SyncContextValue {
  isOnline: boolean;
  isSyncing: boolean;
  deviceId: string;
  commands: OfflineCommandRecord[];
  queuedCommands: OfflineCommandRecord[];
  conflictCommands: OfflineCommandRecord[];
  rejectedCommands: OfflineCommandRecord[];
  lastSyncedAt: string | null;
  lastSyncMessage: string | null;
  drawerOpen: boolean;
  drawerTab: DrawerTab;
  openDrawer: (tab?: DrawerTab) => void;
  closeDrawer: () => void;
  refreshCommands: () => Promise<void>;
  enqueueSaleCommand: (payload: Record<string, unknown>) => Promise<OfflineCommandRecord>;
  enqueueCreditPayment: (
    customerId: string,
    payload: { amountMinor: number; method: 'CASH' | 'DIGITAL_MOCK'; referenceNote?: string },
  ) => Promise<OfflineCommandRecord>;
  enqueueStockAdjustment: (payload: {
    reasonCode: StockAdjustmentReason;
    notes?: string;
    items: Array<{
      productId: string;
      batchId?: string | null;
      quantityDelta?: string;
      countedQuantity?: string;
    }>;
  }) => Promise<OfflineCommandRecord>;
  syncNow: () => Promise<void>;
  pullChanges: () => Promise<void>;
  resolveConflict: (
    commandId: string,
    action: SyncResolutionAction,
    options?: {
      reason?: string;
      adjustedItems?: Array<{
        productId: string;
        inputUnit: string;
        inputQuantity: string;
        discountMinor?: number;
      }>;
    },
  ) => Promise<void>;
  retryCommand: (commandId: string) => Promise<void>;
  discardCommand: (commandId: string) => Promise<void>;
}

const SyncContext = createContext<SyncContextValue | null>(null);

export function SyncProvider({ children }: { children: ReactNode }) {
  const { isAuthenticated, activeStoreId, activeRole } = useAuth();
  const [isOnline, setIsOnline] = useState<boolean>(
    typeof navigator !== 'undefined' ? navigator.onLine : true,
  );
  const [isSyncing, setIsSyncing] = useState(false);
  const [deviceId, setDeviceId] = useState('dev_pos1');
  const [commands, setCommands] = useState<OfflineCommandRecord[]>([]);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [lastSyncMessage, setLastSyncMessage] = useState<string | null>(null);
  const [serverConflicts, setServerConflicts] = useState<OfflineCommandRecord[]>([]);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>('conflicts');

  const syncLockRef = useRef(false);
  const autoAttemptsRef = useRef(0);
  const nextRetryAtRef = useRef(0);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const refreshCommands = useCallback(async () => {
    try {
      const [meta, all] = await Promise.all([getSyncMetadata(), listOfflineCommands()]);
      setDeviceId(meta.deviceId);
      setLastSyncedAt(meta.lastSyncedAt);
      setCommands(all);
    } catch {
      // IDB fallback
    }
  }, []);

  const refreshServerConflicts = useCallback(async () => {
    if (!isAuthenticated || !activeStoreId || !isOnline) {
      setServerConflicts([]);
      return;
    }
    try {
      const res = await api.listSyncConflicts(activeStoreId);
      const rows = res.data ?? [];
      setServerConflicts(
        rows.map((r) => ({
          commandId: r.commandId,
          deviceId: r.deviceId,
          deviceSeq: r.deviceSeq,
          storeId: r.storeId,
          type: r.commandType as OfflineCommandRecord['type'],
          payload: r.payloadJson,
          clientCreatedAt: r.receivedAt,
          status: 'CONFLICT',
          attempts: 1,
          lastError: r.conflictJson?.message ?? null,
          conflict: r.conflictJson,
          serverResult: null,
        })),
      );
    } catch {
      // Ignore if unauthorized or offline
    }
  }, [isAuthenticated, activeStoreId, isOnline]);

  useEffect(() => {
    void refreshCommands();
    void refreshServerConflicts();
  }, [refreshCommands, refreshServerConflicts]);

  const pullChanges = useCallback(async () => {
    if (!isAuthenticated || !activeStoreId || !isOnline) return;
    try {
      const meta = await getSyncMetadata();
      let cursor = meta.lastSyncCursor;
      let latestCursor = cursor;

      for (let pageIdx = 0; pageIdx < 10; pageIdx++) {
        const delta = await api.pullSyncChanges(activeStoreId, cursor);
        const convByProduct = new Map<string, UnitConversionDto[]>();
        for (const uc of delta.unitConversions ?? []) {
          const list = convByProduct.get(uc.productId) ?? [];
          list.push(uc);
          convByProduct.set(uc.productId, list);
        }

        if (delta.products?.length) {
          const enriched = delta.products.map((p) => {
            const convs = convByProduct.get(p.id);
            return convs ? { ...p, unitConversions: convs } : p;
          });
          await upsertCatalogSnapshot(enriched);
        } else if (convByProduct.size > 0) {
          const existingProds = await getCatalogSnapshot();
          const toUpdate = existingProds
            .filter((p) => convByProduct.has(p.id))
            .map((p) => ({ ...p, unitConversions: convByProduct.get(p.id) }));
          if (toUpdate.length > 0) {
            await upsertCatalogSnapshot(toUpdate);
          }
        }

        if (delta.stockBalances?.length) {
          await upsertStockSnapshot(delta.stockBalances);
        }
        if (delta.customers?.length) {
          await upsertCustomersSnapshot(delta.customers);
        }

        if (delta.page?.nextCursor) {
          latestCursor = delta.page.nextCursor;
          cursor = delta.page.nextCursor;
        }
        if (!delta.page?.hasMore || !delta.page.nextCursor) {
          break;
        }
      }

      const nowIso = new Date().toISOString();
      await setSyncMetaValues({
        storeId: activeStoreId,
        lastSyncCursor: latestCursor,
        lastSyncedAt: nowIso,
      });
      setLastSyncedAt(nowIso);
    } catch {
      // Non-fatal: sync/changes may be unavailable offline
    }
  }, [isAuthenticated, activeStoreId, isOnline]);

  // Register POS device once when authenticated + store selected
  useEffect(() => {
    if (!isAuthenticated || !activeStoreId || !isOnline) return;
    if (activeRole !== 'OWNER' && activeRole !== 'MANAGER' && activeRole !== 'CASHIER') return;

    let cancelled = false;
    (async () => {
      try {
        const meta = await getSyncMetadata();
        if (!cancelled) {
          setDeviceId(meta.deviceId);
        }
        await api.registerDevice({
          storeId: activeStoreId,
          deviceId: meta.deviceId,
          label: `Web POS (${meta.deviceId})`,
        });
      } catch {
        // Ignore if offline or already registered
      }
      if (!cancelled) {
        await pullChanges();
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [isAuthenticated, activeStoreId, activeRole, isOnline, pullChanges]);

  const syncNow = useCallback(async (isAutoTrigger = false) => {
    if (!isAuthenticated || !activeStoreId || !isOnline || syncLockRef.current) {
      return;
    }

    if (!isAutoTrigger) {
      autoAttemptsRef.current = 0;
      nextRetryAtRef.current = 0;
    }

    syncLockRef.current = true;
    setIsSyncing(true);
    setLastSyncMessage(null);

    try {
      const meta = await getSyncMetadata();
      const pending = await listQueuedCommands(activeStoreId);

      if (pending.length === 0) {
        await pullChanges();
        autoAttemptsRef.current = 0;
        nextRetryAtRef.current = 0;
        setLastSyncMessage('All commands synced.');
        return;
      }

      // Flush in batches of <= 50 sorted by deviceSeq ASC
      const batch = pending.slice(0, 50);
      for (const cmd of batch) {
        await updateOfflineCommand(cmd.commandId, {
          status: 'IN_FLIGHT',
          attempts: cmd.attempts + 1,
        });
      }
      await refreshCommands();

      const res = await api.pushSyncCommands({
        deviceId: meta.deviceId,
        storeId: activeStoreId,
        commands: batch.map((c) => ({
          commandId: c.commandId,
          deviceSeq: c.deviceSeq,
          type: c.type,
          clientCreatedAt: c.clientCreatedAt,
          payload: c.payload,
        })),
      });

      let appliedCount = 0;
      let conflictCount = 0;
      let rejectedCount = 0;

      for (const outcome of res.results) {
        if (outcome.status === 'CONFLICT' || (outcome.status === 'DUPLICATE' && outcome.conflict)) {
          conflictCount += 1;
          if (outcome.conflict) {
            await markCommandConflict(outcome.commandId, outcome.conflict);
          }
          await updateLocalReceiptSync(outcome.commandId, { syncState: 'CONFLICT' });
        } else if (
          outcome.status === 'REJECTED' ||
          (outcome.status === 'DUPLICATE' && outcome.error)
        ) {
          rejectedCount += 1;
          await updateOfflineCommand(outcome.commandId, {
            status: 'REJECTED',
            lastError: outcome.error?.message ?? 'Rejected by server.',
          });
        } else if (outcome.status === 'APPLIED' || outcome.status === 'DUPLICATE') {
          appliedCount += 1;
          await updateOfflineCommand(outcome.commandId, {
            status: outcome.status,
            serverResult: outcome.result ?? null,
            lastError: null,
            conflict: null,
          });
          const receiptNo =
            typeof outcome.result?.receiptNumber === 'string'
              ? outcome.result.receiptNumber
              : null;
          await updateLocalReceiptSync(outcome.commandId, {
            receiptNumber: receiptNo,
            syncState: 'SYNCED',
          });
        }
      }

      const nowIso = new Date().toISOString();
      await setSyncMetaValues({
        lastSyncedAt: nowIso,
      });
      setLastSyncedAt(nowIso);
      await pullChanges();
      await refreshServerConflicts();
      autoAttemptsRef.current = 0;
      nextRetryAtRef.current = 0;

      if (conflictCount > 0) {
        setLastSyncMessage(`${conflictCount} sync conflict(s) require manual review.`);
        setDrawerTab('conflicts');
        setDrawerOpen(true);
      } else if (rejectedCount > 0) {
        setLastSyncMessage(`${appliedCount} synced, ${rejectedCount} rejected.`);
      } else {
        setLastSyncMessage(`${appliedCount} queued command(s) synced.`);
      }
    } catch (err) {
      // Revert IN_FLIGHT back to LOCAL_QUEUED on transient/network error with exponential backoff
      const all = await listOfflineCommands();
      for (const cmd of all) {
        if (cmd.status === 'IN_FLIGHT') {
          await updateOfflineCommand(cmd.commandId, {
            status: 'LOCAL_QUEUED',
            lastError: err instanceof Error ? err.message : 'Network error while syncing',
          });
        }
      }
      autoAttemptsRef.current += 1;
      const backoffMs = Math.min(30_000, 2000 * 2 ** Math.min(autoAttemptsRef.current - 1, 4));
      nextRetryAtRef.current = Date.now() + backoffMs;

      if (!isNetworkError(err) && err instanceof ApiClientError) {
        setLastSyncMessage(err.message);
      } else {
        setLastSyncMessage('Offline or server unreachable. Queue preserved safely.');
      }
    } finally {
      await refreshCommands();
      syncLockRef.current = false;
      setIsSyncing(false);
    }
  }, [isAuthenticated, activeStoreId, isOnline, pullChanges, refreshCommands, refreshServerConflicts]);

  // Listen to browser online/offline events and auto-flush on reconnect
  useEffect(() => {
    const handleOnline = () => {
      autoAttemptsRef.current = 0;
      nextRetryAtRef.current = 0;
      setIsOnline(true);
    };
    const handleOffline = () => {
      setIsOnline(false);
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  const pendingQueuedCount = useMemo(
    () => commands.filter((c) => c.status === 'LOCAL_QUEUED').length,
    [commands],
  );

  useEffect(() => {
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    if (!isOnline || !isAuthenticated || !activeStoreId || pendingQueuedCount === 0) {
      return;
    }
    if (autoAttemptsRef.current >= 5) {
      return;
    }
    const delayMs = Math.max(0, nextRetryAtRef.current - Date.now());
    retryTimerRef.current = setTimeout(() => {
      void syncNow(true);
    }, delayMs);
    return () => {
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    };
  }, [isOnline, isAuthenticated, activeStoreId, pendingQueuedCount, syncNow]);

  const enqueueSaleCommand = useCallback(
    async (payload: Record<string, unknown>) => {
      if (!activeStoreId) {
        throw new Error('Select a store before queuing offline sale.');
      }
      autoAttemptsRef.current = 0;
      nextRetryAtRef.current = 0;
      const record = await enqueueOfflineCommand({
        storeId: activeStoreId,
        type: 'CREATE_SALE',
        payload,
      });
      await refreshCommands();
      return record;
    },
    [activeStoreId, refreshCommands],
  );

  const enqueueCreditPayment = useCallback(
    async (
      customerId: string,
      payload: { amountMinor: number; method: 'CASH' | 'DIGITAL_MOCK'; referenceNote?: string },
    ) => {
      if (!activeStoreId) {
        throw new Error('Select a store before queuing offline credit repayment.');
      }
      autoAttemptsRef.current = 0;
      nextRetryAtRef.current = 0;
      const record = await enqueueOfflineCommand({
        storeId: activeStoreId,
        type: 'CREATE_CREDIT_PAYMENT',
        payload: { customerId, ...payload },
      });
      await refreshCommands();
      return record;
    },
    [activeStoreId, refreshCommands],
  );

  const enqueueStockAdjustment = useCallback(
    async (payload: {
      reasonCode: StockAdjustmentReason;
      notes?: string;
      items: Array<{
        productId: string;
        batchId?: string | null;
        quantityDelta?: string;
        countedQuantity?: string;
      }>;
    }) => {
      if (!activeStoreId) {
        throw new Error('Select a store before queuing offline stock adjustment.');
      }
      autoAttemptsRef.current = 0;
      nextRetryAtRef.current = 0;
      const record = await enqueueOfflineCommand({
        storeId: activeStoreId,
        type: 'CREATE_STOCK_ADJUSTMENT',
        payload,
      });
      await refreshCommands();
      return record;
    },
    [activeStoreId, refreshCommands],
  );

  const resolveConflict = useCallback(
    async (
      commandId: string,
      action: SyncResolutionAction,
      options?: {
        reason?: string;
        adjustedItems?: Array<{
          productId: string;
          inputUnit: string;
          inputQuantity: string;
          discountMinor?: number;
        }>;
      },
    ) => {
      const res = await api.resolveSyncConflict(commandId, {
        action,
        reason: options?.reason,
        adjustedItems: options?.adjustedItems,
      });
      const resolvedResult = res.result ?? res.resultJson ?? null;
      await updateOfflineCommand(commandId, {
        status: 'RESOLVED',
        conflict: null,
        lastError: null,
        serverResult: resolvedResult,
      });
      const receiptNo =
        typeof resolvedResult?.receiptNumber === 'string' ? resolvedResult.receiptNumber : null;
      await updateLocalReceiptSync(commandId, {
        receiptNumber: receiptNo,
        syncState: action === 'VOID' ? 'VOIDED' : 'SYNCED',
      });
      await refreshCommands();
      await refreshServerConflicts();
      await pullChanges();
    },
    [refreshCommands, refreshServerConflicts, pullChanges],
  );

  const retryCommand = useCallback(
    async (commandId: string) => {
      await updateOfflineCommand(commandId, {
        status: 'LOCAL_QUEUED',
        conflict: null,
        lastError: null,
      });
      await refreshCommands();
      if (isOnline) {
        await syncNow();
      }
    },
    [isOnline, refreshCommands, syncNow],
  );

  const discardCommand = useCallback(
    async (commandId: string) => {
      await deleteOfflineCommand(commandId);
      await updateLocalReceiptSync(commandId, { syncState: 'VOIDED' });
      await refreshCommands();
    },
    [refreshCommands],
  );

  const queuedCommands = useMemo(
    () => commands.filter((c) => c.status === 'LOCAL_QUEUED' || c.status === 'IN_FLIGHT'),
    [commands],
  );
  const conflictCommands = useMemo(() => {
    const localConflicts = commands.filter((c) => c.status === 'CONFLICT');
    const seen = new Set(localConflicts.map((c) => c.commandId));
    const merged = [...localConflicts];
    for (const sc of serverConflicts) {
      if (!seen.has(sc.commandId)) {
        merged.push(sc);
      }
    }
    return merged;
  }, [commands, serverConflicts]);
  const rejectedCommands = useMemo(
    () => commands.filter((c) => c.status === 'REJECTED'),
    [commands],
  );

  const openDrawer = useCallback((tab?: DrawerTab) => {
    if (tab) {
      setDrawerTab(tab);
    } else if (conflictCommands.length > 0) {
      setDrawerTab('conflicts');
    } else {
      setDrawerTab('queue');
    }
    void refreshServerConflicts();
    setDrawerOpen(true);
  }, [conflictCommands.length, refreshServerConflicts]);

  const closeDrawer = useCallback(() => setDrawerOpen(false), []);

  const value = useMemo<SyncContextValue>(
    () => ({
      isOnline,
      isSyncing,
      deviceId,
      commands,
      queuedCommands,
      conflictCommands,
      rejectedCommands,
      lastSyncedAt,
      lastSyncMessage,
      drawerOpen,
      drawerTab,
      openDrawer,
      closeDrawer,
      refreshCommands,
      enqueueSaleCommand,
      enqueueCreditPayment,
      enqueueStockAdjustment,
      syncNow,
      pullChanges,
      resolveConflict,
      retryCommand,
      discardCommand,
    }),
    [
      isOnline,
      isSyncing,
      deviceId,
      commands,
      queuedCommands,
      conflictCommands,
      rejectedCommands,
      lastSyncedAt,
      lastSyncMessage,
      drawerOpen,
      drawerTab,
      openDrawer,
      closeDrawer,
      refreshCommands,
      enqueueSaleCommand,
      enqueueCreditPayment,
      enqueueStockAdjustment,
      syncNow,
      pullChanges,
      resolveConflict,
      retryCommand,
      discardCommand,
    ],
  );

  return <SyncContext.Provider value={value}>{children}</SyncContext.Provider>;
}

export function useSync(): SyncContextValue {
  const ctx = useContext(SyncContext);
  if (!ctx) {
    throw new Error('useSync must be used inside SyncProvider');
  }
  return ctx;
}

export function extractConflictAvailableQty(conflict: SyncConflictInfo | null): string | null {
  if (!conflict) return null;
  const raw = conflict.actual.availableSellableQty ?? conflict.actual.available;
  if (typeof raw === 'string' || typeof raw === 'number') {
    return String(raw);
  }
  return null;
}
