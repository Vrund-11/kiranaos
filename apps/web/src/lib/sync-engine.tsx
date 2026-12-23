import type { SyncResolutionAction } from '@kiranaos/contracts';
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
import type { OfflineCommandRecord, SyncConflictInfo } from './types.js';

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
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>('conflicts');

  const syncLockRef = useRef(false);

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

  useEffect(() => {
    void refreshCommands();
  }, [refreshCommands]);

  const pullChanges = useCallback(async () => {
    if (!isAuthenticated || !activeStoreId || !isOnline) return;
    try {
      const meta = await getSyncMetadata();
      const delta = await api.pullSyncChanges(activeStoreId, meta.lastSyncCursor);
      if (delta.products?.length) {
        await upsertCatalogSnapshot(delta.products);
      }
      if (delta.stockBalances?.length) {
        await upsertStockSnapshot(delta.stockBalances);
      }
      if (delta.customers?.length) {
        await upsertCustomersSnapshot(delta.customers);
      }
      const nowIso = new Date().toISOString();
      await setSyncMetaValues({
        storeId: activeStoreId,
        lastSyncCursor: delta.nextCursor ?? meta.lastSyncCursor,
        lastSyncedAt: nowIso,
      });
      setLastSyncedAt(nowIso);
    } catch {
      // Non-fatal: sync/changes may be unavailable offline or before M3 API deploy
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

  const syncNow = useCallback(async () => {
    if (!isAuthenticated || !activeStoreId || !isOnline || syncLockRef.current) {
      return;
    }

    syncLockRef.current = true;
    setIsSyncing(true);
    setLastSyncMessage(null);

    try {
      const meta = await getSyncMetadata();
      const pending = await listQueuedCommands(activeStoreId);

      if (pending.length === 0) {
        await pullChanges();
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
        if (outcome.status === 'APPLIED' || outcome.status === 'DUPLICATE') {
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
        } else if (outcome.status === 'CONFLICT' && outcome.conflict) {
          conflictCount += 1;
          await markCommandConflict(outcome.commandId, outcome.conflict);
          await updateLocalReceiptSync(outcome.commandId, { syncState: 'CONFLICT' });
        } else if (outcome.status === 'REJECTED') {
          rejectedCount += 1;
          await updateOfflineCommand(outcome.commandId, {
            status: 'REJECTED',
            lastError: outcome.error?.message ?? 'Rejected by server.',
          });
        }
      }

      const nowIso = new Date().toISOString();
      await setSyncMetaValues({
        lastSyncCursor: res.syncCursor ?? meta.lastSyncCursor,
        lastSyncedAt: nowIso,
      });
      setLastSyncedAt(nowIso);
      await pullChanges();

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
      // Revert IN_FLIGHT back to LOCAL_QUEUED on transient/network error
      const all = await listOfflineCommands();
      for (const cmd of all) {
        if (cmd.status === 'IN_FLIGHT') {
          await updateOfflineCommand(cmd.commandId, {
            status: 'LOCAL_QUEUED',
            lastError: err instanceof Error ? err.message : 'Network error while syncing',
          });
        }
      }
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
  }, [isAuthenticated, activeStoreId, isOnline, pullChanges, refreshCommands]);

  // Listen to browser online/offline events and auto-flush on reconnect
  useEffect(() => {
    const handleOnline = () => {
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

  useEffect(() => {
    if (isOnline && isAuthenticated && activeStoreId) {
      const hasPending = commands.some((c) => c.status === 'LOCAL_QUEUED');
      if (hasPending) {
        void syncNow();
      }
    }
  }, [isOnline, isAuthenticated, activeStoreId, commands, syncNow]);

  const enqueueSaleCommand = useCallback(
    async (payload: Record<string, unknown>) => {
      if (!activeStoreId) {
        throw new Error('Select a store before queuing offline sale.');
      }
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
      await updateOfflineCommand(commandId, {
        status: 'RESOLVED',
        conflict: null,
        lastError: null,
        serverResult: res.result ?? null,
      });
      const receiptNo =
        typeof res.result?.receiptNumber === 'string' ? res.result.receiptNumber : null;
      await updateLocalReceiptSync(commandId, {
        receiptNumber: receiptNo,
        syncState: action === 'VOID' ? 'VOIDED' : 'SYNCED',
      });
      await refreshCommands();
      await pullChanges();
    },
    [refreshCommands, pullChanges],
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
  const conflictCommands = useMemo(
    () => commands.filter((c) => c.status === 'CONFLICT'),
    [commands],
  );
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
    setDrawerOpen(true);
  }, [conflictCommands.length]);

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
