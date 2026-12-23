import type { PurchaseOrderStatus } from '@kiranaos/contracts';
import {
  AlertTriangle,
  Building2,
  CheckCircle2,
  ClipboardCheck,
  Download,
  Edit3,
  FileText,
  IndianRupee,
  PackageCheck,
  Plus,
  RefreshCw,
  Send,
  Trash2,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiClientError } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import {
  formatDateShort,
  formatDateTimeShort,
  formatINR,
  formatQty,
  parseRupeesToMinor,
} from '../lib/format.js';
import { useSync } from '../lib/sync-engine.js';
import type {
  ProductDto,
  PurchaseOrderDto,
  SupplierDto,
  SupplierPaymentDto,
} from '../lib/types.js';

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
  const canPaySupplier = hasRole('OWNER', 'MANAGER', 'ACCOUNTANT');

  const [mainTab, setMainTab] = useState<'orders' | 'suppliers'>('orders');
  const [purchases, setPurchases] = useState<PurchaseOrderDto[]>([]);
  const [suppliers, setSuppliers] = useState<SupplierDto[]>([]);
  const [products, setProducts] = useState<ProductDto[]>([]);
  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const [loading, setLoading] = useState(true);
  const [banner, setBanner] = useState<{ tone: 'error' | 'success'; text: string } | null>(null);

  // PO create / edit modal
  const [createOpen, setCreateOpen] = useState(false);
  const [editingPo, setEditingPo] = useState<PurchaseOrderDto | null>(null);
  const [supplierId, setSupplierId] = useState('');
  const supplierIdRef = useRef('');
  supplierIdRef.current = supplierId;
  const [poStatus, setPoStatus] = useState<'ORDERED' | 'DRAFT'>('ORDERED');
  const [poNotes, setPoNotes] = useState('');
  const [poLines, setPoLines] = useState<DraftPoLine[]>([]);
  const [submittingPo, setSubmittingPo] = useState(false);

  // Receive modal (PO or Direct)
  const [receivingPo, setReceivingPo] = useState<PurchaseOrderDto | null>(null);
  const [directReceiveOpen, setDirectReceiveOpen] = useState(false);
  const [directSupplierId, setDirectSupplierId] = useState('');
  const [invoiceNumber, setInvoiceNumber] = useState('');
  const [invoiceFile, setInvoiceFile] = useState<File | null>(null);
  const [uploadedOcrDraft, setUploadedOcrDraft] = useState<{
    fileId: string;
    ocrStatus: string;
    ocrDraftJson?: Record<string, unknown> | null;
  } | null>(null);
  const [receiveLines, setReceiveLines] = useState<ReceiveLineState[]>([]);
  const [submittingReceive, setSubmittingReceive] = useState(false);

  // Supplier create / edit modal
  const [supplierModalOpen, setSupplierModalOpen] = useState(false);
  const [editingSupplier, setEditingSupplier] = useState<SupplierDto | null>(null);
  const [supName, setSupName] = useState('');
  const [supContact, setSupContact] = useState('');
  const [supPhone, setSupPhone] = useState('');
  const [supEmail, setSupEmail] = useState('');
  const [supAddress, setSupAddress] = useState('');
  const [supGstin, setSupGstin] = useState('');
  const [supNotes, setSupNotes] = useState('');
  const [supActive, setSupActive] = useState(true);
  const [savingSupplier, setSavingSupplier] = useState(false);

  // Supplier payment ledger drawer
  const [paySupplier, setPaySupplier] = useState<SupplierDto | null>(null);
  const [supPaySummary, setSupPaySummary] = useState<{
    totalBilledMinor: number;
    totalPaidMinor: number;
    balanceMinor: number;
  } | null>(null);
  const [supPayments, setSupPayments] = useState<SupplierPaymentDto[]>([]);
  const [supPayRupees, setSupPayRupees] = useState('');
  const [supPayMethod, setSupPayMethod] = useState<'CASH' | 'DIGITAL_MOCK' | 'BANK_TRANSFER'>('CASH');
  const [supPayNote, setSupPayNote] = useState('');
  const [savingSupPay, setSavingSupPay] = useState(false);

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
      if (!supplierIdRef.current && supList[0]) {
        setSupplierId(supList[0].id);
        setDirectSupplierId(supList[0].id);
      }
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Unable to load purchase orders.',
      });
    } finally {
      setLoading(false);
    }
  }, [activeStoreId, statusFilter]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  // Poll OCR draft when uploaded invoice file is PENDING
  useEffect(() => {
    if (!uploadedOcrDraft || uploadedOcrDraft.ocrStatus !== 'PENDING' || !isOnline) return;
    const timer = setInterval(() => {
      void api
        .getFileDownloadUrl(uploadedOcrDraft.fileId)
        .then((res) => {
          setUploadedOcrDraft({
            fileId: res.id,
            ocrStatus: res.ocrStatus,
            ocrDraftJson: res.ocrDraftJson,
          });
        })
        .catch(() => {});
    }, 2000);
    return () => clearInterval(timer);
  }, [uploadedOcrDraft, isOnline]);

  const unitOptionsForProduct = (productId: string) => {
    const p = products.find((x) => x.id === productId);
    if (!p) return ['pcs'];
    return [p.baseUnit, ...(p.unitConversions?.map((u) => u.unitCode) ?? [])];
  };

  const openCreateModal = () => {
    setEditingPo(null);
    const firstProd = products[0];
    setPoLines(
      firstProd
        ? [
            {
              productId: firstProd.id,
              inputUnit:
                firstProd.unitConversions?.find((u) => u.isDefaultPurchaseUnit)?.unitCode ??
                firstProd.baseUnit,
              inputQuantity: '10',
              unitCostRupees: (firstProd.costPriceMinor / 100).toFixed(2),
              taxRateBps: firstProd.taxRateBps,
            },
          ]
        : [],
    );
    setPoStatus('ORDERED');
    setPoNotes('');
    setCreateOpen(true);
  };

  const openEditPoModal = (po: PurchaseOrderDto) => {
    setEditingPo(po);
    setSupplierId(po.supplierId);
    setPoStatus('DRAFT');
    setPoNotes(po.notes ?? '');
    setPoLines(
      po.items.map((it) => ({
        productId: it.productId,
        inputUnit: it.inputUnit,
        inputQuantity: it.inputQuantity,
        unitCostRupees: (it.unitCostMinor / 100).toFixed(2),
        taxRateBps: it.taxRateBps,
      })),
    );
    setCreateOpen(true);
  };

  const addPoLine = () => {
    const firstProd = products[0];
    if (!firstProd) return;
    setPoLines((prev) => [
      ...prev,
      {
        productId: firstProd.id,
        inputUnit:
          firstProd.unitConversions?.find((u) => u.isDefaultPurchaseUnit)?.unitCode ??
          firstProd.baseUnit,
        inputQuantity: '1',
        unitCostRupees: (firstProd.costPriceMinor / 100).toFixed(2),
        taxRateBps: firstProd.taxRateBps,
      },
    ]);
  };

  const handleCreateOrUpdatePo = async (e: FormEvent) => {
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
      if (editingPo) {
        const updated = await api.updatePurchaseOrder(editingPo.id, {
          supplierId,
          notes: poNotes.trim() || null,
          items,
        });
        setCreateOpen(false);
        setEditingPo(null);
        setBanner({ tone: 'success', text: `Purchase order ${updated.poNumber} updated.` });
      } else {
        const created = await api.createPurchaseOrder({
          storeId: activeStoreId,
          supplierId,
          status: poStatus,
          notes: poNotes.trim() || undefined,
          items,
        });
        setCreateOpen(false);
        setBanner({ tone: 'success', text: `Purchase order ${created.poNumber} created.` });
      }
      await loadData();
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Failed to save purchase order.',
      });
    } finally {
      setSubmittingPo(false);
    }
  };

  const handleSubmitDraftPo = async (po: PurchaseOrderDto) => {
    setBanner(null);
    try {
      await api.submitPurchaseOrder(po.id);
      setBanner({ tone: 'success', text: `PO ${po.poNumber} submitted as ORDERED.` });
      await loadData();
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Unable to submit PO.',
      });
    }
  };

  const handleCancelPo = async (po: PurchaseOrderDto) => {
    setBanner(null);
    try {
      await api.cancelPurchaseOrder(po.id);
      setBanner({ tone: 'success', text: `PO ${po.poNumber} cancelled.` });
      await loadData();
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Unable to cancel PO.',
      });
    }
  };

  const openReceiveModal = (po: PurchaseOrderDto) => {
    setDirectReceiveOpen(false);
    setReceivingPo(po);
    setInvoiceNumber('');
    setInvoiceFile(null);
    setUploadedOcrDraft(null);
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

  const openDirectReceiveModal = () => {
    const firstProd = products[0];
    const todayTag = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    setReceivingPo(null);
    setDirectSupplierId(supplierId || suppliers[0]?.id || '');
    setInvoiceNumber('');
    setInvoiceFile(null);
    setUploadedOcrDraft(null);
    setReceiveLines(
      firstProd
        ? [
            {
              productId: firstProd.id,
              productName: firstProd.name,
              inputUnit: firstProd.baseUnit,
              inputQuantity: '1',
              unitCostRupees: (firstProd.costPriceMinor / 100).toFixed(2),
              batchNumber: `DIR-${todayTag}-1`,
              expiresAt: '',
            },
          ]
        : [],
    );
    setDirectReceiveOpen(true);
  };

  const handleInvoiceUploadPreview = async (file: File | null) => {
    setInvoiceFile(file);
    if (!file || !activeStoreId) return;
    try {
      const uploaded = await api.uploadInvoiceFile(activeStoreId, file);
      setUploadedOcrDraft({
        fileId: uploaded.id,
        ocrStatus: uploaded.ocrStatus,
        ocrDraftJson: uploaded.ocrDraftJson,
      });
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Invoice upload failed.',
      });
    }
  };

  const handleReceive = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeStoreId || (!receivingPo && !directReceiveOpen)) return;

    setSubmittingReceive(true);
    setBanner(null);
    try {
      let invoiceFileId = uploadedOcrDraft?.fileId;
      if (!invoiceFileId && invoiceFile) {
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
      if (directReceiveOpen) {
        const res = await api.directReceivePurchase({
          storeId: activeStoreId,
          supplierId: directSupplierId,
          invoiceNumber: invoiceNumber.trim() || undefined,
          invoiceFileId,
          items,
        });
        setDirectReceiveOpen(false);
        setBanner({
          tone: 'success',
          text: `Direct stock received — total ${formatINR(res.totalAmountMinor)}.`,
        });
      } else if (receivingPo) {
        const res = await api.receivePurchase(receivingPo.id, {
          storeId: activeStoreId,
          invoiceNumber: invoiceNumber.trim() || undefined,
          invoiceFileId,
          items,
        });
        setReceivingPo(null);
        setBanner({
          tone: 'success',
          text: `Received stock (${res.purchaseStatus}) — total ${formatINR(res.totalAmountMinor)}.`,
        });
      }
      setInvoiceFile(null);
      setUploadedOcrDraft(null);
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

  const openSupplierModal = (sup: SupplierDto | null) => {
    setEditingSupplier(sup);
    setSupName(sup?.name ?? '');
    setSupContact(sup?.contactName ?? '');
    setSupPhone(sup?.phone ?? '');
    setSupEmail(sup?.email ?? '');
    setSupAddress(sup?.address ?? '');
    setSupGstin(sup?.gstin ?? '');
    setSupNotes(sup?.notes ?? '');
    setSupActive(sup?.active ?? true);
    setSupplierModalOpen(true);
  };

  const handleSaveSupplier = async (e: FormEvent) => {
    e.preventDefault();
    if (!supName.trim()) return;
    setSavingSupplier(true);
    setBanner(null);
    try {
      if (editingSupplier) {
        const updated = await api.updateSupplier(editingSupplier.id, {
          name: supName.trim(),
          contactName: supContact.trim() || undefined,
          phone: supPhone.trim() || undefined,
          email: supEmail.trim() || undefined,
          address: supAddress.trim() || undefined,
          gstin: supGstin.trim() || null,
          notes: supNotes.trim() || null,
          active: supActive,
        });
        setBanner({ tone: 'success', text: `Updated supplier ${updated.name}.` });
      } else {
        const created = await api.createSupplier({
          name: supName.trim(),
          contactName: supContact.trim() || undefined,
          phone: supPhone.trim() || undefined,
          email: supEmail.trim() || undefined,
          address: supAddress.trim() || undefined,
          gstin: supGstin.trim() || undefined,
          notes: supNotes.trim() || undefined,
        });
        setSupplierId(created.id);
        setDirectSupplierId(created.id);
        setBanner({ tone: 'success', text: `Created supplier ${created.name}.` });
      }
      setSupplierModalOpen(false);
      await loadData();
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Unable to save supplier.',
      });
    } finally {
      setSavingSupplier(false);
    }
  };

  const openSupplierPaymentsDrawer = async (sup: SupplierDto) => {
    setPaySupplier(sup);
    setSupPayRupees('');
    setSupPayNote('');
    try {
      const res = await api.listSupplierPayments(sup.id, activeStoreId ?? undefined);
      setSupPaySummary(res.summary);
      setSupPayments(res.data ?? []);
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Unable to load supplier ledger.',
      });
    }
  };

  const handleRecordSupplierPayment = async (e: FormEvent) => {
    e.preventDefault();
    if (!paySupplier || !activeStoreId) return;
    let amountMinor: number;
    try {
      amountMinor = parseRupeesToMinor(supPayRupees);
      if (amountMinor <= 0) throw new Error('Payment must be positive.');
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Invalid payment amount.',
      });
      return;
    }
    setSavingSupPay(true);
    try {
      await api.recordSupplierPayment(paySupplier.id, {
        storeId: activeStoreId,
        amountMinor,
        method: supPayMethod,
        referenceNote: supPayNote.trim() || undefined,
      });
      setSupPayRupees('');
      setSupPayNote('');
      await openSupplierPaymentsDrawer(paySupplier);
      setBanner({ tone: 'success', text: `Recorded supplier payment of ${formatINR(amountMinor)}.` });
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Unable to record supplier payment.',
      });
    } finally {
      setSavingSupPay(false);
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

        <div className="flex flex-wrap items-center gap-2">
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
              disabled={!isOnline}
              onClick={() => openSupplierModal(null)}
              className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-[#334155] bg-[#1E293B] px-3.5 py-2 text-xs font-semibold text-[#F8FAFC] hover:bg-[#334155] disabled:opacity-50"
            >
              <Building2 className="h-4 w-4" />
              + Add Supplier
            </button>
          )}
          {canReceive && (
            <button
              type="button"
              disabled={!isOnline || products.length === 0 || suppliers.length === 0}
              onClick={openDirectReceiveModal}
              className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-[#334155] bg-[#1E293B] px-3.5 py-2 text-xs font-semibold text-[#F8FAFC] hover:bg-[#334155] disabled:opacity-50"
            >
              <PackageCheck className="h-4 w-4" />
              Direct Receive
            </button>
          )}
          {canCreatePo && (
            <button
              type="button"
              disabled={!isOnline || products.length === 0}
              onClick={openCreateModal}
              className="inline-flex min-h-11 items-center gap-1.5 rounded-lg bg-[#EF4444] px-4 py-2 text-xs font-bold text-black hover:opacity-90 disabled:opacity-50"
            >
              <Plus className="h-4 w-4" />
              New Purchase Order
            </button>
          )}
        </div>
      </div>

      <div className="flex gap-2 border-b border-[#334155] pb-3">
        <button
          type="button"
          onClick={() => setMainTab('orders')}
          className={`min-h-11 rounded-lg px-4 py-2 text-xs font-semibold ${
            mainTab === 'orders'
              ? 'bg-[#EF4444] text-black'
              : 'border border-[#334155] bg-[#0E1223] text-[#94A3B8]'
          }`}
        >
          Purchase Orders ({purchases.length})
        </button>
        <button
          type="button"
          onClick={() => setMainTab('suppliers')}
          className={`min-h-11 rounded-lg px-4 py-2 text-xs font-semibold ${
            mainTab === 'suppliers'
              ? 'bg-[#EF4444] text-black'
              : 'border border-[#334155] bg-[#0E1223] text-[#94A3B8]'
          }`}
        >
          Suppliers ({suppliers.length})
        </button>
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

      {mainTab === 'suppliers' ? (
        <div className="overflow-x-auto rounded-xl border border-[#334155] bg-[#0E1223]">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-[#334155] bg-[#0F172A] text-[#94A3B8]">
                <th scope="col" className="px-4 py-3 font-semibold">Supplier</th>
                <th scope="col" className="px-4 py-3 font-semibold">Contact / Phone</th>
                <th scope="col" className="px-4 py-3 font-semibold">GSTIN</th>
                <th scope="col" className="px-4 py-3 font-semibold">Status</th>
                <th scope="col" className="px-4 py-3 text-right font-semibold">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1E293B]">
              {suppliers.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-4 py-8 text-center text-[#94A3B8]">
                    No suppliers yet. Click &ldquo;+ Add Supplier&rdquo; to register your first vendor.
                  </td>
                </tr>
              ) : (
                suppliers.map((sup) => (
                  <tr key={sup.id}>
                    <td className="px-4 py-3">
                      <p className="font-semibold text-[#F8FAFC]">{sup.name}</p>
                      {sup.notes && <p className="text-[11px] text-[#94A3B8]">{sup.notes}</p>}
                    </td>
                    <td className="px-4 py-3 text-[#94A3B8]">
                      {sup.contactName ?? '—'} · {sup.phone ?? '—'}
                    </td>
                    <td className="px-4 py-3 font-mono text-[#94A3B8]">{sup.gstin ?? '—'}</td>
                    <td className="px-4 py-3">
                      <span
                        className={`rounded px-2 py-0.5 text-[10px] font-bold ${
                          sup.active !== false
                            ? 'bg-emerald-950/60 text-emerald-300'
                            : 'bg-red-950/70 text-red-300'
                        }`}
                      >
                        {sup.active !== false ? 'ACTIVE' : 'INACTIVE'}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-right">
                      <div className="inline-flex gap-1.5">
                        {canPaySupplier && (
                          <button
                            type="button"
                            disabled={!isOnline}
                            onClick={() => void openSupplierPaymentsDrawer(sup)}
                            className="inline-flex min-h-11 items-center gap-1 rounded-lg border border-[#334155] bg-[#1E293B] px-2.5 py-1.5 text-xs font-semibold hover:bg-[#334155] disabled:opacity-50"
                          >
                            <IndianRupee className="h-3.5 w-3.5" />
                            Payments
                          </button>
                        )}
                        {canCreatePo && (
                          <button
                            type="button"
                            disabled={!isOnline}
                            onClick={() => openSupplierModal(sup)}
                            className="inline-flex min-h-11 items-center gap-1 rounded-lg border border-[#334155] bg-[#1E293B] px-2.5 py-1.5 text-xs font-semibold hover:bg-[#334155] disabled:opacity-50"
                          >
                            <Edit3 className="h-3.5 w-3.5" />
                            Edit
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      ) : (
        <>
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
                const isDraft = po.status === 'DRAFT';
                const canCancel = canCreatePo && (po.status === 'DRAFT' || po.status === 'ORDERED');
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

                      <div className="flex flex-wrap items-center gap-2">
                        {po.totalAmountMinor !== undefined && (
                          <span className="font-heading text-base font-bold tabular-nums mr-1">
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
                        {isDraft && canCreatePo && (
                          <>
                            <button
                              type="button"
                              disabled={!isOnline}
                              onClick={() => openEditPoModal(po)}
                              className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-[#334155] bg-[#1E293B] px-3 py-2 text-xs font-semibold hover:bg-[#334155] disabled:opacity-50"
                            >
                              <Edit3 className="h-3.5 w-3.5" />
                              Edit Draft
                            </button>
                            <button
                              type="button"
                              disabled={!isOnline}
                              onClick={() => void handleSubmitDraftPo(po)}
                              className="inline-flex min-h-11 items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-2 text-xs font-bold text-black disabled:opacity-50"
                            >
                              <Send className="h-3.5 w-3.5" />
                              Submit PO
                            </button>
                          </>
                        )}
                        {canCancel && (
                          <button
                            type="button"
                            disabled={!isOnline}
                            onClick={() => void handleCancelPo(po)}
                            className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-red-500/40 bg-red-950/40 px-3 py-2 text-xs font-semibold text-red-200 hover:bg-red-950/70 disabled:opacity-50"
                          >
                            <XCircle className="h-3.5 w-3.5" />
                            Cancel
                          </button>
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
        </>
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
                {editingPo ? `Edit Draft · ${editingPo.poNumber}` : 'Create Purchase Order'}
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

            <form onSubmit={(e) => void handleCreateOrUpdatePo(e)} className="mt-4 space-y-4">
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <div className="flex items-center justify-between">
                    <label htmlFor="po-supplier" className="block text-xs font-semibold text-[#94A3B8]">
                      Supplier
                    </label>
                    <button
                      type="button"
                      onClick={() => openSupplierModal(null)}
                      className="text-xs font-bold text-[#EF4444] underline"
                    >
                      + Add Supplier
                    </button>
                  </div>
                  <select
                    id="po-supplier"
                    value={supplierId}
                    onChange={(e) => setSupplierId(e.target.value)}
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
                  >
                    {suppliers.length === 0 && <option value="">Add a supplier first…</option>}
                    {suppliers.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                </div>
                {!editingPo && (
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
                )}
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

                {poLines.map((line, idx) => {
                  const unitOpts = unitOptionsForProduct(line.productId);
                  return (
                    <div
                      key={idx}
                      className="grid gap-2 rounded-lg border border-[#334155] bg-[#020617] p-3 sm:grid-cols-12"
                    >
                      <div className="sm:col-span-4">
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
                                      inputUnit:
                                        p.unitConversions?.find((u) => u.isDefaultPurchaseUnit)
                                          ?.unitCode ?? p.baseUnit,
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
                              {p.name}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="sm:col-span-2">
                        <label className="block text-[11px] text-[#94A3B8]">Unit</label>
                        <select
                          value={line.inputUnit}
                          onChange={(e) =>
                            setPoLines((prev) =>
                              prev.map((l, i) =>
                                i === idx ? { ...l, inputUnit: e.target.value } : l,
                              ),
                            )
                          }
                          className="mt-1 min-h-11 w-full rounded border border-[#334155] bg-[#0E1223] px-2 text-xs text-[#F8FAFC]"
                        >
                          {unitOpts.map((u) => (
                            <option key={u} value={u}>
                              {u}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="sm:col-span-2">
                        <label className="block text-[11px] text-[#94A3B8]">Qty</label>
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
                  );
                })}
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
                  disabled={submittingPo || !supplierId}
                  className="min-h-11 rounded-lg bg-[#EF4444] px-4 py-2 text-xs font-bold text-black hover:opacity-90 disabled:opacity-50"
                >
                  {submittingPo ? 'Saving…' : editingPo ? 'Update Draft' : 'Create PO'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {(receivingPo || directReceiveOpen) && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="receive-po-title"
        >
          <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-xl border border-[#334155] bg-[#0E1223] p-5 text-[#F8FAFC] shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#334155] pb-3">
              <h2 id="receive-po-title" className="font-heading text-lg font-bold">
                {directReceiveOpen
                  ? 'Direct Receive Stock (No PO)'
                  : `Receive Stock · ${receivingPo!.poNumber}`}
              </h2>
              <button
                type="button"
                onClick={() => {
                  setReceivingPo(null);
                  setDirectReceiveOpen(false);
                }}
                aria-label="Close receive modal"
                className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-[#334155] bg-[#1E293B]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={(e) => void handleReceive(e)} className="mt-4 space-y-4">
              {directReceiveOpen && (
                <div>
                  <label htmlFor="dir-sup" className="block text-xs font-semibold text-[#94A3B8]">
                    Supplier
                  </label>
                  <select
                    id="dir-sup"
                    value={directSupplierId}
                    onChange={(e) => setDirectSupplierId(e.target.value)}
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
                  >
                    {suppliers.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}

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
                    onChange={(e) => void handleInvoiceUploadPreview(e.target.files?.[0] ?? null)}
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-xs text-[#F8FAFC] file:mr-2 file:rounded file:border-0 file:bg-[#1E293B] file:px-2 file:py-1 file:text-xs file:font-semibold file:text-[#F8FAFC]"
                  />
                </div>
              </div>

              {uploadedOcrDraft && (
                <div className="rounded-lg border border-[#334155] bg-[#020617] p-3 text-xs space-y-1">
                  <div className="flex items-center gap-2 font-semibold text-sky-300">
                    <FileText className="h-4 w-4" />
                    <span>Invoice OCR Status: {uploadedOcrDraft.ocrStatus}</span>
                  </div>
                  {uploadedOcrDraft.ocrDraftJson && (
                    <pre className="max-h-28 overflow-auto font-mono text-[11px] text-[#94A3B8]">
                      {JSON.stringify(uploadedOcrDraft.ocrDraftJson, null, 2)}
                    </pre>
                  )}
                </div>
              )}

              <div className="space-y-3">
                {directReceiveOpen && (
                  <div className="flex justify-end">
                    <button
                      type="button"
                      onClick={() => {
                        const firstProd = products[0];
                        if (!firstProd) return;
                        setReceiveLines((prev) => [
                          ...prev,
                          {
                            productId: firstProd.id,
                            productName: firstProd.name,
                            inputUnit: firstProd.baseUnit,
                            inputQuantity: '1',
                            unitCostRupees: (firstProd.costPriceMinor / 100).toFixed(2),
                            batchNumber: `DIR-${Date.now().toString().slice(-5)}`,
                            expiresAt: '',
                          },
                        ]);
                      }}
                      className="inline-flex min-h-9 items-center gap-1 rounded border border-[#334155] bg-[#1E293B] px-2.5 py-1 text-xs font-semibold"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      Add Item
                    </button>
                  </div>
                )}

                {receiveLines.map((line, idx) => (
                  <div
                    key={`${line.productId}-${idx}`}
                    className="rounded-lg border border-[#334155] bg-[#020617] p-3 space-y-2"
                  >
                    {directReceiveOpen ? (
                      <select
                        value={line.productId}
                        onChange={(e) => {
                          const p = products.find((x) => x.id === e.target.value);
                          setReceiveLines((prev) =>
                            prev.map((l, i) =>
                              i === idx && p
                                ? {
                                    ...l,
                                    productId: p.id,
                                    productName: p.name,
                                    inputUnit: p.baseUnit,
                                    unitCostRupees: (p.costPriceMinor / 100).toFixed(2),
                                  }
                                : l,
                            ),
                          );
                        }}
                        className="min-h-11 w-full rounded border border-[#334155] bg-[#0E1223] px-2 text-xs font-bold text-[#F8FAFC]"
                      >
                        {products.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name} ({p.baseUnit})
                          </option>
                        ))}
                      </select>
                    ) : (
                      <p className="text-xs font-bold text-[#F8FAFC]">{line.productName}</p>
                    )}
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
                  onClick={() => {
                    setReceivingPo(null);
                    setDirectReceiveOpen(false);
                  }}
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

      {supplierModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="supplier-modal-title"
        >
          <div className="max-h-[90vh] w-full max-w-md overflow-y-auto rounded-xl border border-[#334155] bg-[#0E1223] p-5 text-[#F8FAFC]">
            <div className="flex items-center justify-between border-b border-[#334155] pb-3">
              <h2 id="supplier-modal-title" className="font-heading text-lg font-bold">
                {editingSupplier ? `Edit Supplier · ${editingSupplier.name}` : 'Add Supplier'}
              </h2>
              <button
                type="button"
                onClick={() => setSupplierModalOpen(false)}
                aria-label="Close supplier modal"
                className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-[#334155] bg-[#1E293B]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={(e) => void handleSaveSupplier(e)} className="mt-4 space-y-3">
              <div>
                <label htmlFor="sup-name" className="block text-xs font-semibold text-[#94A3B8]">
                  Supplier Name
                </label>
                <input
                  id="sup-name"
                  type="text"
                  required
                  value={supName}
                  onChange={(e) => setSupName(e.target.value)}
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="sup-contact" className="block text-xs font-semibold text-[#94A3B8]">
                    Contact Person
                  </label>
                  <input
                    id="sup-contact"
                    type="text"
                    value={supContact}
                    onChange={(e) => setSupContact(e.target.value)}
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
                  />
                </div>
                <div>
                  <label htmlFor="sup-phone" className="block text-xs font-semibold text-[#94A3B8]">
                    Phone
                  </label>
                  <input
                    id="sup-phone"
                    type="tel"
                    value={supPhone}
                    onChange={(e) => setSupPhone(e.target.value)}
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="sup-email" className="block text-xs font-semibold text-[#94A3B8]">
                    Email
                  </label>
                  <input
                    id="sup-email"
                    type="email"
                    value={supEmail}
                    onChange={(e) => setSupEmail(e.target.value)}
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
                  />
                </div>
                <div>
                  <label htmlFor="sup-gstin" className="block text-xs font-semibold text-[#94A3B8]">
                    GSTIN
                  </label>
                  <input
                    id="sup-gstin"
                    type="text"
                    value={supGstin}
                    onChange={(e) => setSupGstin(e.target.value)}
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 font-mono text-sm text-[#F8FAFC]"
                  />
                </div>
              </div>
              <div>
                <label htmlFor="sup-addr" className="block text-xs font-semibold text-[#94A3B8]">
                  Address
                </label>
                <input
                  id="sup-addr"
                  type="text"
                  value={supAddress}
                  onChange={(e) => setSupAddress(e.target.value)}
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
                />
              </div>
              <div>
                <label htmlFor="sup-notes" className="block text-xs font-semibold text-[#94A3B8]">
                  Notes
                </label>
                <input
                  id="sup-notes"
                  type="text"
                  value={supNotes}
                  onChange={(e) => setSupNotes(e.target.value)}
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
                />
              </div>
              {editingSupplier && (
                <label className="inline-flex items-center gap-2 text-xs cursor-pointer">
                  <input
                    type="checkbox"
                    checked={supActive}
                    onChange={(e) => setSupActive(e.target.checked)}
                    className="h-4 w-4 accent-[#EF4444]"
                  />
                  <span>Active Supplier</span>
                </label>
              )}
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setSupplierModalOpen(false)}
                  className="min-h-11 rounded-lg border border-[#334155] bg-[#1E293B] px-4 py-2 text-xs font-semibold"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingSupplier}
                  className="min-h-11 rounded-lg bg-[#EF4444] px-4 py-2 text-xs font-bold text-black disabled:opacity-50"
                >
                  {savingSupplier ? 'Saving…' : 'Save Supplier'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {paySupplier && (
        <div
          className="fixed inset-0 z-50 flex justify-end bg-black/70 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="sup-pay-title"
        >
          <div className="flex h-full w-full max-w-lg flex-col border-l border-[#334155] bg-[#020617] text-[#F8FAFC]">
            <div className="flex items-center justify-between border-b border-[#334155] bg-[#0E1223] px-5 py-4">
              <div>
                <h2 id="sup-pay-title" className="font-heading text-lg font-bold">
                  Supplier Ledger · {paySupplier.name}
                </h2>
                {supPaySummary && (
                  <p className="text-xs text-[#94A3B8] tabular-nums">
                    Billed {formatINR(supPaySummary.totalBilledMinor)} · Paid{' '}
                    {formatINR(supPaySummary.totalPaidMinor)} · Due{' '}
                    <strong className="text-amber-300">{formatINR(supPaySummary.balanceMinor)}</strong>
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={() => setPaySupplier(null)}
                aria-label="Close supplier payments"
                className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-[#334155] bg-[#1E293B]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-5 space-y-4">
              <form
                onSubmit={(e) => void handleRecordSupplierPayment(e)}
                className="rounded-xl border border-[#334155] bg-[#0E1223] p-4 space-y-3"
              >
                <p className="text-xs font-semibold text-[#94A3B8]">Record Outgoing Payment</p>
                <div className="grid grid-cols-2 gap-2">
                  <input
                    type="text"
                    required
                    inputMode="decimal"
                    placeholder="Amount (₹)"
                    value={supPayRupees}
                    onChange={(e) => setSupPayRupees(e.target.value)}
                    className="min-h-11 rounded border border-[#334155] bg-[#020617] px-3 text-xs text-[#F8FAFC] tabular-nums"
                  />
                  <select
                    value={supPayMethod}
                    onChange={(e) =>
                      setSupPayMethod(
                        e.target.value as 'CASH' | 'DIGITAL_MOCK' | 'BANK_TRANSFER',
                      )
                    }
                    className="min-h-11 rounded border border-[#334155] bg-[#020617] px-2 text-xs text-[#F8FAFC]"
                  >
                    <option value="CASH">CASH</option>
                    <option value="DIGITAL_MOCK">UPI / Digital</option>
                    <option value="BANK_TRANSFER">BANK_TRANSFER</option>
                  </select>
                </div>
                <div className="flex gap-2">
                  <input
                    type="text"
                    placeholder="Reference note (optional)"
                    value={supPayNote}
                    onChange={(e) => setSupPayNote(e.target.value)}
                    className="min-h-11 flex-1 rounded border border-[#334155] bg-[#020617] px-3 text-xs text-[#F8FAFC]"
                  />
                  <button
                    type="submit"
                    disabled={savingSupPay}
                    className="min-h-11 rounded-lg bg-[#EF4444] px-4 text-xs font-bold text-black disabled:opacity-50"
                  >
                    {savingSupPay ? 'Saving…' : 'Pay'}
                  </button>
                </div>
              </form>

              <div className="space-y-2">
                {supPayments.length === 0 ? (
                  <p className="text-xs text-[#94A3B8]">No payments recorded yet.</p>
                ) : (
                  supPayments.map((sp) => (
                    <div
                      key={sp.id}
                      className="flex items-center justify-between rounded-lg border border-[#334155] bg-[#0E1223] p-3 text-xs tabular-nums"
                    >
                      <div>
                        <p className="font-bold text-[#F8FAFC]">{sp.method}</p>
                        <p className="text-[#94A3B8]">
                          {sp.referenceNote ?? '—'} · {formatDateTimeShort(sp.paidAt)}
                        </p>
                      </div>
                      <span className="font-bold text-emerald-300">
                        {formatINR(sp.amountMinor)}
                      </span>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
