import {
  AlertTriangle,
  BarChart3,
  CheckCircle2,
  Download,
  RefreshCw,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { api, ApiClientError } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { formatINR, formatQty } from '../lib/format.js';
import { useSync } from '../lib/sync-engine.js';
import type {
  CreditAgingReportDto,
  InventoryReportSummary,
  MoverRowDto,
  ReorderHintRowDto,
  SalesReportSummary,
  StoreComparisonRowDto,
  SupplierReportRowDto,
} from '../lib/types.js';

type ReportTab = 'sales' | 'inventory' | 'suppliers' | 'credit' | 'reorder';

export default function ReportsPage() {
  const { activeStoreId, hasRole } = useAuth();
  const { isOnline } = useSync();
  const canCompareStores = hasRole('OWNER', 'ACCOUNTANT');
  const canAllStores = hasRole('OWNER', 'ACCOUNTANT');

  const [tab, setTab] = useState<ReportTab>('sales');
  const [allStoresScope, setAllStoresScope] = useState(false);

  const [fromDate, setFromDate] = useState(() => {
    const d = new Date();
    d.setDate(d.getDate() - 14);
    return d.toISOString().slice(0, 10);
  });
  const [toDate, setToDate] = useState(() => new Date().toISOString().slice(0, 10));

  const [salesReport, setSalesReport] = useState<SalesReportSummary | null>(null);
  const [fastMovers, setFastMovers] = useState<MoverRowDto[]>([]);
  const [slowMovers, setSlowMovers] = useState<MoverRowDto[]>([]);
  const [storeComparison, setStoreComparison] = useState<StoreComparisonRowDto[]>([]);
  const [inventoryReport, setInventoryReport] = useState<InventoryReportSummary | null>(null);
  const [supplierReport, setSupplierReport] = useState<SupplierReportRowDto[]>([]);
  const [creditAging, setCreditAging] = useState<CreditAgingReportDto | null>(null);
  const [reorderHints, setReorderHints] = useState<{
    formula: string;
    data: ReorderHintRowDto[];
  } | null>(null);

  const [loading, setLoading] = useState(true);
  const [banner, setBanner] = useState<{ tone: 'error' | 'success'; text: string } | null>(null);
  const [lastExportJob, setLastExportJob] = useState<{
    jobId: string;
    reportType: string;
    status: string;
    downloadUrl: string | null;
  } | null>(null);

  const effectiveStoreId = allStoresScope && canAllStores ? undefined : (activeStoreId ?? undefined);

  const loadReports = useCallback(async () => {
    if (!isOnline) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setBanner(null);
    try {
      const [salesRes, moversRes, compRes, invRes, supRes, agingRes, reorderRes] =
        await Promise.all([
          api.getSalesReport({
            storeId: effectiveStoreId,
            from: fromDate,
            to: toDate,
          }),
          api.getMoversReport({
            storeId: effectiveStoreId,
            from: fromDate,
            to: toDate,
          }),
          canCompareStores
            ? api.getStoreComparisonReport().catch(() => ({ data: [] }))
            : Promise.resolve({ data: [] }),
          api.getInventoryReport(effectiveStoreId).catch(() => null),
          api.getSuppliersReport(effectiveStoreId).catch(() => ({ data: [] })),
          api.getCreditAgingReport(effectiveStoreId).catch(() => null),
          activeStoreId
            ? api.getReorderHintsReport(activeStoreId).catch(() => null)
            : Promise.resolve(null),
        ]);
      setSalesReport(salesRes);
      setFastMovers(moversRes.fastMovers ?? []);
      setSlowMovers(moversRes.slowMovers ?? []);
      setStoreComparison(compRes.data ?? []);
      setInventoryReport(invRes);
      setSupplierReport(supRes.data ?? []);
      setCreditAging(agingRes);
      setReorderHints(reorderRes);
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Unable to load reports.',
      });
    } finally {
      setLoading(false);
    }
  }, [effectiveStoreId, activeStoreId, fromDate, toDate, isOnline, canCompareStores]);

  useEffect(() => {
    void loadReports();
  }, [loadReports]);

  // Auto-poll BullMQ CSV export job while QUEUED
  useEffect(() => {
    if (!lastExportJob || lastExportJob.status !== 'QUEUED' || !isOnline) return;
    const timer = setInterval(() => {
      void api
        .getExportStatus(lastExportJob.jobId)
        .then((res) => {
          setLastExportJob((prev) =>
            prev ? { ...prev, status: res.status, downloadUrl: res.downloadUrl } : null,
          );
          if (res.status === 'COMPLETED') {
            setBanner({
              tone: 'success',
              text: `${lastExportJob.reportType} CSV export ready for download.`,
            });
          } else if (res.status === 'FAILED') {
            setBanner({
              tone: 'error',
              text: `${lastExportJob.reportType} CSV export failed.`,
            });
          }
        })
        .catch(() => {});
    }, 2000);
    return () => clearInterval(timer);
  }, [lastExportJob, isOnline]);

  const handleExport = async (reportType: 'SALES' | 'INVENTORY' | 'CREDIT_AGING' | 'LEDGER') => {
    setBanner(null);
    try {
      const res = await api.exportReportCsv({
        reportType,
        storeId: effectiveStoreId,
        from: fromDate,
        to: toDate,
      });
      setLastExportJob({
        jobId: res.jobId,
        reportType,
        status: res.status,
        downloadUrl: null,
      });
      setBanner({
        tone: 'success',
        text: `CSV export (${reportType}) queued — Job ${res.jobId} (${res.status}). Polling automatically…`,
      });
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Export queue failed.',
      });
    }
  };

  const handleCheckExport = async () => {
    if (!lastExportJob) return;
    setBanner(null);
    try {
      const res = await api.getExportStatus(lastExportJob.jobId);
      setLastExportJob((prev) =>
        prev ? { ...prev, status: res.status, downloadUrl: res.downloadUrl } : null,
      );
      if (res.downloadUrl) {
        window.open(res.downloadUrl, '_blank', 'noopener,noreferrer');
      } else {
        setBanner({
          tone: 'success',
          text: `Export job ${res.jobId} status: ${res.status}`,
        });
      }
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Unable to check export status.',
      });
    }
  };

  const dailyChartData = (salesReport?.daily ?? []).map((d) => ({
    date: d.date,
    revenueRupees: Number((d.revenueMinor / 100).toFixed(2)),
    count: d.count,
  }));

  const moversChartData = fastMovers.slice(0, 8).map((m) => ({
    name: m.name.length > 14 ? `${m.name.slice(0, 14)}…` : m.name,
    revenueRupees: Number((m.revenueMinor / 100).toFixed(2)),
  }));

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-heading text-2xl font-bold">Analytics &amp; Financial Reports</h1>
          <p className="text-xs text-[#94A3B8]">
            INR minor-unit exact revenue trends, fast/slow movers, and async CSV exports
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {canAllStores && (
            <button
              type="button"
              onClick={() => setAllStoresScope((v) => !v)}
              className={`min-h-11 rounded-lg px-3 py-2 text-xs font-semibold ${
                allStoresScope
                  ? 'bg-[#EF4444] text-black'
                  : 'border border-[#334155] bg-[#0E1223] text-[#F8FAFC]'
              }`}
            >
              {allStoresScope ? 'Scope: All Stores' : 'Scope: Active Store'}
            </button>
          )}
          <label htmlFor="rep-from" className="sr-only">From date</label>
          <input
            id="rep-from"
            type="date"
            value={fromDate}
            onChange={(e) => setFromDate(e.target.value)}
            className="min-h-11 rounded-lg border border-[#334155] bg-[#0E1223] px-3 py-2 text-xs text-[#F8FAFC]"
          />
          <label htmlFor="rep-to" className="sr-only">To date</label>
          <input
            id="rep-to"
            type="date"
            value={toDate}
            onChange={(e) => setToDate(e.target.value)}
            className="min-h-11 rounded-lg border border-[#334155] bg-[#0E1223] px-3 py-2 text-xs text-[#F8FAFC]"
          />
          <button
            type="button"
            onClick={() => void loadReports()}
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

      {/* KPI Summary */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4 tabular-nums">
        <div className="rounded-xl border border-[#334155] bg-[#0E1223] p-4">
          <p className="text-xs text-[#94A3B8]">Total Revenue</p>
          <p className="mt-1 font-heading text-2xl font-bold">
            {formatINR(salesReport?.totalRevenueMinor ?? 0)}
          </p>
        </div>
        <div className="rounded-xl border border-[#334155] bg-[#0E1223] p-4">
          <p className="text-xs text-[#94A3B8]">Tax Collected</p>
          <p className="mt-1 font-heading text-2xl font-bold">
            {formatINR(salesReport?.totalTaxMinor ?? 0)}
          </p>
        </div>
        <div className="rounded-xl border border-[#334155] bg-[#0E1223] p-4">
          <p className="text-xs text-[#94A3B8]">Completed Receipts</p>
          <p className="mt-1 font-heading text-2xl font-bold">
            {salesReport?.saleCount ?? 0}
          </p>
        </div>
        <div className="rounded-xl border border-[#334155] bg-[#0E1223] p-4">
          <p className="text-xs text-[#94A3B8]">Credit Issued</p>
          <p className="mt-1 font-heading text-2xl font-bold text-amber-300">
            {formatINR(salesReport?.creditIssuedMinor ?? 0)}
          </p>
        </div>
      </div>

      {/* Async CSV Exports */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#334155] bg-[#0E1223] p-4">
        <div className="flex items-center gap-2 text-xs font-semibold text-[#94A3B8]">
          <BarChart3 className="h-4 w-4 text-[#EF4444]" />
          <span>Background CSV Exports (BullMQ Worker)</span>
        </div>
        <div className="flex flex-wrap gap-2">
          {(['SALES', 'INVENTORY', 'CREDIT_AGING', 'LEDGER'] as const).map((type) => (
            <button
              key={type}
              type="button"
              disabled={!isOnline}
              onClick={() => void handleExport(type)}
              className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-[#334155] bg-[#1E293B] px-3 py-2 text-xs font-semibold text-[#F8FAFC] hover:bg-[#334155] disabled:opacity-50"
            >
              <Download className="h-3.5 w-3.5" />
              Export {type}
            </button>
          ))}
          {lastExportJob && (
            <button
              type="button"
              disabled={!isOnline}
              onClick={() => void handleCheckExport()}
              className="inline-flex min-h-11 items-center gap-1.5 rounded-lg bg-[#EF4444] px-3 py-2 text-xs font-bold text-black hover:opacity-90 disabled:opacity-50"
            >
              <Download className="h-3.5 w-3.5" />
              {lastExportJob.downloadUrl
                ? `Download ${lastExportJob.reportType} CSV`
                : `Check Export (${lastExportJob.status})`}
            </button>
          )}
        </div>
      </div>

      {/* Report Section Tabs */}
      <div className="flex flex-wrap gap-2 border-b border-[#334155] pb-3">
        {[
          { id: 'sales' as const, label: 'Sales & Movers' },
          { id: 'inventory' as const, label: 'Inventory Valuation' },
          { id: 'suppliers' as const, label: 'Supplier Spend' },
          { id: 'credit' as const, label: 'Credit Aging' },
          { id: 'reorder' as const, label: 'Reorder Hints' },
        ].map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => setTab(item.id)}
            className={`min-h-11 rounded-lg px-3.5 py-2 text-xs font-semibold transition-colors ${
              tab === item.id
                ? 'bg-[#EF4444] text-black'
                : 'border border-[#334155] bg-[#0E1223] text-[#94A3B8] hover:text-[#F8FAFC]'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      {tab === 'sales' && (
        <>
          {/* Recharts Grid */}
      <div className="grid gap-5 lg:grid-cols-2">
        <div className="rounded-xl border border-[#334155] bg-[#0E1223] p-4 space-y-3">
          <h2 className="font-heading text-base font-bold">Daily Revenue Trend (INR)</h2>
          <div className="h-72 w-full">
            {loading ? (
              <div className="h-full animate-pulse rounded-lg bg-[#020617]" />
            ) : dailyChartData.length === 0 ? (
              <div className="flex h-full items-center justify-center rounded-lg border border-dashed border-[#334155] text-xs text-[#94A3B8]">
                No sales activity in selected date range.
              </div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={dailyChartData}>
                  <CartesianGrid stroke="#1E293B" strokeDasharray="3 3" />
                  <XAxis dataKey="date" stroke="#94A3B8" fontSize={11} />
                  <YAxis stroke="#94A3B8" fontSize={11} />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: '#020617',
                      borderColor: '#334155',
                      color: '#F8FAFC',
                      fontSize: '12px',
                    }}
                  />
                  <Bar dataKey="revenueRupees" name="Revenue (₹)" fill="#EF4444" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            )}
          </div>
        </div>

        <div className="rounded-xl border border-[#334155] bg-[#0E1223] p-4 space-y-3">
          <h2 className="font-heading text-base font-bold">Fast-Moving SKUs (Revenue ₹)</h2>
          <div className="h-72 w-full">
            {loading ? (
              <div className="h-full animate-pulse rounded-lg bg-[#020617]" />
            ) : moversChartData.length === 0 ? (
              <div className="flex h-full items-center justify-center rounded-lg border border-dashed border-[#334155] text-xs text-[#94A3B8]">
                No SKU movement data yet.
              </div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={moversChartData}>
                  <CartesianGrid stroke="#1E293B" strokeDasharray="3 3" />
                  <XAxis dataKey="name" stroke="#94A3B8" fontSize={11} />
                  <YAxis stroke="#94A3B8" fontSize={11} />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: '#020617',
                      borderColor: '#334155',
                      color: '#F8FAFC',
                      fontSize: '12px',
                    }}
                  />
                  <Bar dataKey="revenueRupees" name="Revenue (₹)" fill="#38BDF8" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            )}
          </div>
        </div>
      </div>

      {/* Slow Movers + Store Comparison */}
      <div className="grid gap-5 lg:grid-cols-2">
        <div className="rounded-xl border border-[#334155] bg-[#0E1223] p-4 space-y-3">
          <h2 className="font-heading text-base font-bold">Slow-Moving SKUs</h2>
          {slowMovers.length === 0 ? (
            <p className="text-xs text-[#94A3B8]">No slow-moving SKU rows for this window.</p>
          ) : (
            <div className="overflow-x-auto rounded-lg border border-[#334155] bg-[#020617]">
              <table className="w-full text-left text-xs tabular-nums">
                <thead>
                  <tr className="border-b border-[#334155] text-[#94A3B8]">
                    <th scope="col" className="px-3 py-2 font-semibold">SKU</th>
                    <th scope="col" className="px-3 py-2 font-semibold">Product</th>
                    <th scope="col" className="px-3 py-2 text-right font-semibold">Sold</th>
                    <th scope="col" className="px-3 py-2 text-right font-semibold">Revenue</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1E293B]">
                  {slowMovers.slice(0, 10).map((m) => (
                    <tr key={m.productId}>
                      <td className="px-3 py-2 font-mono">{m.sku}</td>
                      <td className="px-3 py-2 font-semibold">{m.name}</td>
                      <td className="px-3 py-2 text-right">{m.quantitySold}</td>
                      <td className="px-3 py-2 text-right">{formatINR(m.revenueMinor)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {canCompareStores && (
          <div className="rounded-xl border border-[#334155] bg-[#0E1223] p-4 space-y-3">
            <h2 className="font-heading text-base font-bold">Cross-Branch Store Comparison</h2>
            {storeComparison.length === 0 ? (
              <p className="text-xs text-[#94A3B8]">No cross-store metrics available.</p>
            ) : (
              <div className="overflow-x-auto rounded-lg border border-[#334155] bg-[#020617]">
                <table className="w-full text-left text-xs tabular-nums">
                  <thead>
                    <tr className="border-b border-[#334155] text-[#94A3B8]">
                      <th scope="col" className="px-3 py-2 font-semibold">Branch</th>
                      <th scope="col" className="px-3 py-2 text-right font-semibold">Sales</th>
                      <th scope="col" className="px-3 py-2 text-right font-semibold">Low Stock</th>
                      <th scope="col" className="px-3 py-2 text-right font-semibold">Revenue</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#1E293B]">
                    {storeComparison.map((s) => (
                      <tr key={s.storeId}>
                        <td className="px-3 py-2 font-semibold">{s.storeName}</td>
                        <td className="px-3 py-2 text-right">{s.saleCount}</td>
                        <td className="px-3 py-2 text-right text-amber-300">{s.lowStockCount}</td>
                        <td className="px-3 py-2 text-right font-bold">
                          {formatINR(s.revenueMinor)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>
        </>
      )}

      {tab === 'inventory' && (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4 tabular-nums">
          <div className="rounded-xl border border-[#334155] bg-[#0E1223] p-4">
            <p className="text-xs text-[#94A3B8]">Active Stocked SKUs</p>
            <p className="mt-1 font-heading text-2xl font-bold">
              {inventoryReport?.totalSkus ?? 0}
            </p>
            <p className="mt-1 text-xs text-[#94A3B8]">
              Qty on hand: {inventoryReport?.totalQuantityOnHand ?? '0.0000'}
            </p>
          </div>
          <div className="rounded-xl border border-[#334155] bg-[#0E1223] p-4">
            <p className="text-xs text-[#94A3B8]">Cost Valuation</p>
            <p className="mt-1 font-heading text-2xl font-bold">
              {formatINR(inventoryReport?.totalCostValueMinor ?? 0)}
            </p>
          </div>
          <div className="rounded-xl border border-[#334155] bg-[#0E1223] p-4">
            <p className="text-xs text-[#94A3B8]">Retail Valuation</p>
            <p className="mt-1 font-heading text-2xl font-bold text-emerald-300">
              {formatINR(inventoryReport?.totalRetailValueMinor ?? 0)}
            </p>
          </div>
          <div className="rounded-xl border border-[#334155] bg-[#0E1223] p-4">
            <p className="text-xs text-[#94A3B8]">Low / Expiring / Expired</p>
            <p className="mt-1 font-heading text-xl font-bold text-amber-300">
              {inventoryReport?.lowStockCount ?? 0} / {inventoryReport?.expiringSoonCount ?? 0} /{' '}
              <span className="text-red-300">{inventoryReport?.expiredCount ?? 0}</span>
            </p>
          </div>
        </div>
      )}

      {tab === 'suppliers' && (
        <div className="overflow-x-auto rounded-xl border border-[#334155] bg-[#0E1223]">
          <table className="w-full text-left text-xs tabular-nums">
            <thead>
              <tr className="border-b border-[#334155] bg-[#0F172A] text-[#94A3B8]">
                <th scope="col" className="px-4 py-3 font-semibold">Supplier</th>
                <th scope="col" className="px-4 py-3 text-right font-semibold">Receipts</th>
                <th scope="col" className="px-4 py-3 text-right font-semibold">Total Spend</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1E293B]">
              {supplierReport.length === 0 ? (
                <tr>
                  <td colSpan={3} className="px-4 py-6 text-center text-[#94A3B8]">
                    No supplier receipts recorded.
                  </td>
                </tr>
              ) : (
                supplierReport.map((r) => (
                  <tr key={r.supplierId}>
                    <td className="px-4 py-3 font-semibold text-[#F8FAFC]">{r.supplierName}</td>
                    <td className="px-4 py-3 text-right">{r.receiptCount}</td>
                    <td className="px-4 py-3 text-right font-bold">
                      {formatINR(r.totalSpendMinor)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}

      {tab === 'credit' && (
        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-3 tabular-nums">
            <div className="rounded-xl border border-[#334155] bg-[#0E1223] p-4">
              <p className="text-xs text-[#94A3B8]">0–30 Days</p>
              <p className="mt-1 font-heading text-xl font-bold">
                {formatINR(creditAging?.buckets.d0_30Minor ?? 0)}
              </p>
            </div>
            <div className="rounded-xl border border-[#334155] bg-[#0E1223] p-4">
              <p className="text-xs text-[#94A3B8]">31–60 Days</p>
              <p className="mt-1 font-heading text-xl font-bold text-amber-300">
                {formatINR(creditAging?.buckets.d31_60Minor ?? 0)}
              </p>
            </div>
            <div className="rounded-xl border border-[#334155] bg-[#0E1223] p-4">
              <p className="text-xs text-[#94A3B8]">61+ Days Overdue</p>
              <p className="mt-1 font-heading text-xl font-bold text-[#EF4444]">
                {formatINR(creditAging?.buckets.d61PlusMinor ?? 0)}
              </p>
            </div>
          </div>

          <div className="overflow-x-auto rounded-xl border border-[#334155] bg-[#0E1223]">
            <table className="w-full text-left text-xs tabular-nums">
              <thead>
                <tr className="border-b border-[#334155] bg-[#0F172A] text-[#94A3B8]">
                  <th scope="col" className="px-4 py-3 font-semibold">Customer</th>
                  <th scope="col" className="px-4 py-3 font-semibold">Phone</th>
                  <th scope="col" className="px-4 py-3 text-right font-semibold">Days</th>
                  <th scope="col" className="px-4 py-3 text-right font-semibold">Limit</th>
                  <th scope="col" className="px-4 py-3 text-right font-semibold">Balance</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1E293B]">
                {(creditAging?.customers ?? []).length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-4 py-6 text-center text-[#94A3B8]">
                      No outstanding customer credit balances.
                    </td>
                  </tr>
                ) : (
                  (creditAging?.customers ?? []).map((c) => (
                    <tr key={c.customerId}>
                      <td className="px-4 py-3 font-semibold text-[#F8FAFC]">{c.name}</td>
                      <td className="px-4 py-3 font-mono text-[#94A3B8]">{c.phone ?? '—'}</td>
                      <td className="px-4 py-3 text-right">{c.daysOutstanding}d</td>
                      <td className="px-4 py-3 text-right">{formatINR(c.creditLimitMinor)}</td>
                      <td className="px-4 py-3 text-right font-bold text-amber-300">
                        {formatINR(c.currentBalanceMinor)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'reorder' && (
        <div className="space-y-3">
          {reorderHints?.formula && (
            <p className="text-xs text-[#94A3B8]">
              Formula: <code>{reorderHints.formula}</code>
            </p>
          )}
          <div className="overflow-x-auto rounded-xl border border-[#334155] bg-[#0E1223]">
            <table className="w-full text-left text-xs tabular-nums">
              <thead>
                <tr className="border-b border-[#334155] bg-[#0F172A] text-[#94A3B8]">
                  <th scope="col" className="px-4 py-3 font-semibold">SKU</th>
                  <th scope="col" className="px-4 py-3 font-semibold">Product</th>
                  <th scope="col" className="px-4 py-3 text-right font-semibold">On Hand</th>
                  <th scope="col" className="px-4 py-3 text-right font-semibold">14d Sold</th>
                  <th scope="col" className="px-4 py-3 text-right font-semibold">Daily Avg</th>
                  <th scope="col" className="px-4 py-3 text-right font-semibold">Suggested Order</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1E293B]">
                {(reorderHints?.data ?? []).length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-6 text-center text-emerald-300">
                      All active SKUs are above reorder levels.
                    </td>
                  </tr>
                ) : (
                  (reorderHints?.data ?? []).map((h) => (
                    <tr key={h.productId}>
                      <td className="px-4 py-3 font-mono">{h.sku}</td>
                      <td className="px-4 py-3 font-semibold text-[#F8FAFC]">{h.name}</td>
                      <td className="px-4 py-3 text-right text-amber-300">
                        {formatQty(h.onHand, h.baseUnit)}
                      </td>
                      <td className="px-4 py-3 text-right">{formatQty(h.sold14d, h.baseUnit)}</td>
                      <td className="px-4 py-3 text-right">{h.dailyAvg}</td>
                      <td className="px-4 py-3 text-right font-bold text-[#EF4444]">
                        {formatQty(h.suggestedReorderQty, h.baseUnit)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
