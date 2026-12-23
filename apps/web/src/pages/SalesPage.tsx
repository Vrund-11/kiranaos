import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  Printer,
  Receipt,
  RefreshCw,
  RotateCcw,
  Search,
  Undo2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ReceiptModal } from '../components/ReceiptModal.js';
import { api, ApiClientError } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { formatDateTimeShort, formatINR, formatQty } from '../lib/format.js';
import { listLocalReceipts } from '../lib/offline-db.js';
import { useSync } from '../lib/sync-engine.js';
import type { LocalReceiptRecord, SaleDto } from '../lib/types.js';

export default function SalesPage() {
  const { activeStoreId, activeStore, organisation, hasRole } = useAuth();
  const { isOnline } = useSync();
  const canVoid = hasRole('OWNER', 'MANAGER');
  const canReturn = hasRole('OWNER', 'MANAGER', 'CASHIER');

  const [sales, setSales] = useState<SaleDto[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [search, setSearch] = useState('');
  const [paymentStatus, setPaymentStatus] = useState('');
  const [paymentMethod, setPaymentMethod] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [banner, setBanner] = useState<{ tone: 'error' | 'success'; text: string } | null>(null);

  const [activeReceipt, setActiveReceipt] = useState<LocalReceiptRecord | null>(null);
  const [vaultOpen, setVaultOpen] = useState(false);
  const [localReceipts, setLocalReceipts] = useState<LocalReceiptRecord[]>([]);

  const [voidTarget, setVoidTarget] = useState<SaleDto | null>(null);
  const [voidReason, setVoidReason] = useState('');
  const [voiding, setVoiding] = useState(false);

  const [returnTarget, setReturnTarget] = useState<SaleDto | null>(null);
  const [returnQtys, setReturnQtys] = useState<Record<string, string>>({});
  const [returnMethod, setReturnMethod] = useState<'CASH' | 'DIGITAL_MOCK' | 'CREDIT_REVERSAL'>(
    'CASH',
  );
  const [returnReason, setReturnReason] = useState('');
  const [returning, setReturning] = useState(false);

  const loadSales = useCallback(
    async (cursorArg?: string) => {
      if (!activeStoreId || !isOnline) {
        setLoading(false);
        return;
      }
      if (cursorArg) setLoadingMore(true);
      else setLoading(true);
      setBanner(null);

      try {
        const res = await api.listSales({
          storeId: activeStoreId,
          search: search.trim() || undefined,
          paymentStatus: paymentStatus || undefined,
          paymentMethod: paymentMethod || undefined,
          from: fromDate ? `${fromDate}T00:00:00.000Z` : undefined,
          to: toDate ? `${toDate}T23:59:59.999Z` : undefined,
          cursor: cursorArg,
          limit: 30,
        });
        const rows = res.data ?? [];
        setSales((prev) => (cursorArg ? [...prev, ...rows] : rows));
        setNextCursor(res.page?.nextCursor ?? null);
        setHasMore(Boolean(res.page?.hasMore));
      } catch (err) {
        setBanner({
          tone: 'error',
          text: err instanceof ApiClientError ? err.message : 'Unable to load sales history.',
        });
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [activeStoreId, isOnline, search, paymentStatus, paymentMethod, fromDate, toDate],
  );

  useEffect(() => {
    void loadSales();
  }, [loadSales]);

  const openVault = async () => {
    const rows = await listLocalReceipts(activeStoreId ?? undefined).catch(() => []);
    setLocalReceipts(rows);
    setVaultOpen(true);
  };

  const openReceiptForSale = async (sale: SaleDto) => {
    let full = sale;
    if (isOnline) {
      try {
        full = await api.getSale(sale.saleId);
      } catch {
        // Fallback to list row
      }
    }
    setActiveReceipt({
      localRef: full.saleId,
      commandId: null,
      storeId: full.storeId ?? activeStoreId ?? '',
      storeName: activeStore?.name ?? 'Store',
      receiptNumber: full.receiptNumber,
      syncState: full.status === 'VOIDED' ? 'VOIDED' : 'SYNCED',
      currency: full.currency ?? organisation?.currency ?? 'INR',
      taxMode: full.taxMode ?? organisation?.taxMode ?? 'INCLUSIVE',
      paymentMethod: full.paymentMethod ?? 'CASH',
      subtotalMinor: full.subtotalMinor,
      taxMinor: full.taxMinor,
      totalAmountMinor: full.totalAmountMinor,
      amountPaidMinor: full.amountPaidMinor,
      amountCreditMinor: full.amountCreditMinor,
      customerName: null,
      items: (full.items ?? []).map((it) => ({
        productId: it.productId,
        name: it.productName ?? it.productId,
        inputUnit: it.inputUnit ?? it.baseUnit ?? 'pcs',
        inputQuantity: it.inputQuantity ?? it.quantity,
        unitPriceMinor: it.unitPriceMinor,
        taxMinor: it.taxMinor,
        lineTotalMinor: it.lineTotalMinor,
      })),
      createdAt: full.createdAt,
    });
  };

  const openReturnModal = async (sale: SaleDto) => {
    try {
      const full = await api.getSale(sale.saleId);
      setReturnTarget(full);
      const initial: Record<string, string> = {};
      for (const it of full.items) {
        if (it.id) {
          initial[it.id] = '0';
        }
      }
      setReturnQtys(initial);
      setReturnMethod(full.customerId && full.amountCreditMinor > 0 ? 'CREDIT_REVERSAL' : 'CASH');
      setReturnReason('');
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Unable to load sale details.',
      });
    }
  };

  const handleVoidSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!voidTarget || voidReason.trim().length < 3) return;
    setVoiding(true);
    setBanner(null);
    try {
      await api.voidSale(voidTarget.saleId, voidReason.trim());
      setVoidTarget(null);
      setVoidReason('');
      setBanner({
        tone: 'success',
        text: `Voided ${voidTarget.receiptNumber} and restored stock.`,
      });
      await loadSales();
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Unable to void sale.',
      });
    } finally {
      setVoiding(false);
    }
  };

  const handleReturnSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!returnTarget || returnReason.trim().length < 3) return;
    const items = Object.entries(returnQtys)
      .filter(([, qty]) => Number(qty) > 0)
      .map(([saleItemId, quantity]) => ({ saleItemId, quantity: quantity.trim() }));
    if (items.length === 0) {
      setBanner({ tone: 'error', text: 'Enter return quantity > 0 for at least one line item.' });
      return;
    }

    setReturning(true);
    setBanner(null);
    try {
      const ret = await api.createSaleReturn(returnTarget.saleId, {
        reason: returnReason.trim(),
        refundMethod: returnMethod,
        items,
      });
      setReturnTarget(null);
      setBanner({
        tone: 'success',
        text: `Processed return ${ret.returnNumber} — refund ${formatINR(ret.refundAmountMinor)}.`,
      });
      await loadSales();
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Unable to process return.',
      });
    } finally {
      setReturning(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-heading text-2xl font-bold">Sales History &amp; Returns</h1>
          <p className="text-xs text-[#94A3B8]">
            Search receipts, reprint 80mm bills, process customer partial returns, or void sales
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void openVault()}
            className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-[#334155] bg-[#1E293B] px-3 py-2 text-xs font-semibold hover:bg-[#334155]"
          >
            <Archive className="h-4 w-4" />
            Saved Offline Receipts
          </button>
          <button
            type="button"
            onClick={() => void loadSales()}
            className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-[#334155] bg-[#0E1223] px-3 py-2 text-xs font-semibold hover:bg-[#1E293B]"
          >
            <RefreshCw className="h-4 w-4" />
            Refresh
          </button>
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

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
        <div className="relative">
          <label htmlFor="sales-search" className="sr-only">
            Search receipt number
          </label>
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#94A3B8]" />
          <input
            id="sales-search"
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Receipt #…"
            className="min-h-11 w-full rounded-lg border border-[#334155] bg-[#0E1223] pl-9 pr-3 py-2 text-xs text-[#F8FAFC]"
          />
        </div>
        <select
          aria-label="Filter by payment status"
          value={paymentStatus}
          onChange={(e) => setPaymentStatus(e.target.value)}
          className="min-h-11 rounded-lg border border-[#334155] bg-[#0E1223] px-3 py-2 text-xs text-[#F8FAFC]"
        >
          <option value="">All Payment Statuses</option>
          <option value="PAID">PAID</option>
          <option value="PARTIAL">PARTIAL</option>
          <option value="UNPAID">UNPAID</option>
          <option value="REFUNDED">REFUNDED</option>
        </select>
        <select
          aria-label="Filter by payment method"
          value={paymentMethod}
          onChange={(e) => setPaymentMethod(e.target.value)}
          className="min-h-11 rounded-lg border border-[#334155] bg-[#0E1223] px-3 py-2 text-xs text-[#F8FAFC]"
        >
          <option value="">All Payment Methods</option>
          <option value="CASH">CASH</option>
          <option value="CREDIT">CREDIT</option>
          <option value="DIGITAL_MOCK">UPI / Digital</option>
          <option value="SPLIT">SPLIT</option>
        </select>
        <input
          aria-label="From date"
          type="date"
          value={fromDate}
          onChange={(e) => setFromDate(e.target.value)}
          className="min-h-11 rounded-lg border border-[#334155] bg-[#0E1223] px-3 py-2 text-xs text-[#F8FAFC]"
        />
        <input
          aria-label="To date"
          type="date"
          value={toDate}
          onChange={(e) => setToDate(e.target.value)}
          className="min-h-11 rounded-lg border border-[#334155] bg-[#0E1223] px-3 py-2 text-xs text-[#F8FAFC]"
        />
      </div>

      {loading ? (
        <div className="space-y-2">
          {Array.from({ length: 5 }).map((_, i) => (
            <div
              key={i}
              className="h-14 animate-pulse rounded-lg border border-[#334155] bg-[#0E1223]"
            />
          ))}
        </div>
      ) : sales.length === 0 ? (
        <div className="rounded-xl border border-[#334155] bg-[#0E1223] p-10 text-center">
          <Receipt className="mx-auto h-8 w-8 text-[#94A3B8]" />
          <p className="mt-3 font-heading text-base font-semibold">No sales in selected range</p>
        </div>
      ) : (
        <div className="space-y-3">
          <div className="overflow-x-auto rounded-xl border border-[#334155] bg-[#0E1223]">
            <table className="w-full text-left text-xs tabular-nums">
              <thead>
                <tr className="border-b border-[#334155] bg-[#0F172A] text-[#94A3B8]">
                  <th scope="col" className="px-4 py-3 font-semibold">Receipt #</th>
                  <th scope="col" className="px-4 py-3 font-semibold">Time</th>
                  <th scope="col" className="px-4 py-3 font-semibold">Status</th>
                  <th scope="col" className="px-4 py-3 font-semibold">Payment</th>
                  <th scope="col" className="px-4 py-3 text-right font-semibold">Total</th>
                  <th scope="col" className="px-4 py-3 text-right font-semibold">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1E293B]">
                {sales.map((s) => (
                  <tr key={s.saleId} className="hover:bg-[#0F172A]/60">
                    <td className="px-4 py-3 font-mono font-bold text-[#F8FAFC]">
                      {s.receiptNumber}
                    </td>
                    <td className="px-4 py-3 text-[#94A3B8]">
                      {formatDateTimeShort(s.createdAt)}
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={`rounded px-2 py-0.5 text-[10px] font-bold ${
                          s.status === 'VOIDED'
                            ? 'bg-red-950/70 text-red-300'
                            : 'bg-emerald-950/60 text-emerald-300'
                        }`}
                      >
                        {s.status ?? 'COMPLETED'}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-[#94A3B8]">
                      {s.paymentMethod} · {s.paymentStatus}
                    </td>
                    <td className="px-4 py-3 text-right font-bold">
                      {formatINR(s.totalAmountMinor)}
                    </td>
                    <td className="px-4 py-3 text-right">
                      <div className="inline-flex flex-wrap justify-end gap-1.5">
                        <button
                          type="button"
                          onClick={() => void openReceiptForSale(s)}
                          className="inline-flex min-h-11 items-center gap-1 rounded-lg border border-[#334155] bg-[#1E293B] px-2.5 py-1.5 text-xs font-semibold hover:bg-[#334155]"
                        >
                          <Printer className="h-3.5 w-3.5" />
                          Receipt
                        </button>
                        {canReturn && (s.status ?? 'COMPLETED') === 'COMPLETED' && (
                          <button
                            type="button"
                            disabled={!isOnline}
                            onClick={() => void openReturnModal(s)}
                            className="inline-flex min-h-11 items-center gap-1 rounded-lg border border-amber-500/40 bg-amber-950/40 px-2.5 py-1.5 text-xs font-semibold text-amber-200 hover:bg-amber-950/70 disabled:opacity-50"
                          >
                            <Undo2 className="h-3.5 w-3.5" />
                            Return
                          </button>
                        )}
                        {canVoid && (s.status ?? 'COMPLETED') === 'COMPLETED' && (
                          <button
                            type="button"
                            disabled={!isOnline}
                            onClick={() => {
                              setVoidTarget(s);
                              setVoidReason('');
                            }}
                            className="inline-flex min-h-11 items-center gap-1 rounded-lg border border-red-500/40 bg-red-950/40 px-2.5 py-1.5 text-xs font-semibold text-red-200 hover:bg-red-950/70 disabled:opacity-50"
                          >
                            <RotateCcw className="h-3.5 w-3.5" />
                            Void
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {hasMore && nextCursor && (
            <div className="flex justify-center">
              <button
                type="button"
                disabled={loadingMore}
                onClick={() => void loadSales(nextCursor)}
                className="min-h-11 rounded-lg border border-[#334155] bg-[#1E293B] px-4 py-2 text-xs font-semibold hover:bg-[#334155] disabled:opacity-50"
              >
                {loadingMore ? 'Loading…' : 'Load More Sales'}
              </button>
            </div>
          )}
        </div>
      )}

      <ReceiptModal receipt={activeReceipt} onClose={() => setActiveReceipt(null)} />

      {vaultOpen && (
        <div
          className="fixed inset-0 z-50 flex justify-end bg-black/70 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="vault-title"
        >
          <div className="flex h-full w-full max-w-lg flex-col border-l border-[#334155] bg-[#020617] text-[#F8FAFC]">
            <div className="flex items-center justify-between border-b border-[#334155] bg-[#0E1223] px-5 py-4">
              <h2 id="vault-title" className="font-heading text-lg font-bold">
                Saved Offline Receipts ({localReceipts.length})
              </h2>
              <button
                type="button"
                onClick={() => setVaultOpen(false)}
                aria-label="Close vault"
                className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-[#334155] bg-[#1E293B]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-4 space-y-2.5">
              {localReceipts.length === 0 ? (
                <p className="py-10 text-center text-xs text-[#94A3B8]">
                  No locally stored receipts on this device yet.
                </p>
              ) : (
                localReceipts.map((r) => (
                  <div
                    key={r.localRef}
                    className="flex items-center justify-between gap-3 rounded-xl border border-[#334155] bg-[#0E1223] p-3.5 text-xs"
                  >
                    <div>
                      <p className="font-mono font-bold text-[#F8FAFC]">
                        {r.receiptNumber ?? r.commandId ?? r.localRef}
                      </p>
                      <p className="text-[#94A3B8]">
                        {r.syncState} · {formatDateTimeShort(r.createdAt)}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="font-bold tabular-nums">{formatINR(r.totalAmountMinor)}</span>
                      <button
                        type="button"
                        onClick={() => setActiveReceipt(r)}
                        className="min-h-11 rounded-lg border border-[#334155] bg-[#1E293B] px-3 py-1.5 font-semibold"
                      >
                        Print
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {voidTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="void-title"
        >
          <div className="w-full max-w-md rounded-xl border border-[#334155] bg-[#0E1223] p-5 space-y-4">
            <h2 id="void-title" className="font-heading text-base font-bold">
              Void Sale · {voidTarget.receiptNumber}
            </h2>
            <form onSubmit={(e) => void handleVoidSubmit(e)} className="space-y-3">
              <div>
                <label htmlFor="sales-void-reason" className="block text-xs font-semibold text-[#94A3B8]">
                  Void Reason (min 3 chars)
                </label>
                <input
                  id="sales-void-reason"
                  type="text"
                  required
                  minLength={3}
                  value={voidReason}
                  onChange={(e) => setVoidReason(e.target.value)}
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setVoidTarget(null)}
                  className="min-h-11 rounded-lg border border-[#334155] bg-[#1E293B] px-4 py-2 text-xs font-semibold"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={voiding || voidReason.trim().length < 3}
                  className="min-h-11 rounded-lg bg-[#EF4444] px-4 py-2 text-xs font-bold text-black disabled:opacity-50"
                >
                  {voiding ? 'Voiding…' : 'Confirm Void'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {returnTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="return-title"
        >
          <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-xl border border-[#334155] bg-[#0E1223] p-5 space-y-4">
            <div className="flex items-center justify-between border-b border-[#334155] pb-3">
              <h2 id="return-title" className="font-heading text-base font-bold">
                Customer Return · {returnTarget.receiptNumber}
              </h2>
              <button
                type="button"
                onClick={() => setReturnTarget(null)}
                aria-label="Close return modal"
                className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-[#334155] bg-[#1E293B]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={(e) => void handleReturnSubmit(e)} className="space-y-3">
              <div className="space-y-2">
                {returnTarget.items.map((it) => {
                  const maxRet = Math.max(
                    0,
                    Number(it.quantity) - Number(it.returnedQuantity ?? 0),
                  );
                  return (
                    <div
                      key={it.id ?? it.productId}
                      className="flex items-center justify-between gap-3 rounded-lg border border-[#334155] bg-[#020617] p-3 text-xs tabular-nums"
                    >
                      <div>
                        <p className="font-semibold text-[#F8FAFC]">{it.productName ?? it.productId}</p>
                        <p className="text-[#94A3B8]">
                          Sold {formatQty(it.quantity, it.baseUnit)} · Returnable max {maxRet}
                        </p>
                      </div>
                      {it.id && (
                        <input
                          type="text"
                          inputMode="decimal"
                          aria-label={`Return qty for ${it.productName ?? it.productId}`}
                          value={returnQtys[it.id] ?? '0'}
                          onChange={(e) =>
                            setReturnQtys((prev) => ({ ...prev, [it.id!]: e.target.value }))
                          }
                          className="w-24 rounded-lg border border-[#334155] bg-[#0E1223] px-2.5 py-2 text-right text-sm text-[#F8FAFC]"
                        />
                      )}
                    </div>
                  );
                })}
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label htmlFor="ret-method" className="block text-xs font-semibold text-[#94A3B8]">
                    Refund Method
                  </label>
                  <select
                    id="ret-method"
                    value={returnMethod}
                    onChange={(e) =>
                      setReturnMethod(
                        e.target.value as 'CASH' | 'DIGITAL_MOCK' | 'CREDIT_REVERSAL',
                      )
                    }
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-xs text-[#F8FAFC]"
                  >
                    <option value="CASH">CASH</option>
                    <option value="DIGITAL_MOCK">UPI / Digital</option>
                    {returnTarget.customerId && (
                      <option value="CREDIT_REVERSAL">Credit Reversal</option>
                    )}
                  </select>
                </div>
                <div>
                  <label htmlFor="ret-reason" className="block text-xs font-semibold text-[#94A3B8]">
                    Return Reason (min 3 chars)
                  </label>
                  <input
                    id="ret-reason"
                    type="text"
                    required
                    minLength={3}
                    value={returnReason}
                    onChange={(e) => setReturnReason(e.target.value)}
                    placeholder="Damaged pack / wrong item"
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-xs text-[#F8FAFC]"
                  />
                </div>
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setReturnTarget(null)}
                  className="min-h-11 rounded-lg border border-[#334155] bg-[#1E293B] px-4 py-2 text-xs font-semibold"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={returning || returnReason.trim().length < 3}
                  className="min-h-11 rounded-lg bg-[#EF4444] px-4 py-2 text-xs font-bold text-black disabled:opacity-50"
                >
                  {returning ? 'Processing…' : 'Process Return'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
