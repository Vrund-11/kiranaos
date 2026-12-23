import type { PaymentMethod } from '@kiranaos/contracts';
import {
  AlertTriangle,
  Archive,
  Barcode,
  CheckCircle2,
  History,
  Minus,
  Plus,
  RotateCcw,
  Search,
  ShieldAlert,
  ShoppingCart,
  Trash2,
  UserPlus,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { ReceiptModal } from '../components/ReceiptModal.js';
import { api, ApiClientError, isNetworkError } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { calculatePosEstimate, formatINR, formatQty, parseRupeesToMinor } from '../lib/format.js';
import {
  computePendingDeductionsByProduct,
  getCatalogSnapshot,
  getCustomersSnapshot,
  getStoreStockSnapshot,
  listLocalReceipts,
  saveLocalReceipt,
  upsertCatalogSnapshot,
  upsertCustomersSnapshot,
  upsertStockSnapshot,
} from '../lib/offline-db.js';
import { useSync } from '../lib/sync-engine.js';
import type {
  CustomerDto,
  LocalReceiptRecord,
  ProductDto,
  SaleDto,
  StockBalanceDto,
} from '../lib/types.js';

interface CartLine {
  product: ProductDto;
  inputUnit: string;
  factorToBase: string;
  inputQuantity: string;
  discountRupees: string;
}

const PAYMENT_MODES: PaymentMethod[] = ['CASH', 'CREDIT', 'DIGITAL_MOCK', 'SPLIT'];

function playScanBeep(enabled: boolean): void {
  if (!enabled || typeof window === 'undefined') return;
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = 1040;
    gain.gain.value = 0.04;
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.06);
  } catch {
    // Ignore audio context block
  }
}

