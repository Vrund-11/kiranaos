import { BASE_UNIT_ENUM, type BaseUnit } from '@kiranaos/contracts';
import {
  AlertTriangle,
  CheckCircle2,
  Edit3,
  Package,
  Plus,
  RefreshCw,
  Ruler,
  Search,
  Tag,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { api, ApiClientError } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { formatINR, formatQty, parseRupeesToMinor } from '../lib/format.js';
import { getCatalogSnapshot, upsertCatalogSnapshot } from '../lib/offline-db.js';
import { useSync } from '../lib/sync-engine.js';
import type { CategoryDto, ProductDto, SupplierDto, UnitConversionDto } from '../lib/types.js';

interface ProductFormState {
  categoryId: string;
  name: string;
  sku: string;
  barcode: string;
  baseUnit: BaseUnit;
  costRupees: string;
  sellingRupees: string;
  taxRateBps: string;
  reorderLevel: string;
  allowFractional: boolean;
  trackExpiry: boolean;
  active: boolean;
}

const EMPTY_FORM: ProductFormState = {
  categoryId: '',
  name: '',
  sku: '',
  barcode: '',
  baseUnit: 'pcs',
  costRupees: '0.00',
  sellingRupees: '0.00',
  taxRateBps: '0',
  reorderLevel: '5',
  allowFractional: false,
  trackExpiry: false,
  active: true,
};

function minorToRupeesInput(minor: number): string {
  return (minor / 100).toFixed(2);
}

export default function ProductsPage() {
  const { activeStoreId, hasRole } = useAuth();
  const { isOnline } = useSync();
  const canEdit = hasRole('OWNER', 'MANAGER');
  const isOwner = hasRole('OWNER');

  const [products, setProducts] = useState<ProductDto[]>([]);
  const [categories, setCategories] = useState<CategoryDto[]>([]);
  const [suppliers, setSuppliers] = useState<SupplierDto[]>([]);
  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('ALL');
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [modalOpen, setModalOpen] = useState(false);
  const [editingProduct, setEditingProduct] = useState<ProductDto | null>(null);
  const [form, setForm] = useState<ProductFormState>(EMPTY_FORM);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Categories modal
  const [catModalOpen, setCatModalOpen] = useState(false);
  const [editingCat, setEditingCat] = useState<CategoryDto | null>(null);
  const [catName, setCatName] = useState('');
  const [catActive, setCatActive] = useState(true);
  const [savingCat, setSavingCat] = useState(false);

  // Product detail drawer (Unit Conversions + Suppliers)
  const [detailProduct, setDetailProduct] = useState<ProductDto | null>(null);
  const [detailUnits, setDetailUnits] = useState<UnitConversionDto[]>([]);
  const [detailSuppliers, setDetailSuppliers] = useState<
    Array<{
      supplierId: string;
      supplierName: string;
      supplierSku: string | null;
      lastUnitCostMinor: number | null;
      leadTimeDays: number | null;
      isPrimary: boolean;
    }>
  >([]);
  const [unitCode, setUnitCode] = useState('pack');
  const [factorToBase, setFactorToBase] = useState('12');
  const [unitBarcode, setUnitBarcode] = useState('');
  const [unitDefPurchase, setUnitDefPurchase] = useState(false);
  const [unitDefSale, setUnitDefSale] = useState(false);
  const [linkSupId, setLinkSupId] = useState('');
  const [linkSupSku, setLinkSupSku] = useState('');
  const [linkSupCostRupees, setLinkSupCostRupees] = useState('');
  const [linkSupLeadDays, setLinkSupLeadDays] = useState('');
  const [linkSupPrimary, setLinkSupPrimary] = useState(false);
  const [detailBusy, setDetailBusy] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      if (isOnline) {
        const [prodRes, catRes, supRes] = await Promise.all([
          api.listProducts({
            storeId: activeStoreId ?? undefined,
            limit: 200,
          }),
          api.listCategories(),
          api.listSuppliers().catch(() => ({ data: [] })),
        ]);
        const list = prodRes.data ?? [];
        setProducts(list);
        setCategories(catRes.data ?? []);
        const supList = supRes.data ?? [];
        setSuppliers(supList);
        if (supList[0]) {
          setLinkSupId((prev) => prev || supList[0]!.id);
        }
        await upsertCatalogSnapshot(list).catch(() => {});
      } else {
        throw new Error('Offline');
      }
    } catch (err) {
      const cached = await getCatalogSnapshot().catch(() => []);
      setProducts(cached);
      if (isOnline && err instanceof ApiClientError) {
        setErrorMsg(err.message);
      } else if (!isOnline) {
        setErrorMsg('Offline mode — showing cached product catalogue snapshot.');
      }
    } finally {
      setLoading(false);
    }
  }, [activeStoreId, isOnline]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return products.filter((p) => {
      if (categoryFilter !== 'ALL' && p.categoryId !== categoryFilter) return false;
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        p.sku.toLowerCase().includes(q) ||
        (p.barcode && p.barcode.toLowerCase().includes(q))
      );
    });
  }, [products, search, categoryFilter]);

  const openCreateModal = () => {
    setEditingProduct(null);
    setForm({
      ...EMPTY_FORM,
      categoryId: categories[0]?.id ?? '',
    });
    setFormError(null);
    setModalOpen(true);
  };

  const openEditModal = (product: ProductDto) => {
    setEditingProduct(product);
    setForm({
      categoryId: product.categoryId ?? '',
      name: product.name,
      sku: product.sku,
      barcode: product.barcode ?? '',
      baseUnit: product.baseUnit,
      costRupees: minorToRupeesInput(product.costPriceMinor),
      sellingRupees: minorToRupeesInput(product.sellingPriceMinor),
      taxRateBps: String(product.taxRateBps),
      reorderLevel: product.reorderLevel,
      allowFractional: product.allowFractional,
      trackExpiry: product.trackExpiry,
      active: product.active,
    });
    setFormError(null);
    setModalOpen(true);
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    setFormError(null);

    if (!form.name.trim() || !form.sku.trim()) {
      setFormError('Product name and SKU are required.');
      return;
    }

    let costPriceMinor: number;
    let sellingPriceMinor: number;
    try {
      costPriceMinor = parseRupeesToMinor(form.costRupees);
      sellingPriceMinor = parseRupeesToMinor(form.sellingRupees);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Invalid rupee price.');
      return;
    }

    const taxRateBps = Number(form.taxRateBps);
    if (!Number.isInteger(taxRateBps) || taxRateBps < 0 || taxRateBps > 10_000) {
      setFormError('Tax rate bps must be an integer between 0 and 10000.');
      return;
    }

    if (!/^\d+(\.\d{1,4})?$/.test(form.reorderLevel.trim())) {
      setFormError('Reorder level must be a non-negative decimal (up to 4 decimals).');
      return;
    }

    setSaving(true);
    try {
      if (editingProduct) {
        const patchPayload: Record<string, unknown> = {
          categoryId: form.categoryId || null,
          name: form.name.trim(),
          sku: form.sku.trim(),
          barcode: form.barcode.trim() || null,
          baseUnit: form.baseUnit,
          allowFractional: form.allowFractional,
          trackExpiry: form.trackExpiry,
          reorderLevel: form.reorderLevel.trim(),
          ...(editingProduct.version ? { expectedVersion: editingProduct.version } : {}),
        };
        if (isOwner) {
          patchPayload.costPriceMinor = costPriceMinor;
          patchPayload.sellingPriceMinor = sellingPriceMinor;
          patchPayload.taxRateBps = taxRateBps;
          patchPayload.active = form.active;
        }
        await api.updateProduct(editingProduct.id, patchPayload);
      } else {
        await api.createProduct({
          categoryId: form.categoryId || null,
          name: form.name.trim(),
          sku: form.sku.trim(),
          barcode: form.barcode.trim() || null,
          baseUnit: form.baseUnit,
          allowFractional: form.allowFractional,
          trackExpiry: form.trackExpiry,
          costPriceMinor,
          sellingPriceMinor,
          taxRateBps,
          reorderLevel: form.reorderLevel.trim(),
        });
      }
      setModalOpen(false);
      await loadData();
    } catch (err) {
      setFormError(
        err instanceof ApiClientError ? err.message : 'Unable to save product.',
      );
    } finally {
      setSaving(false);
    }
  };

  const openDetailDrawer = async (product: ProductDto) => {
    setDetailProduct(product);
    setDetailBusy(true);
    try {
      const full = await api.getProduct(product.id, activeStoreId ?? undefined);
      setDetailUnits(full.units ?? full.unitConversions ?? []);
      setDetailSuppliers(full.suppliers ?? []);
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? err.message : 'Unable to load product details.');
    } finally {
      setDetailBusy(false);
    }
  };

  const handleAddUnit = async (e: FormEvent) => {
    e.preventDefault();
    if (!detailProduct || !unitCode.trim() || !factorToBase.trim()) return;
    setDetailBusy(true);
    try {
      await api.addProductUnit(detailProduct.id, {
        unitCode: unitCode.trim(),
        factorToBase: factorToBase.trim(),
        barcode: unitBarcode.trim() || undefined,
        isDefaultPurchaseUnit: unitDefPurchase,
        isDefaultSaleUnit: unitDefSale,
      });
      setUnitBarcode('');
      const full = await api.getProduct(detailProduct.id, activeStoreId ?? undefined);
      setDetailUnits(full.units ?? full.unitConversions ?? []);
      await loadData();
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? err.message : 'Unable to add unit conversion.');
    } finally {
      setDetailBusy(false);
    }
  };

  const handleDeleteUnit = async (unitId: string) => {
    if (!detailProduct) return;
    setDetailBusy(true);
    try {
      await api.deleteProductUnit(detailProduct.id, unitId);
      const full = await api.getProduct(detailProduct.id, activeStoreId ?? undefined);
      setDetailUnits(full.units ?? full.unitConversions ?? []);
      await loadData();
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? err.message : 'Unable to delete unit.');
    } finally {
      setDetailBusy(false);
    }
  };

  const handleLinkSupplier = async (e: FormEvent) => {
    e.preventDefault();
    if (!detailProduct || !linkSupId) return;
    setDetailBusy(true);
    try {
      await api.linkProductSupplier(detailProduct.id, {
        supplierId: linkSupId,
        supplierSku: linkSupSku.trim() || undefined,
        lastUnitCostMinor: linkSupCostRupees.trim()
          ? parseRupeesToMinor(linkSupCostRupees)
          : undefined,
        leadTimeDays: linkSupLeadDays.trim() ? Number(linkSupLeadDays) : undefined,
        isPrimary: linkSupPrimary,
      });
      setLinkSupSku('');
      setLinkSupCostRupees('');
      setLinkSupLeadDays('');
      const full = await api.getProduct(detailProduct.id, activeStoreId ?? undefined);
      setDetailSuppliers(full.suppliers ?? []);
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? err.message : 'Unable to link supplier.');
    } finally {
      setDetailBusy(false);
    }
  };

  const handleSaveCategory = async (e: FormEvent) => {
    e.preventDefault();
    if (!catName.trim()) return;
    setSavingCat(true);
    try {
      if (editingCat) {
        await api.updateCategory(editingCat.id, { name: catName.trim(), active: catActive });
      } else {
        await api.createCategory({ name: catName.trim() });
      }
      setEditingCat(null);
      setCatName('');
      setCatActive(true);
      await loadData();
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? err.message : 'Unable to save category.');
    } finally {
      setSavingCat(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-heading text-2xl font-bold">Product Catalogue</h1>
          <p className="text-xs text-[#94A3B8]">
            Org-unique SKU &amp; barcode master with store stock and FEFO flags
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
          {canEdit && (
            <>
              <button
                type="button"
                disabled={!isOnline}
                onClick={() => {
                  setEditingCat(null);
                  setCatName('');
                  setCatActive(true);
                  setCatModalOpen(true);
                }}
                className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-[#334155] bg-[#1E293B] px-3.5 py-2 text-xs font-semibold text-[#F8FAFC] hover:bg-[#334155] disabled:opacity-50"
              >
                <Tag className="h-4 w-4" />
                Categories
              </button>
              <button
                type="button"
                disabled={!isOnline}
                onClick={openCreateModal}
                className="inline-flex min-h-11 items-center gap-1.5 rounded-lg bg-[#EF4444] px-4 py-2 text-xs font-bold text-black hover:opacity-90 disabled:opacity-50"
              >
                <Plus className="h-4 w-4" />
                Add Product
              </button>
            </>
          )}
        </div>
      </div>

      {errorMsg && (
        <div
          role="status"
          className="flex items-center gap-2 rounded-lg border border-amber-500/50 bg-amber-950/40 px-4 py-3 text-xs font-semibold text-amber-200"
        >
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <div className="relative flex-1 min-w-60">
          <label htmlFor="products-search" className="sr-only">
            Search products by name, SKU, or barcode
          </label>
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#94A3B8]" />
          <input
            id="products-search"
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search name, SKU, or barcode…"
            className="min-h-11 w-full rounded-lg border border-[#334155] bg-[#0E1223] pl-9 pr-3 py-2 text-sm text-[#F8FAFC] placeholder:text-[#64748B] focus:border-white focus:outline-none"
          />
        </div>

        <div>
          <label htmlFor="products-category-filter" className="sr-only">
            Filter by category
          </label>
          <select
            id="products-category-filter"
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value)}
            className="min-h-11 rounded-lg border border-[#334155] bg-[#0E1223] px-3 py-2 text-sm text-[#F8FAFC] focus:border-white focus:outline-none"
          >
            <option value="ALL">All Categories</option>
            {categories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </div>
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
      ) : filtered.length === 0 ? (
        <div className="rounded-xl border border-[#334155] bg-[#0E1223] p-10 text-center">
          <Package className="mx-auto h-8 w-8 text-[#94A3B8]" />
          <p className="mt-3 font-heading text-base font-semibold">No products found</p>
          <p className="mt-1 text-xs text-[#94A3B8]">
            {products.length === 0 ? 'Add your first SKU to begin selling.' : 'Try clearing your search filter.'}
          </p>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-[#334155] bg-[#0E1223]">
          <table className="w-full text-left text-xs tabular-nums">
            <thead>
              <tr className="border-b border-[#334155] bg-[#0F172A] text-[#94A3B8]">
                <th scope="col" className="px-4 py-3 font-semibold">SKU / Barcode</th>
                <th scope="col" className="px-4 py-3 font-semibold">Product</th>
                <th scope="col" className="px-4 py-3 font-semibold">Unit</th>
                <th scope="col" className="px-4 py-3 text-right font-semibold">Cost</th>
                <th scope="col" className="px-4 py-3 text-right font-semibold">Selling</th>
                <th scope="col" className="px-4 py-3 text-right font-semibold">Tax</th>
                <th scope="col" className="px-4 py-3 text-right font-semibold">On Hand</th>
                <th scope="col" className="px-4 py-3 font-semibold">Flags</th>
                {canEdit && <th scope="col" className="px-4 py-3 text-right font-semibold">Action</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1E293B]">
              {filtered.map((p) => {
                const onHand = Number(p.quantityOnHand ?? 0);
                const isLow = onHand <= Number(p.reorderLevel);
                return (
                  <tr key={p.id} className="hover:bg-[#0F172A]/60">
                    <td className="px-4 py-3">
                      <p className="font-mono font-semibold text-[#F8FAFC]">{p.sku}</p>
                      <p className="font-mono text-[11px] text-[#94A3B8]">{p.barcode ?? '—'}</p>
                    </td>
                    <td className="px-4 py-3">
                      <p className="font-semibold text-[#F8FAFC]">{p.name}</p>
                      <p className="text-[11px] text-[#94A3B8]">{p.categoryName ?? 'Uncategorized'}</p>
                    </td>
                    <td className="px-4 py-3">{p.baseUnit}</td>
                    <td className="px-4 py-3 text-right">{formatINR(p.costPriceMinor)}</td>
                    <td className="px-4 py-3 text-right font-semibold text-[#F8FAFC]">
                      {formatINR(p.sellingPriceMinor)}
                    </td>
                    <td className="px-4 py-3 text-right">{(p.taxRateBps / 100).toFixed(1)}%</td>
                    <td className="px-4 py-3 text-right">
                      <span
                        className={`rounded px-2 py-0.5 font-semibold ${
                          isLow ? 'bg-amber-950/70 text-amber-300' : 'bg-emerald-950/50 text-emerald-300'
                        }`}
                      >
                        {formatQty(p.quantityOnHand ?? '0', p.baseUnit)}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex flex-wrap gap-1">
                        {p.trackExpiry && (
                          <span className="rounded bg-amber-950/70 px-1.5 py-0.5 text-[10px] font-bold text-amber-300">
                            FEFO
                          </span>
                        )}
                        {p.allowFractional && (
                          <span className="rounded bg-[#1E293B] px-1.5 py-0.5 text-[10px] font-semibold text-[#94A3B8]">
                            LOOSE
                          </span>
                        )}
                        {!p.active && (
                          <span className="rounded bg-red-950/70 px-1.5 py-0.5 text-[10px] font-bold text-red-300">
                            INACTIVE
                          </span>
                        )}
                      </div>
                    </td>
                    {canEdit && (
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex gap-1.5">
                          <button
                            type="button"
                            disabled={!isOnline}
                            onClick={() => void openDetailDrawer(p)}
                            className="inline-flex min-h-11 items-center gap-1 rounded-lg border border-[#334155] bg-[#1E293B] px-2.5 py-1.5 text-xs font-semibold text-[#F8FAFC] hover:bg-[#334155] disabled:opacity-50"
                          >
                            <Ruler className="h-3.5 w-3.5" />
                            Units/Suppliers
                          </button>
                          <button
                            type="button"
                            disabled={!isOnline}
                            onClick={() => openEditModal(p)}
                            aria-label={`Edit ${p.name}`}
                            className="inline-flex min-h-11 items-center gap-1 rounded-lg border border-[#334155] bg-[#1E293B] px-3 py-1.5 text-xs font-semibold text-[#F8FAFC] hover:bg-[#334155] disabled:opacity-50"
                          >
                            <Edit3 className="h-3.5 w-3.5" />
                            Edit
                          </button>
                        </div>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {modalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="product-modal-title"
        >
          <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-xl border border-[#334155] bg-[#0E1223] p-5 text-[#F8FAFC] shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#334155] pb-3">
              <h2 id="product-modal-title" className="font-heading text-lg font-bold">
                {editingProduct ? 'Edit Product' : 'Create Product'}
              </h2>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                aria-label="Close product modal"
                className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-[#334155] bg-[#1E293B] hover:bg-[#334155]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={(e) => void handleSave(e)} className="mt-4 space-y-3.5">
              <div>
                <label htmlFor="prod-name" className="block text-xs font-semibold text-[#94A3B8]">
                  Product Name
                </label>
                <input
                  id="prod-name"
                  type="text"
                  required
                  value={form.name}
                  onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="prod-sku" className="block text-xs font-semibold text-[#94A3B8]">
                    SKU
                  </label>
                  <input
                    id="prod-sku"
                    type="text"
                    required
                    value={form.sku}
                    onChange={(e) => setForm((f) => ({ ...f, sku: e.target.value }))}
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 font-mono text-sm text-[#F8FAFC]"
                  />
                </div>
                <div>
                  <label htmlFor="prod-barcode" className="block text-xs font-semibold text-[#94A3B8]">
                    Barcode (optional)
                  </label>
                  <input
                    id="prod-barcode"
                    type="text"
                    value={form.barcode}
                    onChange={(e) => setForm((f) => ({ ...f, barcode: e.target.value }))}
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 font-mono text-sm text-[#F8FAFC]"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="prod-cat" className="block text-xs font-semibold text-[#94A3B8]">
                    Category
                  </label>
                  <select
                    id="prod-cat"
                    value={form.categoryId}
                    onChange={(e) => setForm((f) => ({ ...f, categoryId: e.target.value }))}
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
                  >
                    <option value="">Uncategorized</option>
                    {categories.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="prod-unit" className="block text-xs font-semibold text-[#94A3B8]">
                    Base Unit
                  </label>
                  <select
                    id="prod-unit"
                    value={form.baseUnit}
                    onChange={(e) => setForm((f) => ({ ...f, baseUnit: e.target.value as BaseUnit }))}
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
                  >
                    {BASE_UNIT_ENUM.map((u) => (
                      <option key={u} value={u}>
                        {u}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <div>
                  <label htmlFor="prod-cost" className="block text-xs font-semibold text-[#94A3B8]">
                    Cost (₹)
                  </label>
                  <input
                    id="prod-cost"
                    type="text"
                    inputMode="decimal"
                    disabled={Boolean(editingProduct && !isOwner)}
                    value={form.costRupees}
                    onChange={(e) => setForm((f) => ({ ...f, costRupees: e.target.value }))}
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC] tabular-nums disabled:opacity-50"
                  />
                </div>
                <div>
                  <label htmlFor="prod-sell" className="block text-xs font-semibold text-[#94A3B8]">
                    Selling (₹)
                  </label>
                  <input
                    id="prod-sell"
                    type="text"
                    inputMode="decimal"
                    disabled={Boolean(editingProduct && !isOwner)}
                    value={form.sellingRupees}
                    onChange={(e) => setForm((f) => ({ ...f, sellingRupees: e.target.value }))}
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC] tabular-nums disabled:opacity-50"
                  />
                </div>
                <div>
                  <label htmlFor="prod-tax" className="block text-xs font-semibold text-[#94A3B8]">
                    Tax (bps)
                  </label>
                  <input
                    id="prod-tax"
                    type="number"
                    min={0}
                    max={10000}
                    disabled={Boolean(editingProduct && !isOwner)}
                    value={form.taxRateBps}
                    onChange={(e) => setForm((f) => ({ ...f, taxRateBps: e.target.value }))}
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC] tabular-nums disabled:opacity-50"
                  />
                </div>
                <div>
                  <label htmlFor="prod-reorder" className="block text-xs font-semibold text-[#94A3B8]">
                    Reorder Lvl
                  </label>
                  <input
                    id="prod-reorder"
                    type="text"
                    inputMode="decimal"
                    value={form.reorderLevel}
                    onChange={(e) => setForm((f) => ({ ...f, reorderLevel: e.target.value }))}
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC] tabular-nums"
                  />
                </div>
              </div>

              <div className="flex flex-wrap gap-4 pt-1 text-xs">
                <label className="inline-flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={form.allowFractional}
                    onChange={(e) => setForm((f) => ({ ...f, allowFractional: e.target.checked }))}
                    className="h-4 w-4 accent-[#EF4444]"
                  />
                  <span>Allow fractional qty (loose items)</span>
                </label>
                <label className="inline-flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={form.trackExpiry}
                    onChange={(e) => setForm((f) => ({ ...f, trackExpiry: e.target.checked }))}
                    className="h-4 w-4 accent-[#EF4444]"
                  />
                  <span>Track expiry (FEFO batches)</span>
                </label>
                {editingProduct && isOwner && (
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={form.active}
                      onChange={(e) => setForm((f) => ({ ...f, active: e.target.checked }))}
                      className="h-4 w-4 accent-[#EF4444]"
                    />
                    <span>Active</span>
                  </label>
                )}
              </div>

              {formError && (
                <p role="alert" className="text-xs font-semibold text-[#EF4444]">
                  {formError}
                </p>
              )}

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  className="min-h-11 rounded-lg border border-[#334155] bg-[#1E293B] px-4 py-2 text-xs font-semibold text-[#F8FAFC]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="inline-flex min-h-11 items-center gap-1.5 rounded-lg bg-[#EF4444] px-4 py-2 text-xs font-bold text-black hover:opacity-90 disabled:opacity-50"
                >
                  <CheckCircle2 className="h-4 w-4" />
                  {saving ? 'Saving…' : 'Save Product'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {catModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="cat-modal-title"
        >
          <div className="max-h-[90vh] w-full max-w-md overflow-y-auto rounded-xl border border-[#334155] bg-[#0E1223] p-5 text-[#F8FAFC] space-y-4">
            <div className="flex items-center justify-between border-b border-[#334155] pb-3">
              <h2 id="cat-modal-title" className="font-heading text-lg font-bold">
                Product Categories
              </h2>
              <button
                type="button"
                onClick={() => setCatModalOpen(false)}
                aria-label="Close categories modal"
                className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-[#334155] bg-[#1E293B]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={(e) => void handleSaveCategory(e)} className="space-y-3">
              <div>
                <label htmlFor="cat-name" className="block text-xs font-semibold text-[#94A3B8]">
                  {editingCat ? `Edit Category (${editingCat.name})` : 'New Category Name'}
                </label>
                <div className="mt-1 flex gap-2">
                  <input
                    id="cat-name"
                    type="text"
                    required
                    value={catName}
                    onChange={(e) => setCatName(e.target.value)}
                    placeholder="e.g., Snacks & Biscuits"
                    className="min-h-11 flex-1 rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
                  />
                  <button
                    type="submit"
                    disabled={savingCat}
                    className="min-h-11 rounded-lg bg-[#EF4444] px-4 py-2 text-xs font-bold text-black disabled:opacity-50"
                  >
                    {editingCat ? 'Update' : 'Add'}
                  </button>
                </div>
              </div>
              {editingCat && (
                <div className="flex items-center justify-between text-xs">
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={catActive}
                      onChange={(e) => setCatActive(e.target.checked)}
                      className="h-4 w-4 accent-[#EF4444]"
                    />
                    <span>Active</span>
                  </label>
                  <button
                    type="button"
                    onClick={() => {
                      setEditingCat(null);
                      setCatName('');
                    }}
                    className="text-[#94A3B8] underline"
                  >
                    Cancel edit
                  </button>
                </div>
              )}
            </form>

            <div className="space-y-2 border-t border-[#334155] pt-3">
              {categories.map((c) => (
                <div
                  key={c.id}
                  className="flex items-center justify-between rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-xs"
                >
                  <div>
                    <p className="font-semibold text-[#F8FAFC]">{c.name}</p>
                    <p className="font-mono text-[11px] text-[#94A3B8]">{c.slug}</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setEditingCat(c);
                      setCatName(c.name);
                      setCatActive(c.active ?? true);
                    }}
                    className="min-h-9 rounded-lg border border-[#334155] bg-[#1E293B] px-2.5 py-1 font-semibold"
                  >
                    Edit
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {detailProduct && (
        <div
          className="fixed inset-0 z-50 flex justify-end bg-black/70 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="prod-detail-title"
        >
          <div className="flex h-full w-full max-w-xl flex-col border-l border-[#334155] bg-[#020617] text-[#F8FAFC]">
            <div className="flex items-center justify-between border-b border-[#334155] bg-[#0E1223] px-5 py-4">
              <div>
                <h2 id="prod-detail-title" className="font-heading text-lg font-bold">
                  {detailProduct.name}
                </h2>
                <p className="text-xs text-[#94A3B8]">
                  Base unit: {detailProduct.baseUnit} · SKU {detailProduct.sku}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setDetailProduct(null)}
                aria-label="Close product detail drawer"
                className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-[#334155] bg-[#1E293B]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-6">
              <section className="space-y-3">
                <h3 className="font-heading text-sm font-bold">Unit Conversions</h3>
                <div className="space-y-2">
                  {detailUnits.length === 0 ? (
                    <p className="text-xs text-[#94A3B8]">
                      Only base unit ({detailProduct.baseUnit}) configured.
                    </p>
                  ) : (
                    detailUnits.map((u) => (
                      <div
                        key={u.id}
                        className="flex items-center justify-between rounded-lg border border-[#334155] bg-[#0E1223] px-3 py-2 text-xs"
                      >
                        <div>
                          <p className="font-bold">
                            1 {u.unitCode} = {u.factorToBase} {detailProduct.baseUnit}
                          </p>
                          <p className="font-mono text-[11px] text-[#94A3B8]">
                            Barcode: {u.barcode ?? '—'}
                            {u.isDefaultPurchaseUnit ? ' · Default Purchase' : ''}
                            {u.isDefaultSaleUnit ? ' · Default Sale' : ''}
                          </p>
                        </div>
                        <button
                          type="button"
                          disabled={detailBusy}
                          onClick={() => void handleDeleteUnit(u.id)}
                          aria-label={`Delete unit ${u.unitCode}`}
                          className="inline-flex min-h-9 items-center gap-1 rounded border border-red-500/40 bg-red-950/40 px-2.5 py-1 text-xs text-red-200"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))
                  )}
                </div>

                <form
                  onSubmit={(e) => void handleAddUnit(e)}
                  className="rounded-xl border border-[#334155] bg-[#0E1223] p-3.5 space-y-2.5"
                >
                  <p className="text-xs font-semibold text-[#94A3B8]">Add Unit Conversion</p>
                  <div className="grid grid-cols-3 gap-2">
                    <input
                      type="text"
                      required
                      placeholder="unitCode (pack)"
                      value={unitCode}
                      onChange={(e) => setUnitCode(e.target.value)}
                      className="min-h-11 rounded border border-[#334155] bg-[#020617] px-2.5 text-xs text-[#F8FAFC]"
                    />
                    <input
                      type="text"
                      required
                      inputMode="decimal"
                      placeholder="factorToBase"
                      value={factorToBase}
                      onChange={(e) => setFactorToBase(e.target.value)}
                      className="min-h-11 rounded border border-[#334155] bg-[#020617] px-2.5 text-xs text-[#F8FAFC]"
                    />
                    <input
                      type="text"
                      placeholder="Barcode (opt)"
                      value={unitBarcode}
                      onChange={(e) => setUnitBarcode(e.target.value)}
                      className="min-h-11 rounded border border-[#334155] bg-[#020617] px-2.5 font-mono text-xs text-[#F8FAFC]"
                    />
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex gap-3">
                      <label className="inline-flex items-center gap-1.5 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={unitDefPurchase}
                          onChange={(e) => setUnitDefPurchase(e.target.checked)}
                          className="h-4 w-4 accent-[#EF4444]"
                        />
                        <span>Default Purchase</span>
                      </label>
                      <label className="inline-flex items-center gap-1.5 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={unitDefSale}
                          onChange={(e) => setUnitDefSale(e.target.checked)}
                          className="h-4 w-4 accent-[#EF4444]"
                        />
                        <span>Default Sale</span>
                      </label>
                    </div>
                    <button
                      type="submit"
                      disabled={detailBusy}
                      className="min-h-11 rounded-lg bg-[#EF4444] px-3.5 py-1.5 text-xs font-bold text-black disabled:opacity-50"
                    >
                      Add Unit
                    </button>
                  </div>
                </form>
              </section>

              <section className="space-y-3 border-t border-[#334155] pt-4">
                <h3 className="font-heading text-sm font-bold">Linked Suppliers</h3>
                <div className="space-y-2">
                  {detailSuppliers.length === 0 ? (
                    <p className="text-xs text-[#94A3B8]">No suppliers linked yet.</p>
                  ) : (
                    detailSuppliers.map((ls) => (
                      <div
                        key={ls.supplierId}
                        className="flex items-center justify-between rounded-lg border border-[#334155] bg-[#0E1223] px-3 py-2 text-xs"
                      >
                        <div>
                          <p className="font-bold">
                            {ls.supplierName} {ls.isPrimary ? '· PRIMARY' : ''}
                          </p>
                          <p className="text-[#94A3B8]">
                            SKU: {ls.supplierSku ?? '—'} · Lead: {ls.leadTimeDays ?? '—'}d
                          </p>
                        </div>
                        <span className="font-semibold tabular-nums">
                          {ls.lastUnitCostMinor !== null ? formatINR(ls.lastUnitCostMinor) : '—'}
                        </span>
                      </div>
                    ))
                  )}
                </div>

                {suppliers.length > 0 && (
                  <form
                    onSubmit={(e) => void handleLinkSupplier(e)}
                    className="rounded-xl border border-[#334155] bg-[#0E1223] p-3.5 space-y-2.5"
                  >
                    <p className="text-xs font-semibold text-[#94A3B8]">Link / Update Supplier</p>
                    <div className="grid grid-cols-2 gap-2">
                      <select
                        value={linkSupId}
                        onChange={(e) => setLinkSupId(e.target.value)}
                        className="min-h-11 rounded border border-[#334155] bg-[#020617] px-2 text-xs text-[#F8FAFC]"
                      >
                        {suppliers.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name}
                          </option>
                        ))}
                      </select>
                      <input
                        type="text"
                        placeholder="Supplier SKU (opt)"
                        value={linkSupSku}
                        onChange={(e) => setLinkSupSku(e.target.value)}
                        className="min-h-11 rounded border border-[#334155] bg-[#020617] px-2.5 font-mono text-xs text-[#F8FAFC]"
                      />
                      <input
                        type="text"
                        inputMode="decimal"
                        placeholder="Last cost ₹ (opt)"
                        value={linkSupCostRupees}
                        onChange={(e) => setLinkSupCostRupees(e.target.value)}
                        className="min-h-11 rounded border border-[#334155] bg-[#020617] px-2.5 text-xs text-[#F8FAFC]"
                      />
                      <input
                        type="number"
                        min={0}
                        placeholder="Lead days (opt)"
                        value={linkSupLeadDays}
                        onChange={(e) => setLinkSupLeadDays(e.target.value)}
                        className="min-h-11 rounded border border-[#334155] bg-[#020617] px-2.5 text-xs text-[#F8FAFC]"
                      />
                    </div>
                    <div className="flex items-center justify-between text-xs">
                      <label className="inline-flex items-center gap-1.5 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={linkSupPrimary}
                          onChange={(e) => setLinkSupPrimary(e.target.checked)}
                          className="h-4 w-4 accent-[#EF4444]"
                        />
                        <span>Primary Supplier</span>
                      </label>
                      <button
                        type="submit"
                        disabled={detailBusy}
                        className="min-h-11 rounded-lg bg-[#EF4444] px-3.5 py-1.5 text-xs font-bold text-black disabled:opacity-50"
                      >
                        Link Supplier
                      </button>
                    </div>
                  </form>
                )}
              </section>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
