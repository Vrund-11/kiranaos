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
  RefreshCw,
  ShieldAlert,
  Wrench,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, ApiClientError } from '../lib/api.js';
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
  const { isOnline } = useSync();
  const canAdjust = hasRole('OWNER', 'MANAGER', 'INVENTORY_CLERK');
  const canTransferCreate = hasRole('OWNER', 'MANAGER');
  const canReconcile = hasRole('OWNER', 'MANAGER', 'ACCOUNTANT');
  const isOwner = hasRole('OWNER');

  const [tab, setTab] = useState<InventoryTab>('batches');
  const [products, setProducts] = useState<ProductDto[]>([]);
  const [selectedProductId, setSelectedProductId] = useState('');
  const [balance, setBalance] = useState<StockBalanceDto | null>(null);
  const [batches, setBatches] = useState<ProductBatchDto[]>([]);
  const [lowStock, setLowStock] = useState<StockBalanceDto[]>([]);
  const [expiring, setExpiring] = useState<ProductBatchDto[]>([]);
  const [ledger, setLedger] = useState<InventoryLedgerEntryDto[]>([]);
  const [transfers, setTransfers] = useState<StockTransferDto[]>([]);
  const [reconRows, setReconRows] = useState<ReconciliationRowDto[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [banner, setBanner] = useState<{ tone: 'error' | 'success'; text: string } | null>(null);

  // Adjustment form state
  const [adjProductId, setAdjProductId] = useState('');
  const [adjReason, setAdjReason] = useState<StockAdjustmentReason>('CYCLE_COUNT');
  const [adjDelta, setAdjDelta] = useState('1');
  const [adjNotes, setAdjNotes] = useState('');
  const [submittingAdj, setSubmittingAdj] = useState(false);

  // Transfer form state
  const [toStoreId, setToStoreId] = useState('');
  const [trProductId, setTrProductId] = useState('');
  const [trQty, setTrQty] = useState('1');
  const [trNotes, setTrNotes] = useState('');
  const [submittingTransfer, setSubmittingTransfer] = useState(false);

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
      const res = await api.listProducts({ storeId: activeStoreId, active: 'true', limit: 200 });
      const rows = res.data ?? [];
      setProducts(rows);
      if (rows[0]) {
        setSelectedProductId((prev) => prev || rows[0]!.id);
        setAdjProductId((prev) => prev || rows[0]!.id);
        setTrProductId((prev) => prev || rows[0]!.id);
      }
      const otherStore = stores.find((s) => s.id !== activeStoreId);
      if (otherStore) {
        setToStoreId((prev) => prev || otherStore.id);
      }
    } catch {
      // Handled per-tab
    }
  }, [activeStoreId, isOnline, stores]);

  useEffect(() => {
    void loadBaseProducts();
  }, [loadBaseProducts]);

  const loadProductDetail = useCallback(async () => {
    if (!activeStoreId || !selectedProductId || !isOnline) return;
    setLoading(true);
    try {
      const detail = await api.getProductInventory(selectedProductId, activeStoreId);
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
  }, [activeStoreId, selectedProductId, isOnline]);

  const loadAlerts = useCallback(async () => {
    if (!activeStoreId || !isOnline) return;
    setLoading(true);
    try {
      const [lowRes, expRes] = await Promise.all([
        api.listLowStock(activeStoreId),
        api.listExpiring(activeStoreId, 30),
      ]);
      setLowStock(lowRes.data ?? []);
      setExpiring(expRes.data ?? []);
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Unable to load stock alerts.',
      });
    } finally {
      setLoading(false);
    }
  }, [activeStoreId, isOnline]);

  const loadLedger = useCallback(async () => {
    if (!activeStoreId || !isOnline) return;
    setLoading(true);
    try {
      const res = await api.listInventoryLedger({ storeId: activeStoreId });
      setLedger(res.data ?? []);
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Unable to load inventory ledger.',
      });
    } finally {
      setLoading(false);
    }
  }, [activeStoreId, isOnline]);

  const loadTransfers = useCallback(async () => {
    if (!activeStoreId || !isOnline) return;
    setLoading(true);
    try {
      const res = await api.listTransfers(activeStoreId);
      setTransfers(res.data ?? []);
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Unable to load stock transfers.',
      });
    } finally {
      setLoading(false);
    }
  }, [activeStoreId, isOnline]);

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
    try {
      await api.createStockAdjustment({
        storeId: activeStoreId,
        reasonCode: adjReason,
        notes: adjNotes.trim() || undefined,
        items: [{ productId: adjProductId, quantityDelta: adjDelta.trim() }],
      });
      setAdjNotes('');
      setBanner({ tone: 'success', text: 'Stock adjustment recorded to ledger.' });
      await loadLedger();
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Failed to record stock adjustment.',
      });
    } finally {
      setSubmittingAdj(false);
    }
  };

  const handleCreateTransfer = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeStoreId || !toStoreId || !trProductId) return;
    setSubmittingTransfer(true);
    setBanner(null);
    try {
      const created = await api.createTransfer({
        fromStoreId: activeStoreId,
        toStoreId,
        notes: trNotes.trim() || undefined,
        items: [{ productId: trProductId, quantityRequested: trQty.trim() }],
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

  const handleReceiveTransfer = async (tr: StockTransferDto) => {
    setBanner(null);
    try {
      await api.receiveTransfer(
        tr.id,
        tr.items.map((it) => ({
          transferItemId: it.id,
          quantityReceived: it.quantityDispatched ?? it.quantityRequested,
        })),
      );
      setBanner({ tone: 'success', text: `Transfer ${tr.transferNumber} received.` });
      await loadTransfers();
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Receive transfer failed.',
      });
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
                    {p.name} ({p.sku})
                  </option>
                ))}
              </select>
            </div>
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
              className="rounded-xl border border-[#334155] bg-[#0E1223] p-4 grid gap-3 sm:grid-cols-12"
            >
              <div className="sm:col-span-4">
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
              <div className="sm:col-span-2">
                <label htmlFor="adj-delta" className="block text-xs font-semibold text-[#94A3B8]">
                  Qty Delta (+/-)
                </label>
                <input
                  id="adj-delta"
                  type="text"
                  value={adjDelta}
                  onChange={(e) => setAdjDelta(e.target.value)}
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-xs text-[#F8FAFC] tabular-nums"
                />
              </div>
              <div className="sm:col-span-3 flex items-end gap-2">
                <input
                  type="text"
                  aria-label="Adjustment notes"
                  placeholder="Optional note"
                  value={adjNotes}
                  onChange={(e) => setAdjNotes(e.target.value)}
                  className="min-h-11 flex-1 rounded-lg border border-[#334155] bg-[#020617] px-2.5 py-2 text-xs text-[#F8FAFC]"
                />
                <button
                  type="submit"
                  disabled={!isOnline || submittingAdj}
                  className="min-h-11 rounded-lg bg-[#EF4444] px-3.5 py-2 text-xs font-bold text-black hover:opacity-90 disabled:opacity-50"
                >
                  {submittingAdj ? 'Saving…' : 'Adjust'}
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
        </div>
      )}

      {tab === 'transfers' && (
        <div className="space-y-4">
          {canTransferCreate && stores.length > 1 && (
            <form
              onSubmit={(e) => void handleCreateTransfer(e)}
              className="rounded-xl border border-[#334155] bg-[#0E1223] p-4 grid gap-3 sm:grid-cols-12"
            >
              <div className="sm:col-span-3">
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
              <div className="sm:col-span-4">
                <label htmlFor="tr-prod" className="block text-xs font-semibold text-[#94A3B8]">
                  Product
                </label>
                <select
                  id="tr-prod"
                  value={trProductId}
                  onChange={(e) => setTrProductId(e.target.value)}
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-xs text-[#F8FAFC]"
                >
                  {products.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.baseUnit})
                    </option>
                  ))}
                </select>
              </div>
              <div className="sm:col-span-2">
                <label htmlFor="tr-qty" className="block text-xs font-semibold text-[#94A3B8]">
                  Qty
                </label>
                <input
                  id="tr-qty"
                  type="text"
                  inputMode="decimal"
                  value={trQty}
                  onChange={(e) => setTrQty(e.target.value)}
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-xs text-[#F8FAFC] tabular-nums"
                />
              </div>
              <div className="sm:col-span-3 flex items-end gap-2">
                <input
                  type="text"
                  aria-label="Transfer notes"
                  placeholder="Optional note"
                  value={trNotes}
                  onChange={(e) => setTrNotes(e.target.value)}
                  className="min-h-11 flex-1 rounded-lg border border-[#334155] bg-[#020617] px-2.5 py-2 text-xs text-[#F8FAFC]"
                />
                <button
                  type="submit"
                  disabled={!isOnline || submittingTransfer}
                  className="min-h-11 rounded-lg bg-[#EF4444] px-3.5 py-2 text-xs font-bold text-black hover:opacity-90 disabled:opacity-50"
                >
                  Create Draft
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
                  className="rounded-xl border border-[#334155] bg-[#0E1223] p-4 flex flex-wrap items-center justify-between gap-3"
                >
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

                  <div className="flex gap-2">
                    {tr.status === 'DRAFT' && tr.fromStoreId === activeStoreId && canAdjust && (
                      <button
                        type="button"
                        onClick={() => void handleDispatchTransfer(tr.id)}
                        className="min-h-11 rounded-lg bg-[#EF4444] px-3.5 py-2 text-xs font-bold text-black"
                      >
                        Dispatch
                      </button>
                    )}
                    {(tr.status === 'DISPATCHED' || tr.status === 'PARTIALLY_RECEIVED') &&
                      tr.toStoreId === activeStoreId &&
                      canAdjust && (
                        <button
                          type="button"
                          onClick={() => void handleReceiveTransfer(tr)}
                          className="min-h-11 rounded-lg bg-emerald-500 px-3.5 py-2 text-xs font-bold text-black"
                        >
                          Receive Full
                        </button>
                      )}
                  </div>
                </div>
              ))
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
