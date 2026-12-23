import type { PurchaseOrderStatus } from '@kiranaos/contracts';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardCheck,
  Download,
  PackageCheck,
  Plus,
  RefreshCw,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, ApiClientError } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { formatDateShort, formatINR, formatQty, parseRupeesToMinor } from '../lib/format.js';
import { useSync } from '../lib/sync-engine.js';
import type { ProductDto, PurchaseOrderDto, SupplierDto } from '../lib/types.js';

interface DraftPoLine {
  productId: string;
  inputUnit: string;
  inputQuantity: string;
  unitCostRupees: string;
  taxRateBps: number;
}

interface ReceiveLineState {
  productId: string;
  productName: string;
  inputUnit: string;
  inputQuantity: string;
  unitCostRupees: string;
  batchNumber: string;
  expiresAt: string;
}

export default function PurchasesPage() {
  const { activeStoreId, hasRole } = useAuth();
  const { isOnline } = useSync();
  const canCreatePo = hasRole('OWNER', 'MANAGER');
  const canReceive = hasRole('OWNER', 'MANAGER', 'INVENTORY_CLERK');

  const [purchases, setPurchases] = useState<PurchaseOrderDto[]>([]);
  const [suppliers, setSuppliers] = useState<SupplierDto[]>([]);
  const [products, setProducts] = useState<ProductDto[]>([]);
  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const [loading, setLoading] = useState(true);
  const [banner, setBanner] = useState<{ tone: 'error' | 'success'; text: string } | null>(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [supplierId, setSupplierId] = useState('');
  const [poStatus, setPoStatus] = useState<'ORDERED' | 'DRAFT'>('ORDERED');
  const [poNotes, setPoNotes] = useState('');
  const [poLines, setPoLines] = useState<DraftPoLine[]>([]);
  const [submittingPo, setSubmittingPo] = useState(false);

  const [receivingPo, setReceivingPo] = useState<PurchaseOrderDto | null>(null);
  const [invoiceNumber, setInvoiceNumber] = useState('');
  const [invoiceFile, setInvoiceFile] = useState<File | null>(null);
  const [receiveLines, setReceiveLines] = useState<ReceiveLineState[]>([]);
  const [submittingReceive, setSubmittingReceive] = useState(false);

  const loadData = useCallback(async () => {
    if (!activeStoreId) return;
    setLoading(true);
    try {
      const [poRes, supRes, prodRes] = await Promise.all([
        api.listPurchases({
          storeId: activeStoreId,
          status: statusFilter === 'ALL' ? undefined : statusFilter,
        }),
        api.listSuppliers(),
        api.listProducts({ storeId: activeStoreId, active: 'true', limit: 200 }),
      ]);
      setPurchases(poRes.data ?? []);
      const supList = supRes.data ?? [];
      setSuppliers(supList);
      const prodList = prodRes.data ?? [];
      setProducts(prodList);
      if (!supplierId && supList[0]) {
        setSupplierId(supList[0].id);
      }
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Unable to load purchase orders.',
      });
    } finally {
      setLoading(false);
    }
  }, [activeStoreId, statusFilter, supplierId]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const openCreateModal = () => {
    const firstProd = products[0];
    setPoLines(
      firstProd
        ? [
            {
              productId: firstProd.id,
              inputUnit: firstProd.baseUnit,
              inputQuantity: '10',
              unitCostRupees: (firstProd.costPriceMinor / 100).toFixed(2),
              taxRateBps: firstProd.taxRateBps,
            },
          ]
        : [],
    );
    setPoNotes('');
    setCreateOpen(true);
  };

  const addPoLine = () => {
    const firstProd = products[0];
    if (!firstProd) return;
    setPoLines((prev) => [
      ...prev,
      {
        productId: firstProd.id,
        inputUnit: firstProd.baseUnit,
        inputQuantity: '1',
        unitCostRupees: (firstProd.costPriceMinor / 100).toFixed(2),
        taxRateBps: firstProd.taxRateBps,
      },
    ]);
  };

  const handleCreatePo = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeStoreId || !supplierId || poLines.length === 0) return;

    setSubmittingPo(true);
    setBanner(null);
    try {
      const items = poLines.map((line) => ({
        productId: line.productId,
        inputUnit: line.inputUnit,
        inputQuantity: line.inputQuantity.trim(),
        unitCostMinor: parseRupeesToMinor(line.unitCostRupees),
        taxRateBps: line.taxRateBps,
      }));
      const created = await api.createPurchaseOrder({
        storeId: activeStoreId,
        supplierId,
        status: poStatus,
        notes: poNotes.trim() || undefined,
        items,
      });
      setCreateOpen(false);
      setBanner({ tone: 'success', text: `Purchase order ${created.poNumber} created.` });
      await loadData();
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Failed to create purchase order.',
      });
    } finally {
      setSubmittingPo(false);
    }
  };

  const openReceiveModal = (po: PurchaseOrderDto) => {
    setReceivingPo(po);
    setInvoiceNumber('');
    setInvoiceFile(null);
    const todayTag = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    setReceiveLines(
      po.items.map((item, idx) => {
        const remaining = Math.max(
          0,
          Number(item.inputQuantity) - Number(item.receivedQuantity ?? 0),
        );
        return {
          productId: item.productId,
          productName: item.productName ?? item.productId,
          inputUnit: item.inputUnit,
          inputQuantity: String(remaining > 0 ? remaining : item.inputQuantity),
          unitCostRupees: (item.unitCostMinor / 100).toFixed(2),
          batchNumber: `B-${todayTag}-${idx + 1}`,
          expiresAt: '',
        };
      }),
    );
  };

  const handleReceive = async (e: FormEvent) => {
    e.preventDefault();
    if (!receivingPo || !activeStoreId) return;

    setSubmittingReceive(true);
    setBanner(null);
    try {
      let invoiceFileId: string | undefined;
      if (invoiceFile) {
        const uploaded = await api.uploadInvoiceFile(activeStoreId, invoiceFile);
        invoiceFileId = uploaded.id;
      }
      const items = receiveLines.map((line) => ({
        productId: line.productId,
        inputUnit: line.inputUnit,
        inputQuantity: line.inputQuantity.trim(),
        unitCostMinor: parseRupeesToMinor(line.unitCostRupees),
        batchNumber: line.batchNumber.trim(),
        expiresAt: line.expiresAt.trim() || null,
      }));
      const res = await api.receivePurchase(receivingPo.id, {
        storeId: activeStoreId,
        invoiceNumber: invoiceNumber.trim() || undefined,
        invoiceFileId,
        items,
      });
      setReceivingPo(null);
      setInvoiceFile(null);
      setBanner({
        tone: 'success',
        text: `Received stock (${res.purchaseStatus}) — total ${formatINR(res.totalAmountMinor)}.`,
      });
      await loadData();
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Failed to receive stock.',
      });
    } finally {
      setSubmittingReceive(false);
    }
  };

  const handleDownloadInvoice = async (fileId: string) => {
    try {
      const res = await api.getFileDownloadUrl(fileId);
      window.open(res.downloadUrl, '_blank', 'noopener,noreferrer');
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Unable to fetch invoice download URL.',
      });
    }
  };

  const statusTone = (status: PurchaseOrderStatus) => {
    switch (status) {
      case 'RECEIVED':
        return 'bg-emerald-950/60 text-emerald-300';
      case 'PARTIALLY_RECEIVED':
        return 'bg-amber-950/60 text-amber-300';
      case 'CANCELLED':
        return 'bg-red-950/60 text-red-300';
      default:
        return 'bg-[#1E293B] text-[#F8FAFC]';
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-heading text-2xl font-bold">Purchase Orders &amp; Receiving</h1>
          <p className="text-xs text-[#94A3B8]">
            Create supplier POs and receive stock into FEFO batches and append-only ledger
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void loadData()}
            className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-[#334155] bg-[#0E1223] px-3 py-2 text-xs font-semibold text-[#F8FAFC] hover:bg-[#1E293B]"
          >
            <RefreshCw className="h-4 w-4" />
            Refresh
          </button>
          {canCreatePo && (
            <button
              type="button"
              disabled={!isOnline || products.length === 0 || suppliers.length === 0}
              onClick={openCreateModal}
              className="inline-flex min-h-11 items-center gap-1.5 rounded-lg bg-[#EF4444] px-4 py-2 text-xs font-bold text-black hover:opacity-90 disabled:opacity-50"
            >
              <Plus className="h-4 w-4" />
              New Purchase Order
            </button>
          )}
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

      <div className="flex flex-wrap gap-2">
        {['ALL', 'DRAFT', 'ORDERED', 'PARTIALLY_RECEIVED', 'RECEIVED', 'CANCELLED'].map((st) => (
          <button
            key={st}
            type="button"
            onClick={() => setStatusFilter(st)}
            className={`min-h-11 rounded-lg px-3 py-2 text-xs font-semibold ${
              statusFilter === st
                ? 'bg-[#EF4444] text-black'
                : 'border border-[#334155] bg-[#0E1223] text-[#94A3B8] hover:text-[#F8FAFC]'
            }`}
          >
            {st}
          </button>
        ))}
      </div>

      {loading ? (
        <div className="space-y-2">
          {Array.from({ length: 4 }).map((_, i) => (
            <div
              key={i}
              className="h-20 animate-pulse rounded-xl border border-[#334155] bg-[#0E1223]"
            />
          ))}
        </div>
      ) : purchases.length === 0 ? (
        <div className="rounded-xl border border-[#334155] bg-[#0E1223] p-10 text-center">
          <ClipboardCheck className="mx-auto h-8 w-8 text-[#94A3B8]" />
          <p className="mt-3 font-heading text-base font-semibold">No purchase orders yet</p>
          <p className="mt-1 text-xs text-[#94A3B8]">
            Create a purchase order to replenish store stock and register expiry batches.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {purchases.map((po) => {
            const receivable =
              canReceive && (po.status === 'ORDERED' || po.status === 'PARTIALLY_RECEIVED');
            return (
              <div
                key={po.id}
                className="rounded-xl border border-[#334155] bg-[#0E1223] p-4 space-y-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-2.5">
                      <span className="font-mono text-sm font-bold text-[#F8FAFC]">
                        {po.poNumber}
                      </span>
                      <span
                        className={`rounded px-2 py-0.5 text-[11px] font-bold ${statusTone(po.status)}`}
                      >
                        {po.status}
                      </span>
                    </div>
                    <p className="mt-1 text-xs text-[#94A3B8]">
                      Supplier: {po.supplierName ?? po.supplierId} · Created{' '}
                      {formatDateShort(po.createdAt)}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-3">
                    {po.totalAmountMinor !== undefined && (
                      <span className="font-heading text-base font-bold tabular-nums">
                        {formatINR(po.totalAmountMinor)}
                      </span>
                    )}
                    {po.receipts?.map((rec) =>
                      rec.invoiceFileId ? (
                        <button
                          key={rec.id}
                          type="button"
                          onClick={() => void handleDownloadInvoice(rec.invoiceFileId!)}
                          className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-[#334155] bg-[#1E293B] px-3 py-2 text-xs font-semibold text-[#F8FAFC] hover:bg-[#334155]"
                        >
                          <Download className="h-3.5 w-3.5" />
                          Invoice {rec.invoiceNumber ? `(${rec.invoiceNumber})` : ''}
                        </button>
                      ) : null,
                    )}
                    {receivable && (
                      <button
                        type="button"
                        disabled={!isOnline}
                        onClick={() => openReceiveModal(po)}
                        className="inline-flex min-h-11 items-center gap-1.5 rounded-lg bg-[#EF4444] px-3.5 py-2 text-xs font-bold text-black hover:opacity-90 disabled:opacity-50"
                      >
                        <PackageCheck className="h-4 w-4" />
                        Receive Stock
                      </button>
                    )}
                  </div>
                </div>

                <div className="overflow-x-auto rounded-lg border border-[#334155] bg-[#020617]">
                  <table className="w-full text-left text-xs tabular-nums">
                    <thead>
                      <tr className="border-b border-[#334155] text-[#94A3B8]">
                        <th scope="col" className="px-3 py-2 font-semibold">Product</th>
                        <th scope="col" className="px-3 py-2 text-right font-semibold">Ordered</th>
                        <th scope="col" className="px-3 py-2 text-right font-semibold">Received</th>
                        <th scope="col" className="px-3 py-2 text-right font-semibold">Unit Cost</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#1E293B]">
                      {po.items.map((item, idx) => (
                        <tr key={`${item.productId}-${idx}`}>
                          <td className="px-3 py-2 font-semibold text-[#F8FAFC]">
                            {item.productName ?? item.productId}
                          </td>
                          <td className="px-3 py-2 text-right">
                            {formatQty(item.inputQuantity, item.inputUnit)}
                          </td>
                          <td className="px-3 py-2 text-right">
                            {formatQty(item.receivedQuantity ?? '0', item.inputUnit)}
                          </td>
                          <td className="px-3 py-2 text-right">{formatINR(item.unitCostMinor)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {createOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="create-po-title"
        >
          <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-xl border border-[#334155] bg-[#0E1223] p-5 text-[#F8FAFC] shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#334155] pb-3">
              <h2 id="create-po-title" className="font-heading text-lg font-bold">
                Create Purchase Order
              </h2>
              <button
                type="button"
                onClick={() => setCreateOpen(false)}
                aria-label="Close purchase modal"
                className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-[#334155] bg-[#1E293B]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={(e) => void handleCreatePo(e)} className="mt-4 space-y-4">
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label htmlFor="po-supplier" className="block text-xs font-semibold text-[#94A3B8]">
                    Supplier
                  </label>
                  <select
                    id="po-supplier"
                    value={supplierId}
                    onChange={(e) => setSupplierId(e.target.value)}
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
                  >
                    {suppliers.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="po-status" className="block text-xs font-semibold text-[#94A3B8]">
                    Initial Status
                  </label>
                  <select
                    id="po-status"
                    value={poStatus}
                    onChange={(e) => setPoStatus(e.target.value as 'ORDERED' | 'DRAFT')}
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
                  >
                    <option value="ORDERED">ORDERED</option>
                    <option value="DRAFT">DRAFT</option>
                  </select>
                </div>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-[#94A3B8]">Line Items</span>
                  <button
                    type="button"
                    onClick={addPoLine}
                    className="inline-flex min-h-11 items-center gap-1 rounded-lg border border-[#334155] bg-[#1E293B] px-3 py-1.5 text-xs font-semibold"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Add Line
                  </button>
                </div>

                {poLines.map((line, idx) => (
                  <div
                    key={idx}
                    className="grid gap-2 rounded-lg border border-[#334155] bg-[#020617] p-3 sm:grid-cols-12"
                  >
                    <div className="sm:col-span-5">
                      <label className="block text-[11px] text-[#94A3B8]">Product</label>
                      <select
                        value={line.productId}
                        onChange={(e) => {
                          const p = products.find((x) => x.id === e.target.value);
                          setPoLines((prev) =>
                            prev.map((l, i) =>
                              i === idx && p
                                ? {
                                    ...l,
                                    productId: p.id,
                                    inputUnit: p.baseUnit,
                                    unitCostRupees: (p.costPriceMinor / 100).toFixed(2),
                                    taxRateBps: p.taxRateBps,
                                  }
                                : l,
                            ),
                          );
                        }}
                        className="mt-1 min-h-11 w-full rounded border border-[#334155] bg-[#0E1223] px-2 text-xs text-[#F8FAFC]"
                      >
                        {products.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name} ({p.baseUnit})
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="sm:col-span-3">
                      <label className="block text-[11px] text-[#94A3B8]">
                        Qty ({line.inputUnit})
                      </label>
                      <input
                        type="text"
                        inputMode="decimal"
                        value={line.inputQuantity}
                        onChange={(e) =>
                          setPoLines((prev) =>
                            prev.map((l, i) =>
                              i === idx ? { ...l, inputQuantity: e.target.value } : l,
                            ),
                          )
                        }
                        className="mt-1 min-h-11 w-full rounded border border-[#334155] bg-[#0E1223] px-2 text-xs text-[#F8FAFC] tabular-nums"
                      />
                    </div>
                    <div className="sm:col-span-3">
                      <label className="block text-[11px] text-[#94A3B8]">Cost (₹)</label>
                      <input
                        type="text"
                        inputMode="decimal"
                        value={line.unitCostRupees}
                        onChange={(e) =>
                          setPoLines((prev) =>
                            prev.map((l, i) =>
                              i === idx ? { ...l, unitCostRupees: e.target.value } : l,
                            ),
                          )
                        }
                        className="mt-1 min-h-11 w-full rounded border border-[#334155] bg-[#0E1223] px-2 text-xs text-[#F8FAFC] tabular-nums"
                      />
                    </div>
                    <div className="flex items-end sm:col-span-1">
                      <button
                        type="button"
                        aria-label="Remove line"
                        disabled={poLines.length <= 1}
                        onClick={() => setPoLines((prev) => prev.filter((_, i) => i !== idx))}
                        className="inline-flex min-h-11 w-full items-center justify-center rounded border border-[#334155] bg-[#0E1223] text-[#94A3B8] hover:text-[#EF4444] disabled:opacity-40"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>

              <div>
                <label htmlFor="po-notes" className="block text-xs font-semibold text-[#94A3B8]">
                  Notes (optional)
                </label>
                <input
                  id="po-notes"
                  type="text"
                  value={poNotes}
                  onChange={(e) => setPoNotes(e.target.value)}
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
                />
              </div>

              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setCreateOpen(false)}
                  className="min-h-11 rounded-lg border border-[#334155] bg-[#1E293B] px-4 py-2 text-xs font-semibold"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submittingPo}
                  className="min-h-11 rounded-lg bg-[#EF4444] px-4 py-2 text-xs font-bold text-black hover:opacity-90 disabled:opacity-50"
                >
                  {submittingPo ? 'Creating…' : 'Create PO'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {receivingPo && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="receive-po-title"
        >
          <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-xl border border-[#334155] bg-[#0E1223] p-5 text-[#F8FAFC] shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#334155] pb-3">
              <h2 id="receive-po-title" className="font-heading text-lg font-bold">
                Receive Stock · {receivingPo.poNumber}
              </h2>
              <button
                type="button"
                onClick={() => setReceivingPo(null)}
                aria-label="Close receive modal"
                className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-[#334155] bg-[#1E293B]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={(e) => void handleReceive(e)} className="mt-4 space-y-4">
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label
                    htmlFor="rcv-invoice"
                    className="block text-xs font-semibold text-[#94A3B8]"
                  >
                    Supplier Invoice Number (optional)
                  </label>
                  <input
                    id="rcv-invoice"
                    type="text"
                    value={invoiceNumber}
                    onChange={(e) => setInvoiceNumber(e.target.value)}
                    placeholder="e.g., SUP-2026-441"
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
                  />
                </div>
                <div>
                  <label
                    htmlFor="rcv-invoice-file"
                    className="flex items-center gap-1.5 text-xs font-semibold text-[#94A3B8]"
                  >
                    <Upload className="h-3.5 w-3.5" />
                    <span>Invoice Scan (PDF/PNG/JPEG/WEBP)</span>
                  </label>
                  <input
                    id="rcv-invoice-file"
                    type="file"
                    accept="application/pdf,image/png,image/jpeg,image/webp"
                    onChange={(e) => setInvoiceFile(e.target.files?.[0] ?? null)}
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-xs text-[#F8FAFC] file:mr-2 file:rounded file:border-0 file:bg-[#1E293B] file:px-2 file:py-1 file:text-xs file:font-semibold file:text-[#F8FAFC]"
                  />
                </div>
              </div>

              <div className="space-y-3">
                {receiveLines.map((line, idx) => (
                  <div
                    key={`${line.productId}-${idx}`}
                    className="rounded-lg border border-[#334155] bg-[#020617] p-3 space-y-2"
                  >
                    <p className="text-xs font-bold text-[#F8FAFC]">{line.productName}</p>
                    <div className="grid gap-2 sm:grid-cols-4">
                      <div>
                        <label className="block text-[11px] text-[#94A3B8]">
                          Receive Qty ({line.inputUnit})
                        </label>
                        <input
                          type="text"
                          inputMode="decimal"
                          value={line.inputQuantity}
                          onChange={(e) =>
                            setReceiveLines((prev) =>
                              prev.map((l, i) =>
                                i === idx ? { ...l, inputQuantity: e.target.value } : l,
                              ),
                            )
                          }
                          className="mt-1 min-h-11 w-full rounded border border-[#334155] bg-[#0E1223] px-2 text-xs text-[#F8FAFC] tabular-nums"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] text-[#94A3B8]">Unit Cost (₹)</label>
                        <input
                          type="text"
                          inputMode="decimal"
                          value={line.unitCostRupees}
                          onChange={(e) =>
                            setReceiveLines((prev) =>
                              prev.map((l, i) =>
                                i === idx ? { ...l, unitCostRupees: e.target.value } : l,
                              ),
                            )
                          }
                          className="mt-1 min-h-11 w-full rounded border border-[#334155] bg-[#0E1223] px-2 text-xs text-[#F8FAFC] tabular-nums"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] text-[#94A3B8]">Batch #</label>
                        <input
                          type="text"
                          required
                          value={line.batchNumber}
                          onChange={(e) =>
                            setReceiveLines((prev) =>
                              prev.map((l, i) =>
                                i === idx ? { ...l, batchNumber: e.target.value } : l,
                              ),
                            )
                          }
                          className="mt-1 min-h-11 w-full rounded border border-[#334155] bg-[#0E1223] px-2 font-mono text-xs text-[#F8FAFC]"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] text-[#94A3B8]">
                          Expiry (YYYY-MM-DD)
                        </label>
                        <input
                          type="date"
                          value={line.expiresAt}
                          onChange={(e) =>
                            setReceiveLines((prev) =>
                              prev.map((l, i) =>
                                i === idx ? { ...l, expiresAt: e.target.value } : l,
                              ),
                            )
                          }
                          className="mt-1 min-h-11 w-full rounded border border-[#334155] bg-[#0E1223] px-2 text-xs text-[#F8FAFC]"
                        />
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setReceivingPo(null)}
                  className="min-h-11 rounded-lg border border-[#334155] bg-[#1E293B] px-4 py-2 text-xs font-semibold"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submittingReceive}
                  className="min-h-11 rounded-lg bg-[#EF4444] px-4 py-2 text-xs font-bold text-black hover:opacity-90 disabled:opacity-50"
                >
                  {submittingReceive ? 'Receiving…' : 'Confirm Receipt'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