export default function PosPage() {
  const { activeStoreId, activeStore, organisation, hasRole } = useAuth();
  const { isOnline, commands, enqueueSaleCommand } = useSync();
  const canVoidSale = hasRole('OWNER', 'MANAGER');
  const canDiscountOrOverride = hasRole('OWNER', 'MANAGER');
  const canCreateCustomer = hasRole('OWNER', 'MANAGER', 'CASHIER');

  const [products, setProducts] = useState<ProductDto[]>([]);
  const [stockMap, setStockMap] = useState<Map<string, StockBalanceDto>>(new Map());
  const [customers, setCustomers] = useState<CustomerDto[]>([]);
  const [search, setSearch] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<string>('ALL');
  const [cart, setCart] = useState<CartLine[]>([]);
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('CASH');
  const [customerId, setCustomerId] = useState<string>('');
  const [splitPaidRupees, setSplitPaidRupees] = useState<string>('');
  const [overrideReason, setOverrideReason] = useState<string>('');
  const [beepEnabled, setBeepEnabled] = useState(true);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [statusBanner, setStatusBanner] = useState<{
    tone: 'error' | 'info' | 'success';
    text: string;
  } | null>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState('');
  const [activeReceipt, setActiveReceipt] = useState<LocalReceiptRecord | null>(null);
  const [showRecentSales, setShowRecentSales] = useState(false);
  const [recentSales, setRecentSales] = useState<SaleDto[]>([]);
  const [voidTarget, setVoidTarget] = useState<SaleDto | null>(null);
  const [voidReason, setVoidReason] = useState('');
  const [voiding, setVoiding] = useState(false);

  // Offline receipts vault drawer
  const [vaultOpen, setVaultOpen] = useState(false);
  const [localReceipts, setLocalReceipts] = useState<LocalReceiptRecord[]>([]);

  // Inline customer creation modal
  const [newCustOpen, setNewCustOpen] = useState(false);
  const [newCustName, setNewCustName] = useState('');
  const [newCustPhone, setNewCustPhone] = useState('');
  const [newCustLimitRupees, setNewCustLimitRupees] = useState(() =>
    canDiscountOrOverride ? '2000.00' : '0.00',
  );
  const [creatingCust, setCreatingCust] = useState(false);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const customerSelectRef = useRef<HTMLSelectElement | null>(null);
  const lastQtyInputRef = useRef<HTMLInputElement | null>(null);
  const lastKeyTimeRef = useRef<number>(0);
  const rapidKeyStreakRef = useRef<number>(0);

  const taxMode = organisation?.taxMode ?? 'INCLUSIVE';

  // Load products, stock, customers from online API with IndexedDB fallback
  const loadPosData = useCallback(async () => {
    if (!activeStoreId) return;
    setLoading(true);
    try {
      if (isOnline) {
        const [prodRes, custRes] = await Promise.all([
          api.listProducts({ storeId: activeStoreId, active: 'true', limit: 200 }),
          api.listCustomers(),
        ]);
        const prodList = prodRes.data ?? [];
        const custList = custRes.data ?? [];
        setProducts(prodList);
        setCustomers(custList);

        const nextStockMap = new Map<string, StockBalanceDto>();
        const snapshots: StockBalanceDto[] = [];
        for (const p of prodList) {
          if (p.quantityOnHand !== undefined) {
            const bal: StockBalanceDto = {
              storeId: activeStoreId,
              productId: p.id,
              quantityOnHand: p.quantityOnHand,
              quantityReserved: p.quantityReserved ?? '0.0000',
              version: 1,
            };
            nextStockMap.set(p.id, bal);
            snapshots.push(bal);
          }
        }
        setStockMap(nextStockMap);

        await Promise.all([
          upsertCatalogSnapshot(prodList),
          upsertCustomersSnapshot(custList),
          upsertStockSnapshot(snapshots),
        ]).catch(() => {});
      } else {
        throw new Error('Offline mode');
      }
    } catch {
      const [offlineProds, offlineStock, offlineCustomers] = await Promise.all([
        getCatalogSnapshot().catch(() => []),
        getStoreStockSnapshot(activeStoreId).catch(() => []),
        getCustomersSnapshot().catch(() => []),
      ]);
      setProducts(offlineProds);
      setCustomers(offlineCustomers);
      setStockMap(new Map(offlineStock.map((s) => [s.productId, s])));
    } finally {
      setLoading(false);
    }
  }, [activeStoreId, isOnline]);

  useEffect(() => {
    void loadPosData();
  }, [loadPosData]);

  useEffect(() => {
    searchInputRef.current?.focus();
  }, [activeStoreId]);

  const pendingDeductions = useMemo(() => {
    if (!activeStoreId) return new Map<string, number>();
    const productsById = new Map(products.map((p) => [p.id, p]));
    return computePendingDeductionsByProduct(commands, activeStoreId, productsById);
  }, [commands, activeStoreId, products]);

  const loadRecentSales = useCallback(async () => {
    if (!activeStoreId || !isOnline) return;
    try {
      const res = await api.listSales({ storeId: activeStoreId, limit: 20 });
      setRecentSales(res.data ?? []);
    } catch {
      // Ignore transient load error
    }
  }, [activeStoreId, isOnline]);

  useEffect(() => {
    if (showRecentSales) {
      void loadRecentSales();
    }
  }, [showRecentSales, loadRecentSales]);

  const handleVoidSaleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!voidTarget || voidReason.trim().length < 3) return;
    setVoiding(true);
    setStatusBanner(null);
    try {
      await api.voidSale(voidTarget.saleId, voidReason.trim());
      setStatusBanner({
        tone: 'success',
        text: `Voided sale ${voidTarget.receiptNumber} and restored stock.`,
      });
      setVoidTarget(null);
      setVoidReason('');
      await Promise.all([loadRecentSales(), loadPosData()]);
    } catch (err) {
      setStatusBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Unable to void sale.',
      });
    } finally {
      setVoiding(false);
    }
  };

  const getEstimatedAvailable = useCallback(
    (product: ProductDto): number => {
      const bal = stockMap.get(product.id);
      const raw = Number(bal?.quantityOnHand ?? product.quantityOnHand ?? 0);
      const reserved = Number(bal?.quantityReserved ?? product.quantityReserved ?? 0);
      const pending = pendingDeductions.get(product.id) ?? 0;
      return Math.max(0, raw - reserved - pending);
    },
    [stockMap, pendingDeductions],
  );

  const addProductToCart = useCallback(
    (product: ProductDto, unitCodeOverride?: string) => {
      const defaultUnit =
        unitCodeOverride ??
        product.unitConversions?.find((u) => u.isDefaultSaleUnit)?.unitCode ??
        product.baseUnit;
      const factor =
        defaultUnit === product.baseUnit
          ? '1.000000'
          : (product.unitConversions?.find((u) => u.unitCode === defaultUnit)?.factorToBase ??
            '1.000000');

      setCart((prev) => {
        const existingIdx = prev.findIndex(
          (l) => l.product.id === product.id && l.inputUnit === defaultUnit,
        );
        if (existingIdx >= 0) {
          const updated = [...prev];
          const existing = updated[existingIdx]!;
          const nextQty = Number(existing.inputQuantity) + 1;
          updated[existingIdx] = {
            ...existing,
            inputQuantity: String(nextQty),
          };
          setLiveAnnouncement(`Added ${product.name}, qty ${nextQty}`);
          return updated;
        }
        setLiveAnnouncement(`Added ${product.name}, qty 1`);
        return [
          ...prev,
          {
            product,
            inputUnit: defaultUnit,
            factorToBase: factor,
            inputQuantity: '1',
            discountRupees: '0',
          },
        ];
      });
      playScanBeep(beepEnabled);
      setStatusBanner(null);
    },
    [beepEnabled],
  );

  const updateCartLineQty = (index: number, delta: number) => {
    setCart((prev) => {
      const line = prev[index];
      if (!line) return prev;
      const step = line.product.allowFractional ? 0.5 : 1;
      const current = Number(line.inputQuantity) || 0;
      const next = Math.round((current + delta * step) * 1000) / 1000;
      if (next <= 0) {
        return prev.filter((_, i) => i !== index);
      }
      const copy = [...prev];
      copy[index] = { ...line, inputQuantity: String(next) };
      return copy;
    });
  };

  const setCartLineExactQty = (index: number, qtyStr: string) => {
    setCart((prev) => {
      const line = prev[index];
      if (!line) return prev;
      const copy = [...prev];
      copy[index] = { ...line, inputQuantity: qtyStr };
      return copy;
    });
  };

  const changeCartLineUnit = (index: number, nextUnit: string) => {
    setCart((prev) => {
      const line = prev[index];
      if (!line) return prev;
      const factor =
        nextUnit === line.product.baseUnit
          ? '1.000000'
          : (line.product.unitConversions?.find((u) => u.unitCode === nextUnit)?.factorToBase ??
            '1.000000');
      const copy = [...prev];
      copy[index] = { ...line, inputUnit: nextUnit, factorToBase: factor };
      return copy;
    });
  };

  const setCartLineDiscount = (index: number, discountRupees: string) => {
    setCart((prev) => {
      const line = prev[index];
      if (!line) return prev;
      const copy = [...prev];
      copy[index] = { ...line, discountRupees };
      return copy;
    });
  };

  const handleInlineCreateCustomer = async (e: FormEvent) => {
    e.preventDefault();
    if (!newCustName.trim()) return;
    let creditLimitMinor = 0;
    if (canDiscountOrOverride) {
      try {
        creditLimitMinor = parseRupeesToMinor(newCustLimitRupees);
      } catch (err) {
        setStatusBanner({
          tone: 'error',
          text: err instanceof Error ? err.message : 'Invalid credit limit.',
        });
        return;
      }
    }
    setCreatingCust(true);
    try {
      const created = await api.createCustomer({
        name: newCustName.trim(),
        phone: newCustPhone.trim() || undefined,
        creditLimitMinor,
      });
      setCustomers((prev) => [created, ...prev]);
      setCustomerId(created.id);
      setNewCustOpen(false);
      setNewCustName('');
      setNewCustPhone('');
      setStatusBanner({ tone: 'success', text: `Created customer ${created.name}.` });
    } catch (err) {
      setStatusBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Unable to create customer.',
      });
    } finally {
      setCreatingCust(false);
    }
  };

  const estimate = useMemo(() => {
    try {
      const validLines = cart.filter((l) => /^\d+(\.\d{1,4})?$/.test(l.inputQuantity) && Number(l.inputQuantity) > 0);
      if (validLines.length !== cart.length) {
        return {
          subtotalMinor: 0,
          discountMinor: 0,
          taxMinor: 0,
          totalAmountMinor: 0,
          lines: [],
          error: 'Enter valid positive quantities for all cart lines.',
        };
      }
      const res = calculatePosEstimate(
        cart.map((l) => ({
          unitPriceMinor: l.product.sellingPriceMinor,
          taxRateBps: l.product.taxRateBps,
          inputQuantity: l.inputQuantity,
          factorToBase: l.factorToBase,
          allowFractional: l.product.allowFractional,
          discountMinor: canDiscountOrOverride && l.discountRupees.trim()
            ? parseRupeesToMinor(l.discountRupees)
            : 0,
        })),
        taxMode,
      );
      return { ...res, error: null as string | null };
    } catch (err) {
      return {
        subtotalMinor: 0,
        discountMinor: 0,
        taxMinor: 0,
        totalAmountMinor: 0,
        lines: [],
        error: err instanceof Error ? err.message : 'Invalid quantity conversion',
      };
    }
  }, [cart, taxMode, canDiscountOrOverride]);

  const handleCompleteSale = useCallback(async () => {
    if (!activeStoreId || !activeStore) {
      setStatusBanner({ tone: 'error', text: 'Select an active store first.' });
      return;
    }
    if (cart.length === 0) {
      setStatusBanner({ tone: 'error', text: 'Cart is empty. Scan a barcode or pick a product.' });
      return;
    }
    if (estimate.error) {
      setStatusBanner({ tone: 'error', text: estimate.error });
      return;
    }
    if ((paymentMethod === 'CREDIT' || paymentMethod === 'SPLIT') && !customerId) {
      setStatusBanner({
        tone: 'error',
        text: 'Select a customer account for CREDIT or SPLIT payment.',
      });
      return;
    }

    let amountPaidMinor = estimate.totalAmountMinor;
    if (paymentMethod === 'CREDIT') {
      amountPaidMinor = 0;
    } else if (paymentMethod === 'SPLIT') {
      try {
        amountPaidMinor = splitPaidRupees.trim()
          ? parseRupeesToMinor(splitPaidRupees)
          : Math.floor(estimate.totalAmountMinor / 2);
      } catch (err) {
        setStatusBanner({
          tone: 'error',
          text: err instanceof Error ? err.message : 'Invalid split payment amount.',
        });
        return;
      }
      if (amountPaidMinor > estimate.totalAmountMinor) {
        setStatusBanner({
          tone: 'error',
          text: 'Split cash paid cannot exceed receipt total.',
        });
        return;
      }
    }

    const itemsPayload = cart.map((l) => ({
      productId: l.product.id,
      inputUnit: l.inputUnit,
      inputQuantity: l.inputQuantity,
      discountMinor:
        canDiscountOrOverride && l.discountRupees.trim()
          ? parseRupeesToMinor(l.discountRupees)
          : 0,
    }));

    const selectedCustomer = customers.find((c) => c.id === customerId) ?? null;

    setSubmitting(true);
    setStatusBanner(null);

    const queueOfflineSale = async (offlineReason?: string) => {
      const cmd = await enqueueSaleCommand({
        customerId: customerId || null,
        paymentMethod,
        amountPaidMinor,
        ...(canDiscountOrOverride && overrideReason.trim().length >= 3
          ? { overrideReason: overrideReason.trim() }
          : {}),
        items: itemsPayload,
      });

      const localReceipt: LocalReceiptRecord = {
        localRef: cmd.commandId,
        commandId: cmd.commandId,
        storeId: activeStoreId,
        storeName: activeStore.name,
        receiptNumber: null,
        syncState: 'PENDING_SYNC',
        currency: organisation?.currency ?? 'INR',
        taxMode,
        paymentMethod,
        subtotalMinor: estimate.subtotalMinor,
        taxMinor: estimate.taxMinor,
        totalAmountMinor: estimate.totalAmountMinor,
        amountPaidMinor,
        amountCreditMinor: Math.max(0, estimate.totalAmountMinor - amountPaidMinor),
        customerName: selectedCustomer?.name ?? null,
        items: cart.map((l, idx) => ({
          productId: l.product.id,
          name: l.product.name,
          inputUnit: l.inputUnit,
          inputQuantity: l.inputQuantity,
          unitPriceMinor: l.product.sellingPriceMinor,
          taxMinor: estimate.lines[idx]?.taxMinor ?? 0,
          lineTotalMinor: estimate.lines[idx]?.lineTotalMinor ?? 0,
        })),
        createdAt: cmd.clientCreatedAt,
      };
      await saveLocalReceipt(localReceipt);

      setCart([]);
      setSplitPaidRupees('');
      setActiveReceipt(localReceipt);
      setStatusBanner({
        tone: 'info',
        text: offlineReason
          ? `${offlineReason} Saved offline as ${cmd.commandId}.`
          : `Queued offline sale ${cmd.commandId}. Will auto-sync on reconnect.`,
      });
      setLiveAnnouncement(`Sale queued offline as ${cmd.commandId}`);
      searchInputRef.current?.focus();
    };

    try {
      if (!isOnline) {
        await queueOfflineSale();
        return;
      }

      const sale = await api.createSale({
        storeId: activeStoreId,
        customerId: customerId || null,
        paymentMethod,
        amountPaidMinor,
        ...(canDiscountOrOverride && overrideReason.trim().length >= 3
          ? { overrideReason: overrideReason.trim() }
          : {}),
        items: itemsPayload,
      });

      const receipt: LocalReceiptRecord = {
        localRef: sale.saleId,
        commandId: null,
        storeId: activeStoreId,
        storeName: activeStore.name,
        receiptNumber: sale.receiptNumber,
        syncState: 'SYNCED',
        currency: sale.currency,
        taxMode: sale.taxMode,
        paymentMethod,
        subtotalMinor: sale.subtotalMinor,
        taxMinor: sale.taxMinor,
        totalAmountMinor: sale.totalAmountMinor,
        amountPaidMinor: sale.amountPaidMinor,
        amountCreditMinor: sale.amountCreditMinor,
        customerName: selectedCustomer?.name ?? null,
        items: cart.map((l, idx) => ({
          productId: l.product.id,
          name: l.product.name,
          inputUnit: l.inputUnit,
          inputQuantity: l.inputQuantity,
          unitPriceMinor: sale.items[idx]?.unitPriceMinor ?? l.product.sellingPriceMinor,
          taxMinor: sale.items[idx]?.taxMinor ?? 0,
          lineTotalMinor: sale.items[idx]?.lineTotalMinor ?? 0,
        })),
        createdAt: sale.createdAt,
      };

      await saveLocalReceipt(receipt).catch(() => {});
      setCart([]);
      setSplitPaidRupees('');
      setOverrideReason('');
      setActiveReceipt(receipt);
      setStatusBanner({
        tone: 'success',
        text: `Sale ${sale.receiptNumber} committed (${formatINR(sale.totalAmountMinor)}).`,
      });
      setLiveAnnouncement(`Completed sale ${sale.receiptNumber}`);
      void loadPosData();
      searchInputRef.current?.focus();
    } catch (err) {
      if (isNetworkError(err)) {
        await queueOfflineSale('Connection lost during checkout.');
      } else if (err instanceof ApiClientError) {
        setStatusBanner({ tone: 'error', text: err.message });
      } else {
        setStatusBanner({ tone: 'error', text: 'Unable to complete sale.' });
      }
    } finally {
      setSubmitting(false);
    }
  }, [
    activeStoreId,
    activeStore,
    cart,
    estimate,
    paymentMethod,
    customerId,
    splitPaidRupees,
    overrideReason,
    canDiscountOrOverride,
    customers,
    isOnline,
    enqueueSaleCommand,
    organisation?.currency,
    taxMode,
    loadPosData,
  ]);

  // Global POS keyboard shortcuts: F2 search, F4 customer, F8 last qty, F9 payment mode, Ctrl+Enter/F12 complete, Esc close modal, Alt+D discard cart
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'F2') {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      } else if (e.key === 'F4') {
        e.preventDefault();
        customerSelectRef.current?.focus();
      } else if (e.key === 'F8') {
        e.preventDefault();
        lastQtyInputRef.current?.focus();
        lastQtyInputRef.current?.select();
      } else if (e.key === 'F9') {
        e.preventDefault();
        setPaymentMethod((prev) => {
          const idx = PAYMENT_MODES.indexOf(prev);
          return PAYMENT_MODES[(idx + 1) % PAYMENT_MODES.length]!;
        });
      } else if (e.key === 'F12' || (e.ctrlKey && e.key === 'Enter')) {
        e.preventDefault();
        void handleCompleteSale();
      } else if (e.key === 'Escape') {
        if (activeReceipt) setActiveReceipt(null);
        else if (newCustOpen) setNewCustOpen(false);
        else if (voidTarget) setVoidTarget(null);
        else if (vaultOpen) setVaultOpen(false);
      } else if (e.altKey && (e.key === 'd' || e.key === 'D')) {
        e.preventDefault();
        if (
          cart.length > 0 &&
          (typeof window === 'undefined' || window.confirm('Discard all items in current cart?'))
        ) {
          setCart([]);
          setOverrideReason('');
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleCompleteSale, activeReceipt, newCustOpen, voidTarget, vaultOpen, cart.length]);

  const handleBarcodeSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const term = search.trim();
    if (!term) return;

    const exactBarcode = products.find(
      (p) =>
        p.barcode === term ||
        p.sku.toLowerCase() === term.toLowerCase() ||
        p.unitConversions?.some((u) => u.barcode === term),
    );

    if (exactBarcode) {
      const unitMatch = exactBarcode.unitConversions?.find((u) => u.barcode === term);
      addProductToCart(exactBarcode, unitMatch?.unitCode);
      setSearch('');
      rapidKeyStreakRef.current = 0;
      return;
    }

    const filtered = filteredProducts;
    if (filtered.length === 1 && filtered[0]) {
      addProductToCart(filtered[0]);
      setSearch('');
    }
  };

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    const now = performance.now();
    const delta = now - lastKeyTimeRef.current;
    lastKeyTimeRef.current = now;
    if (e.key.length === 1) {
      if (delta > 0 && delta < 50) {
        rapidKeyStreakRef.current += 1;
      } else {
        rapidKeyStreakRef.current = 1;
      }
    }
  };

  const categories = useMemo(() => {
    const set = new Set<string>();
    for (const p of products) {
      if (p.categoryName) set.add(p.categoryName);
    }
    return ['ALL', ...Array.from(set)];
  }, [products]);

  const filteredProducts = useMemo(() => {
    const q = search.trim().toLowerCase();
    return products.filter((p) => {
      if (selectedCategory !== 'ALL' && p.categoryName !== selectedCategory) return false;
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        p.sku.toLowerCase().includes(q) ||
        (p.barcode && p.barcode.toLowerCase().includes(q))
      );
    });
  }, [products, selectedCategory, search]);

  return (
    <div className="space-y-4">
      <div aria-live="polite" className="sr-only">
        {liveAnnouncement}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-heading text-2xl font-bold">Cashier POS Terminal</h1>
          <p className="text-xs text-[#94A3B8]">
            Shortcuts: F2 Search · F4 Customer · F8 Qty · F9 Payment · Ctrl+Enter/F12 Pay · Alt+D Discard
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => {
              void listLocalReceipts(activeStoreId ?? undefined)
                .then((rows) => setLocalReceipts(rows))
                .catch(() => setLocalReceipts([]));
              setVaultOpen(true);
            }}
            className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-[#334155] bg-[#0E1223] px-3 py-2 text-xs font-semibold text-[#F8FAFC] hover:bg-[#1E293B]"
          >
            <Archive className="h-4 w-4" />
            <span>Offline Receipts</span>
          </button>
          <button
            type="button"
            disabled={!isOnline}
            onClick={() => setShowRecentSales((v) => !v)}
            className={`inline-flex min-h-11 items-center gap-2 rounded-lg border px-3 py-2 text-xs font-semibold disabled:opacity-50 ${
              showRecentSales
                ? 'border-[#EF4444] bg-[#EF4444] text-black'
                : 'border-[#334155] bg-[#0E1223] text-[#F8FAFC] hover:bg-[#1E293B]'
            }`}
          >
            <History className="h-4 w-4" />
            <span>{showRecentSales ? 'Back to Terminal' : 'Recent Sales'}</span>
          </button>

          <button
            type="button"
            onClick={() => setBeepEnabled((v) => !v)}
            className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-[#334155] bg-[#0E1223] px-3 py-2 text-xs font-semibold text-[#F8FAFC] hover:bg-[#1E293B]"
          >
            {beepEnabled ? <Volume2 className="h-4 w-4" /> : <VolumeX className="h-4 w-4" />}
            <span>{beepEnabled ? 'Scanner Beep On' : 'Muted'}</span>
          </button>
        </div>
      </div>

      {showRecentSales && (
        <div className="rounded-xl border border-[#334155] bg-[#0E1223] p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="font-heading text-base font-bold">Recent Completed &amp; Voided Sales</h2>
            <button
              type="button"
              onClick={() => void loadRecentSales()}
              className="min-h-11 rounded-lg border border-[#334155] bg-[#1E293B] px-3 py-1.5 text-xs font-semibold hover:bg-[#334155]"
            >
              Refresh
            </button>
          </div>
          {recentSales.length === 0 ? (
            <p className="text-xs text-[#94A3B8]">No sales recorded in this store yet.</p>
          ) : (
            <div className="overflow-x-auto rounded-lg border border-[#334155] bg-[#020617]">
              <table className="w-full text-left text-xs tabular-nums">
                <thead>
                  <tr className="border-b border-[#334155] text-[#94A3B8]">
                    <th scope="col" className="px-3 py-2 font-semibold">Receipt #</th>
                    <th scope="col" className="px-3 py-2 font-semibold">Status</th>
                    <th scope="col" className="px-3 py-2 font-semibold">Payment</th>
                    <th scope="col" className="px-3 py-2 text-right font-semibold">Total</th>
                    {canVoidSale && <th scope="col" className="px-3 py-2 text-right font-semibold">Action</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1E293B]">
                  {recentSales.map((s) => (
                    <tr key={s.saleId}>
                      <td className="px-3 py-2 font-mono font-semibold text-[#F8FAFC]">
                        {s.receiptNumber}
                      </td>
                      <td className="px-3 py-2">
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
                      <td className="px-3 py-2 text-[#94A3B8]">
                        {s.paymentMethod} · {s.paymentStatus}
                      </td>
                      <td className="px-3 py-2 text-right font-bold">
                        {formatINR(s.totalAmountMinor)}
                      </td>
                      {canVoidSale && (
                        <td className="px-3 py-2 text-right">
                          {(s.status ?? 'COMPLETED') === 'COMPLETED' && (
                            <button
                              type="button"
                              onClick={() => {
                                setVoidTarget(s);
                                setVoidReason('');
                              }}
                              className="inline-flex min-h-11 items-center gap-1 rounded-lg border border-red-500/40 bg-red-950/40 px-3 py-1.5 text-xs font-semibold text-red-200 hover:bg-red-950/70"
                            >
                              <RotateCcw className="h-3.5 w-3.5" />
                              Void Sale
                            </button>
                          )}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {statusBanner && (
        <div
          role={statusBanner.tone === 'error' ? 'alert' : 'status'}
          className={`flex items-center gap-2.5 rounded-lg border px-4 py-3 text-sm font-semibold ${
            statusBanner.tone === 'error'
              ? 'border-[#EF4444] bg-[#EF4444]/15 text-red-200'
              : statusBanner.tone === 'success'
                ? 'border-emerald-500/50 bg-emerald-950/50 text-emerald-200'
                : 'border-amber-500/50 bg-amber-950/50 text-amber-200'
          }`}
        >
          {statusBanner.tone === 'error' ? (
            <AlertTriangle className="h-4 w-4 shrink-0" />
          ) : (
            <CheckCircle2 className="h-4 w-4 shrink-0" />
          )}
          <span>{statusBanner.text}</span>
        </div>
      )}

      <div className="grid gap-5 lg:grid-cols-12">
        {/* Left Pane (7 cols): Barcode/Search + Product Tiles */}
        <div className="min-w-0 lg:col-span-7 space-y-4">
          <form onSubmit={handleBarcodeSearchSubmit} className="relative">
            <label htmlFor="pos-barcode-search" className="sr-only">
              Scan barcode or search product SKU
            </label>
            <Barcode className="pointer-events-none absolute left-3.5 top-1/2 h-5 w-5 -translate-y-1/2 text-[#EF4444]" />
            <input
              ref={searchInputRef}
              id="pos-barcode-search"
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={handleSearchKeyDown}
              placeholder="Scan barcode or search SKU / product name (F2) — Enter to add"
              className="min-h-12 w-full rounded-xl border border-[#334155] bg-[#0E1223] pl-11 pr-24 py-3 text-base text-[#F8FAFC] placeholder:text-[#64748B] focus:border-white focus:outline-none"
            />
            <button
              type="submit"
              className="absolute right-2 top-1/2 inline-flex min-h-9 -translate-y-1/2 items-center gap-1 rounded-lg bg-[#1E293B] px-3 text-xs font-semibold text-[#F8FAFC] hover:bg-[#334155]"
            >
              <Search className="h-3.5 w-3.5" />
              Add
            </button>
          </form>

          {categories.length > 1 && (
            <div className="flex flex-wrap gap-2">
              {categories.map((cat) => (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setSelectedCategory(cat)}
                  className={`min-h-11 rounded-lg px-3.5 py-2 text-xs font-semibold transition-colors ${
                    selectedCategory === cat
                      ? 'bg-[#EF4444] text-black'
                      : 'border border-[#334155] bg-[#0E1223] text-[#94A3B8] hover:text-[#F8FAFC]'
                  }`}
                >
                  {cat === 'ALL' ? 'All Items' : cat}
                </button>
              ))}
            </div>
          )}

          {loading ? (
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {Array.from({ length: 6 }).map((_, i) => (
                <div
                  key={i}
                  className="h-32 animate-pulse rounded-xl border border-[#334155] bg-[#0E1223]"
                />
              ))}
            </div>
          ) : filteredProducts.length === 0 ? (
            <div className="rounded-xl border border-[#334155] bg-[#0E1223] p-8 text-center">
              <p className="font-heading text-base font-semibold">No matching items</p>
              <p className="mt-1 text-xs text-[#94A3B8]">
                Clear search or sync catalog from Products when online.
              </p>
            </div>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {filteredProducts.map((product) => {
                const estStock = getEstimatedAvailable(product);
                const lowStock = estStock <= Number(product.reorderLevel);
                return (
                  <button
                    key={product.id}
                    type="button"
                    onClick={() => addProductToCart(product)}
                    className="flex min-h-32 flex-col justify-between rounded-xl border border-[#334155] bg-[#0E1223] p-4 text-left transition-colors hover:border-[#EF4444] hover:bg-[#0F172A]"
                  >
                    <div>
                      <div className="flex items-start justify-between gap-2">
                        <span className="font-mono text-[11px] text-[#94A3B8]">{product.sku}</span>
                        {product.trackExpiry && (
                          <span className="rounded bg-[#1E293B] px-1.5 py-0.5 text-[10px] font-bold text-amber-300">
                            FEFO
                          </span>
                        )}
                      </div>
                      <p className="mt-1.5 font-heading text-sm font-bold leading-snug text-[#F8FAFC]">
                        {product.name}
                      </p>
                    </div>

                    <div className="mt-3 flex items-end justify-between gap-2 border-t border-[#1E293B] pt-2.5 tabular-nums">
                      <div>
                        <p className="text-base font-bold text-[#F8FAFC]">
                          {formatINR(product.sellingPriceMinor)}
                        </p>
                        <p className="text-[11px] text-[#94A3B8]">per {product.baseUnit}</p>
                      </div>
                      <span
                        className={`rounded px-2 py-0.5 text-xs font-semibold ${
                          estStock <= 0
                            ? 'bg-red-950/70 text-red-300'
                            : lowStock
                              ? 'bg-amber-950/70 text-amber-300'
                              : 'bg-emerald-950/60 text-emerald-300'
                        }`}
                      >
                        Est. {formatQty(estStock, product.baseUnit)}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Right Pane (5 cols): Active Cart & Checkout */}
        <div className="min-w-0 lg:col-span-5">
          <div className="sticky top-20 rounded-xl border border-[#334155] bg-[#0E1223] p-4 space-y-4">
            <div className="flex items-center justify-between border-b border-[#334155] pb-3">
              <div className="flex items-center gap-2">
                <ShoppingCart className="h-5 w-5 text-[#EF4444]" />
                <h2 className="font-heading text-lg font-bold">Active Cart ({cart.length})</h2>
              </div>
              {cart.length > 0 && (
                <button
                  type="button"
                  onClick={() => setCart([])}
                  className="min-h-11 rounded-lg border border-[#334155] bg-[#1E293B] px-3 py-1.5 text-xs font-semibold text-[#94A3B8] hover:text-[#F8FAFC]"
                >
                  Clear Cart
                </button>
              )}
            </div>

            {cart.length === 0 ? (
              <div className="rounded-lg border border-dashed border-[#334155] bg-[#020617] py-10 text-center">
                <p className="text-sm font-semibold text-[#94A3B8]">
                  Scan barcode or press F2 to add items
                </p>
              </div>
            ) : (
              <div className="max-h-72 overflow-y-auto space-y-2.5 pr-1">
                {cart.map((line, idx) => {
                  const unitOptions = [
                    line.product.baseUnit,
                    ...(line.product.unitConversions?.map((u) => u.unitCode) ?? []),
                  ];
                  const lineTotal = estimate.lines[idx]?.lineTotalMinor ?? 0;

                  return (
                    <div
                      key={`${line.product.id}-${line.inputUnit}`}
                      className="rounded-lg border border-[#334155] bg-[#020617] p-3 space-y-2"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <p className="text-sm font-bold text-[#F8FAFC]">{line.product.name}</p>
                          <p className="text-xs text-[#94A3B8] tabular-nums">
                            {formatINR(line.product.sellingPriceMinor)} / {line.product.baseUnit}
                          </p>
                        </div>
                        <button
                          type="button"
                          aria-label={`Remove ${line.product.name}`}
                          onClick={() => setCart((p) => p.filter((_, i) => i !== idx))}
                          className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-[#334155] bg-[#0E1223] text-[#94A3B8] hover:text-[#EF4444]"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            aria-label={`Decrease ${line.product.name} quantity`}
                            onClick={() => updateCartLineQty(idx, -1)}
                            className="inline-flex min-h-12 min-w-12 items-center justify-center rounded-lg border border-[#334155] bg-[#1E293B] text-[#F8FAFC] hover:bg-[#334155]"
                          >
                            <Minus className="h-4 w-4" />
                          </button>
                          <input
                            ref={idx === cart.length - 1 ? lastQtyInputRef : undefined}
                            type="text"
                            inputMode="decimal"
                            aria-label={`Quantity for ${line.product.name}`}
                            value={line.inputQuantity}
                            onChange={(e) => setCartLineExactQty(idx, e.target.value)}
                            className="min-h-12 w-20 rounded-lg border border-[#334155] bg-[#0E1223] px-2 text-center text-sm font-bold text-[#F8FAFC] tabular-nums focus:border-white focus:outline-none"
                          />
                          <button
                            type="button"
                            aria-label={`Increase ${line.product.name} quantity`}
                            onClick={() => updateCartLineQty(idx, 1)}
                            className="inline-flex min-h-12 min-w-12 items-center justify-center rounded-lg border border-[#334155] bg-[#1E293B] text-[#F8FAFC] hover:bg-[#334155]"
                          >
                            <Plus className="h-4 w-4" />
                          </button>

                          {unitOptions.length > 1 && (
                            <select
                              aria-label={`Unit for ${line.product.name}`}
                              value={line.inputUnit}
                              onChange={(e) => changeCartLineUnit(idx, e.target.value)}
                              className="min-h-12 rounded-lg border border-[#334155] bg-[#0E1223] px-2 text-xs font-semibold text-[#F8FAFC]"
                            >
                              {unitOptions.map((u) => (
                                <option key={u} value={u}>
                                  {u}
                                </option>
                              ))}
                            </select>
                          )}
                        </div>

                        <div className="flex items-center gap-2">
                          {canDiscountOrOverride && (
                            <input
                              type="text"
                              inputMode="decimal"
                              aria-label={`Discount rupees for ${line.product.name}`}
                              placeholder="Disc ₹"
                              value={line.discountRupees}
                              onChange={(e) => setCartLineDiscount(idx, e.target.value)}
                              className="min-h-11 w-20 rounded-lg border border-[#334155] bg-[#0E1223] px-2 text-right text-xs text-amber-300 tabular-nums"
                            />
                          )}
                          <span className="text-base font-bold text-[#F8FAFC] tabular-nums">
                            {formatINR(lineTotal)}
                          </span>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {/* Payment Method Toggle */}
            <div className="space-y-2 border-t border-[#334155] pt-3">
              <p className="text-xs font-semibold uppercase tracking-wider text-[#94A3B8]">
                Payment Mode (F9)
              </p>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                {PAYMENT_MODES.map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => setPaymentMethod(mode)}
                    className={`min-h-12 rounded-lg border px-2 py-2 text-xs font-bold transition-colors ${
                      paymentMethod === mode
                        ? 'border-[#EF4444] bg-[#EF4444] text-black'
                        : 'border-[#334155] bg-[#020617] text-[#F8FAFC] hover:bg-[#1E293B]'
                    }`}
                  >
                    {mode === 'DIGITAL_MOCK' ? 'UPI / Digital' : mode}
                  </button>
                ))}
              </div>
            </div>

            {/* Customer Picker for Credit / Split */}
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="pos-customer-select"
                  className="flex items-center gap-1.5 text-xs font-semibold text-[#94A3B8]"
                >
                  <UserPlus className="h-3.5 w-3.5" />
                  <span>
                    Customer (F4){' '}
                    {paymentMethod === 'CREDIT' || paymentMethod === 'SPLIT'
                      ? '(Required for Credit)'
                      : '(Optional)'}
                  </span>
                </label>
                {canCreateCustomer && isOnline && (
                  <button
                    type="button"
                    onClick={() => setNewCustOpen(true)}
                    className="inline-flex min-h-9 items-center gap-1 rounded-lg border border-[#334155] bg-[#1E293B] px-2.5 py-1 text-xs font-semibold text-[#F8FAFC] hover:bg-[#334155]"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    New Customer
                  </button>
                )}
              </div>
              <select
                ref={customerSelectRef}
                id="pos-customer-select"
                value={customerId}
                onChange={(e) => setCustomerId(e.target.value)}
                className="min-h-12 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC] focus:border-white focus:outline-none"
              >
                <option value="">Walk-in Customer</option>
                {customers.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} · Bal {formatINR(c.currentBalanceMinor)} / Limit{' '}
                    {formatINR(c.creditLimitMinor)}
                  </option>
                ))}
              </select>

              {paymentMethod === 'SPLIT' && (
                <div>
                  <label
                    htmlFor="pos-split-cash"
                    className="block text-xs font-semibold text-[#94A3B8]"
                  >
                    Cash Paid Now (₹) — remainder goes to customer credit
                  </label>
                  <input
                    id="pos-split-cash"
                    type="text"
                    inputMode="decimal"
                    value={splitPaidRupees}
                    onChange={(e) => setSplitPaidRupees(e.target.value)}
                    placeholder="e.g., 50.00"
                    className="mt-1 min-h-12 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC] tabular-nums focus:border-white focus:outline-none"
                  />
                </div>
              )}

              {canDiscountOrOverride && (
                <div>
                  <label
                    htmlFor="pos-override-reason"
                    className="flex items-center gap-1.5 text-xs font-semibold text-amber-300"
                  >
                    <ShieldAlert className="h-3.5 w-3.5" />
                    <span>Manager Override Reason (optional — allows expired/limit override)</span>
                  </label>
                  <input
                    id="pos-override-reason"
                    type="text"
                    value={overrideReason}
                    onChange={(e) => setOverrideReason(e.target.value)}
                    placeholder="Leave blank for normal rules"
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-xs text-[#F8FAFC]"
                  />
                </div>
              )}
            </div>

            {/* Totals Summary */}
            <div className="rounded-lg border border-[#334155] bg-[#020617] p-3.5 space-y-1.5 text-sm tabular-nums">
              <div className="flex justify-between text-xs text-[#94A3B8]">
                <span>Subtotal ({taxMode})</span>
                <span>{formatINR(estimate.subtotalMinor)}</span>
              </div>
              <div className="flex justify-between text-xs text-[#94A3B8]">
                <span>Estimated Tax</span>
                <span>{formatINR(estimate.taxMinor)}</span>
              </div>
              <div className="flex justify-between border-t border-[#334155] pt-2 text-lg font-bold text-[#F8FAFC]">
                <span>Total (Estimate)</span>
                <span>{formatINR(estimate.totalAmountMinor)}</span>
              </div>
              <p className="text-[11px] text-[#94A3B8]">
                Estimate — finalized by server upon commit or sync
              </p>
            </div>

            <button
              type="button"
              disabled={submitting || cart.length === 0}
              onClick={() => void handleCompleteSale()}
              className="min-h-14 w-full rounded-xl bg-[#EF4444] px-5 py-3.5 text-base font-bold text-black transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {submitting
                ? 'Processing…'
                : isOnline
                  ? `Complete Sale · ${formatINR(estimate.totalAmountMinor)}`
                  : `Queue Offline Sale · ${formatINR(estimate.totalAmountMinor)}`}
            </button>
          </div>
        </div>
      </div>

      <ReceiptModal receipt={activeReceipt} onClose={() => setActiveReceipt(null)} />

      {newCustOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="pos-new-cust-title"
        >
          <div className="w-full max-w-md rounded-xl border border-[#334155] bg-[#0E1223] p-5 text-[#F8FAFC]">
            <div className="flex items-center justify-between border-b border-[#334155] pb-3">
              <h2 id="pos-new-cust-title" className="font-heading text-base font-bold">
                Quick Add Customer
              </h2>
              <button
                type="button"
                onClick={() => setNewCustOpen(false)}
                aria-label="Close customer modal"
                className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-[#334155] bg-[#1E293B]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={(e) => void handleInlineCreateCustomer(e)} className="mt-4 space-y-3">
              <div>
                <label htmlFor="pos-cust-name" className="block text-xs font-semibold text-[#94A3B8]">
                  Customer Name
                </label>
                <input
                  id="pos-cust-name"
                  type="text"
                  required
                  value={newCustName}
                  onChange={(e) => setNewCustName(e.target.value)}
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
                />
              </div>
              <div>
                <label htmlFor="pos-cust-phone" className="block text-xs font-semibold text-[#94A3B8]">
                  Phone (optional)
                </label>
                <input
                  id="pos-cust-phone"
                  type="tel"
                  value={newCustPhone}
                  onChange={(e) => setNewCustPhone(e.target.value)}
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
                />
              </div>
              {canDiscountOrOverride && (
                <div>
                  <label htmlFor="pos-cust-limit" className="block text-xs font-semibold text-[#94A3B8]">
                    Credit Limit (₹)
                  </label>
                  <input
                    id="pos-cust-limit"
                    type="text"
                    inputMode="decimal"
                    value={newCustLimitRupees}
                    onChange={(e) => setNewCustLimitRupees(e.target.value)}
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
                  />
                </div>
              )}
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setNewCustOpen(false)}
                  className="min-h-11 rounded-lg border border-[#334155] bg-[#1E293B] px-4 py-2 text-xs font-semibold"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={creatingCust}
                  className="min-h-11 rounded-lg bg-[#EF4444] px-4 py-2 text-xs font-bold text-black disabled:opacity-50"
                >
                  {creatingCust ? 'Adding…' : 'Create & Select'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {vaultOpen && (
        <div
          className="fixed inset-0 z-50 flex justify-end bg-black/70 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="pos-vault-title"
        >
          <div className="flex h-full w-full max-w-lg flex-col border-l border-[#334155] bg-[#020617] text-[#F8FAFC]">
            <div className="flex items-center justify-between border-b border-[#334155] bg-[#0E1223] px-5 py-4">
              <h2 id="pos-vault-title" className="font-heading text-lg font-bold">
                Saved Offline Receipts ({localReceipts.length})
              </h2>
              <button
                type="button"
                onClick={() => setVaultOpen(false)}
                aria-label="Close offline receipts"
                className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-[#334155] bg-[#1E293B]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-4 space-y-2.5">
              {localReceipts.length === 0 ? (
                <p className="py-10 text-center text-xs text-[#94A3B8]">
                  No locally stored receipts yet.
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
                        {r.syncState} · {r.paymentMethod}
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
          aria-labelledby="void-sale-title"
        >
          <div className="w-full max-w-md rounded-xl border border-[#334155] bg-[#0E1223] p-5 text-[#F8FAFC] space-y-4">
            <h2 id="void-sale-title" className="font-heading text-base font-bold">
              Void Sale · {voidTarget.receiptNumber}
            </h2>
            <form onSubmit={(e) => void handleVoidSaleSubmit(e)} className="space-y-3">
              <div>
                <label htmlFor="void-reason" className="block text-xs font-semibold text-[#94A3B8]">
                  Void Reason (min 3 characters)
                </label>
                <input
                  id="void-reason"
                  type="text"
                  required
                  minLength={3}
                  value={voidReason}
                  onChange={(e) => setVoidReason(e.target.value)}
                  placeholder="e.g., Wrong item scanned"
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
    </div>
  );
}
