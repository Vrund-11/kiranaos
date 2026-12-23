import {
  STOCK_ADJUSTMENT_REASON_ENUM,
  type StockAdjustmentReason,
} from '@kiranaos/contracts';
import {
  AlertTriangle,
  ArrowRightLeft,
  Boxes,
  CheckCircle2,
  ClipboardList,
  Plus,
  RefreshCw,
  ShieldAlert,
  Trash2,
  Wrench,
  X,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, ApiClientError, isNetworkError } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import {
  formatDateShort,
  formatDateTimeShort,
  formatFixed4,
  formatINR,
  formatQty,
  getExpiryState,
} from '../lib/format.js';
import { useSync } from '../lib/sync-engine.js';
import type {
  InventoryLedgerEntryDto,
  ProductBatchDto,
  ProductDto,
  ReconciliationRowDto,
  StockBalanceDto,
  StockTransferDto,
} from '../lib/types.js';

type InventoryTab = 'batches' | 'alerts' | 'ledger' | 'transfers' | 'reconciliation';

export default function InventoryPage() {
  const { activeStoreId, stores, hasRole } = useAuth();
  const { isOnline, enqueueStockAdjustment } = useSync();
  const canAdjust = hasRole('OWNER', 'MANAGER', 'INVENTORY_CLERK');
  const canTransferCreate = hasRole('OWNER', 'MANAGER');
  const canReconcile = hasRole('OWNER', 'MANAGER', 'ACCOUNTANT');
  const isOwner = hasRole('OWNER');

  const [tab, setTab] = useState<InventoryTab>('batches');
  const [products, setProducts] = useState<ProductDto[]>([]);
  const [includeInactive, setIncludeInactive] = useState(false);
  const [productSearch, setProductSearch] = useState('');
  const [selectedProductId, setSelectedProductId] = useState('');
  const [balances, setBalances] = useState<StockBalanceDto[]>([]);
  const [balancesCursor, setBalancesCursor] = useState<string | null>(null);
  const [balancesMore, setBalancesMore] = useState(false);
  const [balance, setBalance] = useState<StockBalanceDto | null>(null);
  const [batches, setBatches] = useState<ProductBatchDto[]>([]);
  const [lowStock, setLowStock] = useState<StockBalanceDto[]>([]);
  const [lowStockCursor, setLowStockCursor] = useState<string | null>(null);
  const [lowStockMore, setLowStockMore] = useState(false);
  const [expiring, setExpiring] = useState<ProductBatchDto[]>([]);
  const [expiringCursor, setExpiringCursor] = useState<string | null>(null);
  const [expiringMore, setExpiringMore] = useState(false);
  const [ledger, setLedger] = useState<InventoryLedgerEntryDto[]>([]);
  const [ledgerCursor, setLedgerCursor] = useState<string | null>(null);
  const [ledgerMore, setLedgerMore] = useState(false);
  const [transfers, setTransfers] = useState<StockTransferDto[]>([]);
  const [transfersCursor, setTransfersCursor] = useState<string | null>(null);
  const [transfersMore, setTransfersMore] = useState(false);
  const [reconRows, setReconRows] = useState<ReconciliationRowDto[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [banner, setBanner] = useState<{ tone: 'error' | 'success' | 'info'; text: string } | null>(
    null,
  );

  // Adjustment form state (supports batchId + delta OR countedQuantity mode)
  const [adjProductId, setAdjProductId] = useState('');
  const [adjProductBatches, setAdjProductBatches] = useState<ProductBatchDto[]>([]);
  const [adjBatchId, setAdjBatchId] = useState('');
  const [adjMode, setAdjMode] = useState<'DELTA' | 'COUNT'>('DELTA');
  const [adjReason, setAdjReason] = useState<StockAdjustmentReason>('CYCLE_COUNT');
  const [adjDelta, setAdjDelta] = useState('1');
  const [adjCounted, setAdjCounted] = useState('0');
  const [adjNotes, setAdjNotes] = useState('');
  const [submittingAdj, setSubmittingAdj] = useState(false);

  // Multi-item Transfer form state
  const [toStoreId, setToStoreId] = useState('');
  const [trLines, setTrLines] = useState<Array<{ productId: string; quantityRequested: string }>>(
    [],
  );
  const [trNotes, setTrNotes] = useState('');
  const [submittingTransfer, setSubmittingTransfer] = useState(false);

  // Partial receive modal for transfers
  const [receivingTransfer, setReceivingTransfer] = useState<StockTransferDto | null>(null);
  const [receiveQtys, setReceiveQtys] = useState<Record<string, string>>({});
  const [submittingTransferReceive, setSubmittingTransferReceive] = useState(false);

  // Repair modal state (Owner only)
  const [repairRow, setRepairRow] = useState<ReconciliationRowDto | null>(null);
  const [repairDirection, setRepairDirection] = useState<
    'ALIGN_BALANCE_TO_LEDGER' | 'LEDGER_CORRECTION_TO_COUNT'
  >('ALIGN_BALANCE_TO_LEDGER');
  const [repairCount, setRepairCount] = useState('');
  const [repairReason, setRepairReason] = useState('');
  const [submittingRepair, setSubmittingRepair] = useState(false);

  const loadBaseProducts = useCallback(async () => {
    if (!activeStoreId || !isOnline) return;
    try {
      const res = await api.listProducts({
        storeId: activeStoreId,
        search: productSearch.trim() || undefined,
        active: includeInactive ? undefined : 'true',
        limit: 200,
      });
      const rows = res.data ?? [];
      setProducts(rows);
      if (rows[0]) {
        setSelectedProductId((prev) => prev || rows[0]!.id);
        setAdjProductId((prev) => prev || rows[0]!.id);
        setTrLines((prev) =>
          prev.length > 0 ? prev : [{ productId: rows[0]!.id, quantityRequested: '1' }],
        );
      }
      const otherStore = stores.find((s) => s.id !== activeStoreId);
      if (otherStore) {
        setToStoreId((prev) => prev || otherStore.id);
      }
    } catch {
      // Handled per-tab
    }
  }, [activeStoreId, isOnline, stores, includeInactive, productSearch]);

  useEffect(() => {
    void loadBaseProducts();
  }, [loadBaseProducts]);

  useEffect(() => {
    if (!activeStoreId || !adjProductId || !isOnline) {
      setAdjProductBatches([]);
      return;
    }
    void api
      .getProductInventory(adjProductId, activeStoreId)
      .then((res) => {
        setAdjProductBatches(res.batches ?? []);
        setAdjBatchId('');
      })
      .catch(() => setAdjProductBatches([]));
  }, [adjProductId, activeStoreId, isOnline]);

  const loadBalances = useCallback(
    async (cursorArg?: string) => {
      if (!activeStoreId || !isOnline) return;
      try {
        const res = await api.listInventoryBalances({
          storeId: activeStoreId,
          search: productSearch.trim() || undefined,
          active: includeInactive ? 'all' : 'true',
          cursor: cursorArg,
          limit: 25,
        });
        setBalances((prev) => (cursorArg ? [...prev, ...(res.data ?? [])] : (res.data ?? [])));
        setBalancesCursor(res.page?.nextCursor ?? null);
        setBalancesMore(Boolean(res.page?.hasMore));
      } catch {
        // Ignore
      }
    },
    [activeStoreId, isOnline, productSearch, includeInactive],
  );

  const loadProductDetail = useCallback(async () => {
    if (!activeStoreId || !selectedProductId || !isOnline) return;
    setLoading(true);
    try {
      const [detail] = await Promise.all([
        api.getProductInventory(selectedProductId, activeStoreId),
        loadBalances(),
      ]);
      setBalance(detail.balance);
      setBatches(detail.batches ?? []);
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Unable to load product batches.',
      });
    } finally {
      setLoading(false);
    }
  }, [activeStoreId, selectedProductId, isOnline, loadBalances]);

  const loadAlerts = useCallback(
    async (opts?: { lowCursor?: string; expCursor?: string }) => {
      if (!activeStoreId || !isOnline) return;
      setLoading(true);
      try {
        const [lowRes, expRes] = await Promise.all([
          api.listLowStock(activeStoreId, opts?.lowCursor),
          api.listExpiring(activeStoreId, 30, opts?.expCursor),
        ]);
        setLowStock((prev) =>
          opts?.lowCursor ? [...prev, ...(lowRes.data ?? [])] : (lowRes.data ?? []),
        );
        setLowStockCursor(lowRes.page?.nextCursor ?? null);
        setLowStockMore(Boolean(lowRes.page?.hasMore));
        setExpiring((prev) =>
          opts?.expCursor ? [...prev, ...(expRes.data ?? [])] : (expRes.data ?? []),
        );
        setExpiringCursor(expRes.page?.nextCursor ?? null);
        setExpiringMore(Boolean(expRes.page?.hasMore));
      } catch (err) {
        setBanner({
          tone: 'error',
          text: err instanceof ApiClientError ? err.message : 'Unable to load stock alerts.',
        });
      } finally {
        setLoading(false);
      }
    },
    [activeStoreId, isOnline],
  );

  const loadLedger = useCallback(
    async (cursorArg?: string) => {
      if (!activeStoreId || !isOnline) return;
      setLoading(true);
      try {
        const res = await api.listInventoryLedger({
          storeId: activeStoreId,
          cursor: cursorArg,
        });
        setLedger((prev) => (cursorArg ? [...prev, ...(res.data ?? [])] : (res.data ?? [])));
        setLedgerCursor(res.page?.nextCursor ?? null);
        setLedgerMore(Boolean(res.page?.hasMore));
      } catch (err) {
        setBanner({
          tone: 'error',
          text: err instanceof ApiClientError ? err.message : 'Unable to load inventory ledger.',
        });
      } finally {
        setLoading(false);
      }
    },
    [activeStoreId, isOnline],
  );

  const loadTransfers = useCallback(
    async (cursorArg?: string) => {
      if (!activeStoreId || !isOnline) return;
      setLoading(true);
      try {
        const res = await api.listTransfers(activeStoreId, cursorArg);
        setTransfers((prev) => (cursorArg ? [...prev, ...(res.data ?? [])] : (res.data ?? [])));
        setTransfersCursor(res.page?.nextCursor ?? null);
        setTransfersMore(Boolean(res.page?.hasMore));
      } catch (err) {
        setBanner({
          tone: 'error',
          text: err instanceof ApiClientError ? err.message : 'Unable to load stock transfers.',
        });
      } finally {
        setLoading(false);
      }
    },
    [activeStoreId, isOnline],
  );

  const runReconciliationCheck = useCallback(async () => {
    if (!activeStoreId || !isOnline) return;
    setLoading(true);
    setBanner(null);
    try {
      const res = await api.getReconciliation(activeStoreId);
      setReconRows(res.drifts ?? []);
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Reconciliation check failed.',
      });
    } finally {
      setLoading(false);
    }
  }, [activeStoreId, isOnline]);

  useEffect(() => {
    if (tab === 'batches') void loadProductDetail();
    if (tab === 'alerts') void loadAlerts();
    if (tab === 'ledger') void loadLedger();
    if (tab === 'transfers') void loadTransfers();
    if (tab === 'reconciliation' && reconRows === null && canReconcile) {
      void runReconciliationCheck();
    }
  }, [
    tab,
    loadProductDetail,
    loadAlerts,
    loadLedger,
    loadTransfers,
    reconRows,
    canReconcile,
    runReconciliationCheck,
  ]);

  const handleAdjustment = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeStoreId || !adjProductId) return;
    setSubmittingAdj(true);
    setBanner(null);

    const itemPayload = {
      productId: adjProductId,
      batchId: adjBatchId || null,
      ...(adjMode === 'COUNT'
        ? { countedQuantity: adjCounted.trim() }
        : { quantityDelta: adjDelta.trim() }),
    };

    const queueOfflineAdj = async () => {
      const cmd = await enqueueStockAdjustment({
        reasonCode: adjReason,
        notes: adjNotes.trim() || undefined,
        items: [itemPayload],
      });
      setAdjNotes('');
      setBanner({
        tone: 'info',
        text: `Offline stock adjustment queued as ${cmd.commandId}. Will sync on reconnect.`,
      });
    };

    try {
      if (!isOnline) {
        await queueOfflineAdj();
        return;
      }
      await api.createStockAdjustment({
        storeId: activeStoreId,
        reasonCode: adjReason,
        notes: adjNotes.trim() || undefined,
        items: [itemPayload],
      });
      setAdjNotes('');
      setBanner({ tone: 'success', text: 'Stock adjustment recorded to ledger.' });
      await loadLedger();
    } catch (err) {
      if (isNetworkError(err)) {
        await queueOfflineAdj();
      } else {
        setBanner({
          tone: 'error',
          text: err instanceof ApiClientError ? err.message : 'Failed to record stock adjustment.',
        });
      }
    } finally {
      setSubmittingAdj(false);
    }
  };

  const handleCreateTransfer = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeStoreId || !toStoreId || trLines.length === 0) return;
    setSubmittingTransfer(true);
    setBanner(null);
    try {
      const created = await api.createTransfer({
        fromStoreId: activeStoreId,
        toStoreId,
        notes: trNotes.trim() || undefined,
        items: trLines.map((l) => ({
          productId: l.productId,
          quantityRequested: l.quantityRequested.trim(),
        })),
      });
      setTrNotes('');
      setBanner({ tone: 'success', text: `Transfer ${created.transferNumber} drafted.` });
      await loadTransfers();
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Failed to create transfer.',
      });
    } finally {
      setSubmittingTransfer(false);
    }
  };

  const handleDispatchTransfer = async (transferId: string) => {
    setBanner(null);
    try {
      await api.dispatchTransfer(transferId);
      setBanner({ tone: 'success', text: 'Transfer dispatched from source store.' });
      await loadTransfers();
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Dispatch failed.',
      });
    }
  };

  const handleCancelTransfer = async (transferId: string) => {
    setBanner(null);
    try {
      await api.cancelTransfer(transferId);
      setBanner({ tone: 'success', text: 'Transfer draft cancelled.' });
      await loadTransfers();
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Cancel transfer failed.',
      });
    }
  };

  const openReceiveTransferModal = (tr: StockTransferDto) => {
    setReceivingTransfer(tr);
    const initial: Record<string, string> = {};
    for (const it of tr.items) {
      const remaining = Math.max(
        0,
        Number(it.quantityDispatched ?? it.quantityRequested) - Number(it.quantityReceived ?? 0),
      );
      initial[it.id] = String(remaining);
    }
    setReceiveQtys(initial);
  };

  const handleReceiveTransferSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!receivingTransfer) return;
    const payloadItems = receivingTransfer.items
      .map((it) => ({
        transferItemId: it.id,
        quantityReceived: (receiveQtys[it.id] ?? '0').trim(),
      }))
      .filter((it) => Number(it.quantityReceived) > 0);
    if (payloadItems.length === 0) {
      setBanner({ tone: 'error', text: 'Enter quantity > 0 for at least one line.' });
      return;
    }
    setSubmittingTransferReceive(true);
    setBanner(null);
    try {
      const res = await api.receiveTransfer(receivingTransfer.id, payloadItems);
      setReceivingTransfer(null);
      setBanner({
        tone: 'success',
        text: `Transfer ${receivingTransfer.transferNumber} status: ${res.status}.`,
      });
      await loadTransfers();
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Receive transfer failed.',
      });
    } finally {
      setSubmittingTransferReceive(false);
    }
  };

  const handleRepairSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!repairRow || repairReason.trim().length < 3) return;
    setSubmittingRepair(true);
    setBanner(null);
    try {
      await api.repairReconciliation({
        storeId: repairRow.storeId,
        productId: repairRow.productId,
        direction: repairDirection,
        countedQuantity:
          repairDirection === 'LEDGER_CORRECTION_TO_COUNT' ? repairCount.trim() : undefined,
        reason: repairReason.trim(),
      });
      setRepairRow(null);
      setRepairReason('');
      setBanner({ tone: 'success', text: 'Reconciliation repair committed.' });
      await runReconciliationCheck();
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Reconciliation repair failed.',
      });
    } finally {
      setSubmittingRepair(false);
    }
  };

  const expiryBadge = (expiresAt: string | null) => {
    const state = getExpiryState(expiresAt);
    if (state === 'EXPIRED') {
      return (
        <span className="inline-flex items-center gap-1 rounded bg-red-950/80 px-2 py-0.5 text-[10px] font-bold text-red-200">
          <AlertTriangle className="h-3 w-3" />
          EXPIRED ({expiresAt})
        </span>
      );
    }
    if (state === 'EXPIRING_SOON') {
      return (
        <span className="inline-flex items-center gap-1 rounded bg-amber-950/80 px-2 py-0.5 text-[10px] font-bold text-amber-200">
          <AlertTriangle className="h-3 w-3" />
          EXPIRING ({expiresAt})
        </span>
      );
    }
    if (state === 'OK') {
      return (
        <span className="rounded bg-emerald-950/60 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
          OK ({expiresAt})
        </span>
      );
    }
    return <span className="text-[#94A3B8]">No Expiry (FIFO)</span>;
  };

  const driftRows = (reconRows ?? []).filter(
    (r) => Number(r.balanceVsLedgerDrift) !== 0 || Number(r.balanceVsBatchDrift) !== 0,
  );

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-heading text-2xl font-bold">
            Inventory, FEFO Batches &amp; Reconciliation
          </h1>
          <p className="text-xs text-[#94A3B8]">
            Inspect active expiry lots, append-only ledger events, transfers, and ledger drift
          </p>
        </div>
      </div>

      {banner && (
        <div
          role={banner.tone === 'error' ? 'alert' : 'status'}
          className={`flex items-center gap-2 rounded-lg border px-4 py-3 text-xs font-semibold ${
            banner.tone === 'error'
              ? 'border-[#EF4444] bg-[#EF4444]/15 text-red-200'
              : 'border-emerald-500/50 bg-emerald-950/50 text-emerald-200'
          }`}
        >
          {banner.tone === 'error' ? (
            <AlertTriangle className="h-4 w-4 shrink-0" />
          ) : (
            <CheckCircle2 className="h-4 w-4 shrink-0" />
          )}
          <span>{banner.text}</span>
        </div>
      )}

      <div className="flex flex-wrap gap-2 border-b border-[#334155] pb-3">
        {[
          { id: 'batches' as const, label: 'Batches & Stock', icon: Boxes },
          { id: 'alerts' as const, label: 'Low Stock & Expiry', icon: AlertTriangle },
          { id: 'ledger' as const, label: 'Ledger & Adjustments', icon: ClipboardList },
          { id: 'transfers' as const, label: 'Inter-Store Transfers', icon: ArrowRightLeft },
          ...(canReconcile
            ? [{ id: 'reconciliation' as const, label: 'Reconciliation Check', icon: ShieldAlert }]
            : []),
        ].map((item) => {
          const Icon = item.icon;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id)}
              className={`inline-flex min-h-11 items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-semibold transition-colors ${
                tab === item.id
                  ? 'bg-[#EF4444] text-black'
                  : 'border border-[#334155] bg-[#0E1223] text-[#94A3B8] hover:text-[#F8FAFC]'
              }`}
            >
              <Icon className="h-4 w-4" />
              {item.label}
            </button>
          );
        })}
      </div>

      {tab === 'batches' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-60 flex-1">
              <label htmlFor="inv-prod-search" className="block text-xs font-semibold text-[#94A3B8]">
                Search SKUs
              </label>
              <input
                id="inv-prod-search"
                type="text"
                value={productSearch}
                onChange={(e) => setProductSearch(e.target.value)}
                placeholder="Filter by product name or SKU…"
                className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#0E1223] px-3 py-2 text-sm text-[#F8FAFC]"
              />
            </div>
            <div className="min-w-72 flex-1">
              <label htmlFor="inv-prod-select" className="block text-xs font-semibold text-[#94A3B8]">
                Inspect Product Batches
              </label>
              <select
                id="inv-prod-select"
                value={selectedProductId}
                onChange={(e) => setSelectedProductId(e.target.value)}
                className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#0E1223] px-3 py-2 text-sm text-[#F8FAFC]"
              >
                {products.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.sku}){!p.active ? ' [INACTIVE]' : ''}
                  </option>
                ))}
              </select>
            </div>
            <label className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-[#334155] bg-[#0E1223] px-3 text-xs font-semibold cursor-pointer">
              <input
                type="checkbox"
                checked={includeInactive}
                onChange={(e) => setIncludeInactive(e.target.checked)}
                className="h-4 w-4 accent-[#EF4444]"
              />
              <span>Include Inactive SKUs</span>
            </label>
            <button
              type="button"
              onClick={() => void loadProductDetail()}
              className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-[#334155] bg-[#0E1223] px-3 py-2 text-xs font-semibold"
            >
              <RefreshCw className="h-4 w-4" />
              Refresh
            </button>
          </div>

          {balance && (
            <div className="grid gap-3 sm:grid-cols-3">
              <div className="rounded-xl border border-[#334155] bg-[#0E1223] p-4 tabular-nums">
                <p className="text-xs text-[#94A3B8]">On Hand</p>
                <p className="mt-1 font-heading text-xl font-bold">
                  {formatQty(balance.quantityOnHand, balance.baseUnit)}
                </p>
              </div>
              <div className="rounded-xl border border-[#334155] bg-[#0E1223] p-4 tabular-nums">
                <p className="text-xs text-[#94A3B8]">Reserved</p>
                <p className="mt-1 font-heading text-xl font-bold">
                  {formatQty(balance.quantityReserved, balance.baseUnit)}
                </p>
              </div>
              <div className="rounded-xl border border-[#334155] bg-[#0E1223] p-4 tabular-nums">
                <p className="text-xs text-[#94A3B8]">Balance Version</p>
                <p className="mt-1 font-mono text-xl font-bold">v{balance.version}</p>
              </div>
            </div>
          )}

          <div className="overflow-x-auto rounded-xl border border-[#334155] bg-[#0E1223]">
            <table className="w-full text-left text-xs tabular-nums">
              <thead>
                <tr className="border-b border-[#334155] bg-[#0F172A] text-[#94A3B8]">
                  <th scope="col" className="px-4 py-3 font-semibold">Batch #</th>
                  <th scope="col" className="px-4 py-3 text-right font-semibold">Remaining Qty</th>
                  <th scope="col" className="px-4 py-3 text-right font-semibold">Unit Cost</th>
                  <th scope="col" className="px-4 py-3 font-semibold">Received</th>
                  <th scope="col" className="px-4 py-3 font-semibold">FEFO Expiry Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1E293B]">
                {loading ? (
                  <tr>
                    <td colSpan={5} className="px-4 py-6 text-center text-[#94A3B8]">
                      Loading batches…
                    </td>
                  </tr>
                ) : batches.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-4 py-6 text-center text-[#94A3B8]">
                      No batches recorded for this product in current store.
                    </td>
                  </tr>
                ) : (
                  batches.map((b) => (
                    <tr key={b.id}>
                      <td className="px-4 py-3 font-mono font-semibold text-[#F8FAFC]">
                        {b.batchNumber}
                      </td>
                      <td className="px-4 py-3 text-right font-bold">{formatFixed4(b.quantity)}</td>
                      <td className="px-4 py-3 text-right">{formatINR(b.unitCostMinor)}</td>
                      <td className="px-4 py-3 text-[#94A3B8]">{formatDateShort(b.receivedAt)}</td>
                      <td className="px-4 py-3">{expiryBadge(b.expiresAt)}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          {balances.length > 0 && (
            <div className="space-y-2">
              <h2 className="font-heading text-sm font-bold text-[#94A3B8]">
                Store Stock Balances ({balances.length})
              </h2>
              <div className="overflow-x-auto rounded-xl border border-[#334155] bg-[#0E1223]">
                <table className="w-full text-left text-xs tabular-nums">
                  <thead>
                    <tr className="border-b border-[#334155] bg-[#0F172A] text-[#94A3B8]">
                      <th scope="col" className="px-4 py-2.5 font-semibold">SKU</th>
                      <th scope="col" className="px-4 py-2.5 font-semibold">Product</th>
                      <th scope="col" className="px-4 py-2.5 text-right font-semibold">On Hand</th>
                      <th scope="col" className="px-4 py-2.5 text-right font-semibold">Reserved</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#1E293B]">
                    {balances.map((sb) => (
                      <tr
                        key={`${sb.storeId}-${sb.productId}`}
                        onClick={() => setSelectedProductId(sb.productId)}
                        className="cursor-pointer hover:bg-[#0F172A]/60"
                      >
                        <td className="px-4 py-2 font-mono">{sb.sku ?? '—'}</td>
                        <td className="px-4 py-2 font-semibold text-[#F8FAFC]">
                          {sb.productName ?? sb.productId}
                          {sb.active === false && (
                            <span className="ml-2 rounded bg-red-950/70 px-1.5 py-0.5 text-[10px] text-red-300">
                              INACTIVE
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-2 text-right font-bold">
                          {formatQty(sb.quantityOnHand, sb.baseUnit)}
                        </td>
                        <td className="px-4 py-2 text-right">
                          {formatQty(sb.quantityReserved, sb.baseUnit)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {balancesMore && balancesCursor && (
                <div className="flex justify-center">
                  <button
                    type="button"
                    onClick={() => void loadBalances(balancesCursor)}
                    className="min-h-11 rounded-lg border border-[#334155] bg-[#1E293B] px-4 py-2 text-xs font-semibold"
                  >
                    Load more balances
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {tab === 'alerts' && (
        <div className="grid gap-5 lg:grid-cols-2">
          <div className="rounded-xl border border-[#334155] bg-[#0E1223] p-4 space-y-3">
            <h2 className="font-heading text-base font-bold">Low Stock Alerts</h2>
            {lowStock.length === 0 ? (
              <p className="text-xs text-emerald-300">All stock levels are above reorder thresholds.</p>
            ) : (
              <div className="space-y-2">
                {lowStock.map((row) => (
                  <div
                    key={`${row.storeId}-${row.productId}`}
                    className="flex items-center justify-between rounded-lg border border-[#334155] bg-[#020617] p-3 text-xs tabular-nums"
                  >
                    <div>
                      <p className="font-semibold text-[#F8FAFC]">
                        {row.productName ?? row.productId}
                      </p>
                      <p className="font-mono text-[11px] text-[#94A3B8]">{row.sku}</p>
                    </div>
                    <div className="text-right">
                      <p className="font-bold text-amber-300">
                        {formatQty(row.quantityOnHand, row.baseUnit)}
                      </p>
                      <p className="text-[11px] text-[#94A3B8]">
                        Reorder ≤ {formatQty(row.reorderLevel, row.baseUnit)}
                      </p>
                    </div>
                  </div>
                ))}
                {lowStockMore && lowStockCursor && (
                  <button
                    type="button"
                    onClick={() => void loadAlerts({ lowCursor: lowStockCursor })}
                    className="min-h-11 w-full rounded-lg border border-[#334155] bg-[#1E293B] py-2 text-xs font-semibold"
                  >
                    Load more low-stock alerts
                  </button>
                )}
              </div>
            )}
          </div>

          <div className="rounded-xl border border-[#334155] bg-[#0E1223] p-4 space-y-3">
            <h2 className="font-heading text-base font-bold">Expiring &amp; Expired Batches (30d)</h2>
            {expiring.length === 0 ? (
              <p className="text-xs text-emerald-300">No batches expiring within 30 days.</p>
            ) : (
              <div className="space-y-2">
                {expiring.map((b) => (
                  <div
                    key={b.id}
                    className="flex items-center justify-between gap-2 rounded-lg border border-[#334155] bg-[#020617] p-3 text-xs tabular-nums"
                  >
                    <div>
                      <p className="font-semibold text-[#F8FAFC]">{b.productName ?? b.productId}</p>
                      <p className="font-mono text-[11px] text-[#94A3B8]">
                        {b.batchNumber} · Qty {formatFixed4(b.quantity)}
                      </p>
                    </div>
                    <div>{expiryBadge(b.expiresAt)}</div>
                  </div>
                ))}
                {expiringMore && expiringCursor && (
                  <button
                    type="button"
                    onClick={() => void loadAlerts({ expCursor: expiringCursor })}
                    className="min-h-11 w-full rounded-lg border border-[#334155] bg-[#1E293B] py-2 text-xs font-semibold"
                  >
                    Load more expiring batches
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {tab === 'ledger' && (
        <div className="space-y-4">
          {canAdjust && (
            <form
              onSubmit={(e) => void handleAdjustment(e)}
              className="rounded-xl border border-[#334155] bg-[#0E1223] p-4 space-y-3"
            >
              <div className="grid gap-3 sm:grid-cols-12">
                <div className="sm:col-span-3">
                  <label htmlFor="adj-prod" className="block text-xs font-semibold text-[#94A3B8]">
                    Product
                  </label>
                  <select
                    id="adj-prod"
                    value={adjProductId}
                    onChange={(e) => setAdjProductId(e.target.value)}
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-xs text-[#F8FAFC]"
                  >
                    {products.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} ({p.baseUnit})
                      </option>
                    ))}
                  </select>
                </div>
                <div className="sm:col-span-3">
                  <label htmlFor="adj-batch" className="block text-xs font-semibold text-[#94A3B8]">
                    Batch (optional — recommended for expiry)
                  </label>
                  <select
                    id="adj-batch"
                    value={adjBatchId}
                    onChange={(e) => setAdjBatchId(e.target.value)}
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-xs text-[#F8FAFC]"
                  >
                    <option value="">Auto FEFO / FIFO</option>
                    {adjProductBatches.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.batchNumber} (Qty {formatFixed4(b.quantity)}
                        {b.expiresAt ? `, exp ${b.expiresAt}` : ''})
                      </option>
                    ))}
                  </select>
                </div>
                <div className="sm:col-span-3">
                  <label htmlFor="adj-reason" className="block text-xs font-semibold text-[#94A3B8]">
                    Reason Code
                  </label>
                  <select
                    id="adj-reason"
                    value={adjReason}
                    onChange={(e) => setAdjReason(e.target.value as StockAdjustmentReason)}
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-xs text-[#F8FAFC]"
                  >
                    {STOCK_ADJUSTMENT_REASON_ENUM.filter(
                      (r) => r !== 'RECONCILIATION_REPAIR',
                    ).map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="sm:col-span-3">
                  <div className="flex items-center justify-between">
                    <label htmlFor="adj-val" className="block text-xs font-semibold text-[#94A3B8]">
                      {adjMode === 'COUNT' ? 'Physical Count' : 'Qty Delta (+/-)'}
                    </label>
                    <button
                      type="button"
                      onClick={() => setAdjMode((m) => (m === 'DELTA' ? 'COUNT' : 'DELTA'))}
                      className="text-[11px] font-semibold text-[#EF4444] underline"
                    >
                      Switch to {adjMode === 'DELTA' ? 'Physical Count' : 'Delta'}
                    </button>
                  </div>
                  <input
                    id="adj-val"
                    type="text"
                    value={adjMode === 'COUNT' ? adjCounted : adjDelta}
                    onChange={(e) =>
                      adjMode === 'COUNT'
                        ? setAdjCounted(e.target.value)
                        : setAdjDelta(e.target.value)
                    }
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-xs text-[#F8FAFC] tabular-nums"
                  />
                </div>
              </div>
              <div className="flex gap-2">
                <input
                  type="text"
                  aria-label="Adjustment notes"
                  placeholder="Optional audit note"
                  value={adjNotes}
                  onChange={(e) => setAdjNotes(e.target.value)}
                  className="min-h-11 flex-1 rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-xs text-[#F8FAFC]"
                />
                <button
                  type="submit"
                  disabled={submittingAdj}
                  className="min-h-11 rounded-lg bg-[#EF4444] px-4 py-2 text-xs font-bold text-black hover:opacity-90 disabled:opacity-50"
                >
                  {submittingAdj
                    ? 'Saving…'
                    : isOnline
                      ? 'Commit Adjustment'
                      : 'Queue Offline Adjustment'}
                </button>
              </div>
            </form>
          )}

          <div className="overflow-x-auto rounded-xl border border-[#334155] bg-[#0E1223]">
            <table className="w-full text-left text-xs tabular-nums">
              <thead>
                <tr className="border-b border-[#334155] bg-[#0F172A] text-[#94A3B8]">
                  <th scope="col" className="px-4 py-3 font-semibold">Time</th>
                  <th scope="col" className="px-4 py-3 font-semibold">Product</th>
                  <th scope="col" className="px-4 py-3 font-semibold">Event</th>
                  <th scope="col" className="px-4 py-3 font-semibold">Batch</th>
                  <th scope="col" className="px-4 py-3 text-right font-semibold">Delta</th>
                  <th scope="col" className="px-4 py-3 font-semibold">Reason</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1E293B]">
                {ledger.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-6 text-center text-[#94A3B8]">
                      No ledger events found.
                    </td>
                  </tr>
                ) : (
                  ledger.map((e) => {
                    const pos = Number(e.quantityDelta) > 0;
                    return (
                      <tr key={e.id}>
                        <td className="px-4 py-3 text-[#94A3B8]">{formatDateTimeShort(e.createdAt)}</td>
                        <td className="px-4 py-3 font-semibold text-[#F8FAFC]">
                          {e.productName ?? e.productId}
                        </td>
                        <td className="px-4 py-3">
                          <span className="rounded bg-[#1E293B] px-2 py-0.5 text-[10px] font-bold">
                            {e.eventType}
                          </span>
                        </td>
                        <td className="px-4 py-3 font-mono text-[#94A3B8]">
                          {e.batchNumber ?? '—'}
                        </td>
                        <td
                          className={`px-4 py-3 text-right font-bold ${
                            pos ? 'text-emerald-300' : 'text-amber-300'
                          }`}
                        >
                          {pos ? `+${formatFixed4(e.quantityDelta)}` : formatFixed4(e.quantityDelta)}
                        </td>
                        <td className="px-4 py-3 text-[#94A3B8]">{e.reason ?? '—'}</td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
          {ledgerMore && ledgerCursor && (
            <div className="flex justify-center">
              <button
                type="button"
                onClick={() => void loadLedger(ledgerCursor)}
                className="min-h-11 rounded-lg border border-[#334155] bg-[#1E293B] px-4 py-2 text-xs font-semibold"
              >
                Load more ledger entries
              </button>
            </div>
          )}
        </div>
      )}

      {tab === 'transfers' && (
        <div className="space-y-4">
          {canTransferCreate && stores.length > 1 && (
            <form
              onSubmit={(e) => void handleCreateTransfer(e)}
              className="rounded-xl border border-[#334155] bg-[#0E1223] p-4 space-y-3"
            >
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label htmlFor="tr-to" className="block text-xs font-semibold text-[#94A3B8]">
                    Destination Store
                  </label>
                  <select
                    id="tr-to"
                    value={toStoreId}
                    onChange={(e) => setToStoreId(e.target.value)}
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-xs text-[#F8FAFC]"
                  >
                    {stores
                      .filter((s) => s.id !== activeStoreId)
                      .map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name}
                        </option>
                      ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="tr-notes" className="block text-xs font-semibold text-[#94A3B8]">
                    Transfer Notes (optional)
                  </label>
                  <input
                    id="tr-notes"
                    type="text"
                    placeholder="Optional note"
                    value={trNotes}
                    onChange={(e) => setTrNotes(e.target.value)}
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-xs text-[#F8FAFC]"
                  />
                </div>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-[#94A3B8]">Transfer Items</span>
                  <button
                    type="button"
                    onClick={() => {
                      if (!products[0]) return;
                      setTrLines((prev) => [
                        ...prev,
                        { productId: products[0]!.id, quantityRequested: '1' },
                      ]);
                    }}
                    className="inline-flex min-h-9 items-center gap-1 rounded border border-[#334155] bg-[#1E293B] px-2.5 py-1 text-xs font-semibold"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Add Item
                  </button>
                </div>
                {trLines.map((line, idx) => (
                  <div key={idx} className="flex gap-2">
                    <select
                      aria-label={`Transfer item ${idx + 1} product`}
                      value={line.productId}
                      onChange={(e) =>
                        setTrLines((prev) =>
                          prev.map((l, i) =>
                            i === idx ? { ...l, productId: e.target.value } : l,
                          ),
                        )
                      }
                      className="min-h-11 flex-1 rounded-lg border border-[#334155] bg-[#020617] px-3 text-xs text-[#F8FAFC]"
                    >
                      {products.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name} ({p.baseUnit})
                        </option>
                      ))}
                    </select>
                    <input
                      type="text"
                      inputMode="decimal"
                      aria-label={`Transfer item ${idx + 1} quantity`}
                      value={line.quantityRequested}
                      onChange={(e) =>
                        setTrLines((prev) =>
                          prev.map((l, i) =>
                            i === idx ? { ...l, quantityRequested: e.target.value } : l,
                          ),
                        )
                      }
                      className="min-h-11 w-28 rounded-lg border border-[#334155] bg-[#020617] px-3 text-xs text-[#F8FAFC] tabular-nums"
                    />
                    <button
                      type="button"
                      disabled={trLines.length <= 1}
                      onClick={() => setTrLines((prev) => prev.filter((_, i) => i !== idx))}
                      aria-label="Remove transfer line"
                      className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-[#334155] bg-[#1E293B] text-[#94A3B8] hover:text-[#EF4444] disabled:opacity-40"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                ))}
              </div>

              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={!isOnline || submittingTransfer}
                  className="min-h-11 rounded-lg bg-[#EF4444] px-4 py-2 text-xs font-bold text-black hover:opacity-90 disabled:opacity-50"
                >
                  Create Draft Transfer
                </button>
              </div>
            </form>
          )}

          <div className="space-y-2.5">
            {transfers.length === 0 ? (
              <div className="rounded-xl border border-[#334155] bg-[#0E1223] p-8 text-center text-xs text-[#94A3B8]">
                No inter-store transfers yet.
              </div>
            ) : (
              transfers.map((tr) => (
                <div
                  key={tr.id}
                  className="rounded-xl border border-[#334155] bg-[#0E1223] p-4 space-y-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-sm font-bold">{tr.transferNumber}</span>
                        <span className="rounded bg-[#1E293B] px-2 py-0.5 text-[10px] font-bold">
                          {tr.status}
                        </span>
                      </div>
                      <p className="mt-1 text-xs text-[#94A3B8]">
                        {tr.fromStoreName ?? tr.fromStoreId} → {tr.toStoreName ?? tr.toStoreId} ·{' '}
                        {formatDateShort(tr.createdAt)}
                      </p>
                    </div>

                    <div className="flex flex-wrap gap-2">
                      {tr.status === 'DRAFT' && tr.fromStoreId === activeStoreId && canAdjust && (
                        <button
                          type="button"
                          onClick={() => void handleDispatchTransfer(tr.id)}
                          className="min-h-11 rounded-lg bg-[#EF4444] px-3.5 py-2 text-xs font-bold text-black"
                        >
                          Dispatch
                        </button>
                      )}
                      {tr.status === 'DRAFT' && tr.fromStoreId === activeStoreId && canTransferCreate && (
                        <button
                          type="button"
                          onClick={() => void handleCancelTransfer(tr.id)}
                          className="inline-flex min-h-11 items-center gap-1 rounded-lg border border-red-500/40 bg-red-950/40 px-3 py-2 text-xs font-semibold text-red-200"
                        >
                          <XCircle className="h-3.5 w-3.5" />
                          Cancel
                        </button>
                      )}
                      {(tr.status === 'DISPATCHED' || tr.status === 'PARTIALLY_RECEIVED') &&
                        tr.toStoreId === activeStoreId &&
                        canAdjust && (
                          <button
                            type="button"
                            onClick={() => openReceiveTransferModal(tr)}
                            className="min-h-11 rounded-lg bg-emerald-500 px-3.5 py-2 text-xs font-bold text-black"
                          >
                            Receive Stock
                          </button>
                        )}
                    </div>
                  </div>

                  {tr.items && tr.items.length > 0 && (
                    <div className="overflow-x-auto rounded-lg border border-[#334155] bg-[#020617]">
                      <table className="w-full text-left text-xs tabular-nums">
                        <thead>
                          <tr className="border-b border-[#334155] text-[#94A3B8]">
                            <th scope="col" className="px-3 py-2 font-semibold">Product</th>
                            <th scope="col" className="px-3 py-2 text-right font-semibold">Requested</th>
                            <th scope="col" className="px-3 py-2 text-right font-semibold">Dispatched</th>
                            <th scope="col" className="px-3 py-2 text-right font-semibold">Received</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#1E293B]">
                          {tr.items.map((it) => (
                            <tr key={it.id}>
                              <td className="px-3 py-1.5 font-semibold text-[#F8FAFC]">
                                {it.productName ?? it.productId}
                              </td>
                              <td className="px-3 py-1.5 text-right">
                                {formatFixed4(it.quantityRequested)}
                              </td>
                              <td className="px-3 py-1.5 text-right">
                                {formatFixed4(it.quantityDispatched ?? '0')}
                              </td>
                              <td className="px-3 py-1.5 text-right">
                                {formatFixed4(it.quantityReceived ?? '0')}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              ))
            )}
            {transfersMore && transfersCursor && (
              <div className="flex justify-center">
                <button
                  type="button"
                  onClick={() => void loadTransfers(transfersCursor)}
                  className="min-h-11 rounded-lg border border-[#334155] bg-[#1E293B] px-4 py-2 text-xs font-semibold"
                >
                  Load more transfers
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {tab === 'reconciliation' && canReconcile && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#334155] bg-[#0E1223] p-4">
            <div>
              <h2 className="font-heading text-base font-bold">
                Balance vs Ledger vs Batch Reconciliation
              </h2>
              <p className="text-xs text-[#94A3B8]">
                Verifies `stock_balances` matches `SUM(inventory_ledger)` and `SUM(product_batches)`
              </p>
            </div>
            <button
              type="button"
              disabled={!isOnline || loading}
              onClick={() => void runReconciliationCheck()}
              className="inline-flex min-h-11 items-center gap-1.5 rounded-lg bg-[#EF4444] px-4 py-2 text-xs font-bold text-black hover:opacity-90 disabled:opacity-50"
            >
              <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
              Run Reconciliation Check
            </button>
          </div>

          {reconRows !== null && driftRows.length === 0 ? (
            <div className="flex items-center gap-3 rounded-xl border border-emerald-500/40 bg-emerald-950/30 p-5 text-sm font-semibold text-emerald-200">
              <CheckCircle2 className="h-5 w-5 shrink-0" />
              <span>0 drift detected across {reconRows.length} store product balance(s).</span>
            </div>
          ) : reconRows !== null ? (
            <div className="overflow-x-auto rounded-xl border border-[#334155] bg-[#0E1223]">
              <table className="w-full text-left text-xs tabular-nums">
                <thead>
                  <tr className="border-b border-[#334155] bg-[#0F172A] text-[#94A3B8]">
                    <th scope="col" className="px-4 py-3 font-semibold">Product</th>
                    <th scope="col" className="px-4 py-3 text-right font-semibold">Balance</th>
                    <th scope="col" className="px-4 py-3 text-right font-semibold">Ledger Sum</th>
                    <th scope="col" className="px-4 py-3 text-right font-semibold">Batch Sum</th>
                    <th scope="col" className="px-4 py-3 text-right font-semibold">Ledger Drift</th>
                    <th scope="col" className="px-4 py-3 text-right font-semibold">Batch Drift</th>
                    {isOwner && <th scope="col" className="px-4 py-3 text-right font-semibold">Repair</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1E293B]">
                  {reconRows.map((row) => {
                    const hasDrift =
                      Number(row.balanceVsLedgerDrift) !== 0 ||
                      Number(row.balanceVsBatchDrift) !== 0;
                    return (
                      <tr key={`${row.storeId}-${row.productId}`}>
                        <td className="px-4 py-3 font-semibold text-[#F8FAFC]">
                          {row.productName ?? row.productId}
                        </td>
                        <td className="px-4 py-3 text-right">{formatFixed4(row.balanceQty)}</td>
                        <td className="px-4 py-3 text-right">{formatFixed4(row.ledgerQty)}</td>
                        <td className="px-4 py-3 text-right">{formatFixed4(row.batchQty)}</td>
                        <td
                          className={`px-4 py-3 text-right font-bold ${
                            Number(row.balanceVsLedgerDrift) !== 0
                              ? 'text-[#EF4444]'
                              : 'text-emerald-300'
                          }`}
                        >
                          {formatFixed4(row.balanceVsLedgerDrift)}
                        </td>
                        <td
                          className={`px-4 py-3 text-right font-bold ${
                            Number(row.balanceVsBatchDrift) !== 0
                              ? 'text-[#EF4444]'
                              : 'text-emerald-300'
                          }`}
                        >
                          {formatFixed4(row.balanceVsBatchDrift)}
                        </td>
                        {isOwner && (
                          <td className="px-4 py-3 text-right">
                            {hasDrift && (
                              <button
                                type="button"
                                onClick={() => {
                                  setRepairRow(row);
                                  setRepairCount(row.balanceQty);
                                }}
                                className="inline-flex min-h-11 items-center gap-1 rounded-lg border border-amber-500/50 bg-amber-950/40 px-3 py-1.5 text-xs font-semibold text-amber-200"
                              >
                                <Wrench className="h-3.5 w-3.5" />
                                Repair
                              </button>
                            )}
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>
      )}

      {receivingTransfer && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="tr-recv-title"
        >
          <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-xl border border-[#334155] bg-[#0E1223] p-5 text-[#F8FAFC] space-y-4">
            <div className="flex items-center justify-between border-b border-[#334155] pb-3">
              <h2 id="tr-recv-title" className="font-heading text-lg font-bold">
                Receive Transfer · {receivingTransfer.transferNumber}
              </h2>
              <button
                type="button"
                onClick={() => setReceivingTransfer(null)}
                aria-label="Close receive transfer modal"
                className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-[#334155] bg-[#1E293B]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={(e) => void handleReceiveTransferSubmit(e)} className="space-y-3">
              {receivingTransfer.items.map((it) => {
                const maxRem = Math.max(
                  0,
                  Number(it.quantityDispatched ?? it.quantityRequested) -
                    Number(it.quantityReceived ?? 0),
                );
                return (
                  <div
                    key={it.id}
                    className="flex items-center justify-between gap-3 rounded-lg border border-[#334155] bg-[#020617] p-3 text-xs tabular-nums"
                  >
                    <div>
                      <p className="font-semibold text-[#F8FAFC]">
                        {it.productName ?? it.productId}
                      </p>
                      <p className="text-[#94A3B8]">
                        Dispatched {formatFixed4(it.quantityDispatched ?? it.quantityRequested)} · Remaining{' '}
                        {maxRem}
                      </p>
                    </div>
                    <input
                      type="text"
                      inputMode="decimal"
                      aria-label={`Receive qty for ${it.productName ?? it.productId}`}
                      value={receiveQtys[it.id] ?? '0'}
                      onChange={(e) =>
                        setReceiveQtys((prev) => ({ ...prev, [it.id]: e.target.value }))
                      }
                      className="w-24 rounded-lg border border-[#334155] bg-[#0E1223] px-2.5 py-2 text-right text-sm text-[#F8FAFC]"
                    />
                  </div>
                );
              })}
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setReceivingTransfer(null)}
                  className="min-h-11 rounded-lg border border-[#334155] bg-[#1E293B] px-4 py-2 text-xs font-semibold"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submittingTransferReceive}
                  className="min-h-11 rounded-lg bg-emerald-500 px-4 py-2 text-xs font-bold text-black disabled:opacity-50"
                >
                  {submittingTransferReceive ? 'Receiving…' : 'Confirm Receive'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {repairRow && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="repair-modal-title"
        >
          <div className="w-full max-w-md rounded-xl border border-[#334155] bg-[#0E1223] p-5 text-[#F8FAFC] shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#334155] pb-3">
              <h2 id="repair-modal-title" className="font-heading text-lg font-bold">
                Audited Reconciliation Repair
              </h2>
              <button
                type="button"
                onClick={() => setRepairRow(null)}
                aria-label="Close repair modal"
                className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-[#334155] bg-[#1E293B]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={(e) => void handleRepairSubmit(e)} className="mt-4 space-y-3">
              <div>
                <label htmlFor="repair-dir" className="block text-xs font-semibold text-[#94A3B8]">
                  Repair Strategy
                </label>
                <select
                  id="repair-dir"
                  value={repairDirection}
                  onChange={(e) =>
                    setRepairDirection(
                      e.target.value as 'ALIGN_BALANCE_TO_LEDGER' | 'LEDGER_CORRECTION_TO_COUNT',
                    )
                  }
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-xs text-[#F8FAFC]"
                >
                  <option value="ALIGN_BALANCE_TO_LEDGER">Align Balance to Ledger Sum</option>
                  <option value="LEDGER_CORRECTION_TO_COUNT">
                    Post Ledger Correction to Physical Count
                  </option>
                </select>
              </div>

              {repairDirection === 'LEDGER_CORRECTION_TO_COUNT' && (
                <div>
                  <label
                    htmlFor="repair-count"
                    className="block text-xs font-semibold text-[#94A3B8]"
                  >
                    Verified Physical Count
                  </label>
                  <input
                    id="repair-count"
                    type="text"
                    inputMode="decimal"
                    value={repairCount}
                    onChange={(e) => setRepairCount(e.target.value)}
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC] tabular-nums"
                  />
                </div>
              )}

              <div>
                <label htmlFor="repair-reason" className="block text-xs font-semibold text-[#94A3B8]">
                  Mandatory Audit Reason (min 3 chars)
                </label>
                <input
                  id="repair-reason"
                  type="text"
                  required
                  minLength={3}
                  value={repairReason}
                  onChange={(e) => setRepairReason(e.target.value)}
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setRepairRow(null)}
                  className="min-h-11 rounded-lg border border-[#334155] bg-[#1E293B] px-4 py-2 text-xs font-semibold"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submittingRepair || repairReason.trim().length < 3}
                  className="min-h-11 rounded-lg bg-[#EF4444] px-4 py-2 text-xs font-bold text-black disabled:opacity-50"
                >
                  {submittingRepair ? 'Repairing…' : 'Commit Repair'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
