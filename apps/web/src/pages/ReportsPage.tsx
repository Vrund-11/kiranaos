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
import { formatINR } from '../lib/format.js';
import { useSync } from '../lib/sync-engine.js';
import type { MoverRowDto, SalesReportSummary, StoreComparisonRowDto } from '../lib/types.js';

export default function ReportsPage() {
  const { activeStoreId, hasRole } = useAuth();
  const { isOnline } = useSync();
  const canCompareStores = hasRole('OWNER', 'ACCOUNTANT');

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
  const [loading, setLoading] = useState(true);
  const [banner, setBanner] = useState<{ tone: 'error' | 'success'; text: string } | null>(null);
  const [lastExportJob, setLastExportJob] = useState<{
    jobId: string;
    reportType: string;
    status: string;
    downloadUrl: string | null;
  } | null>(null);

  const loadReports = useCallback(async () => {
    if (!isOnline) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setBanner(null);
    try {
      const [salesRes, moversRes, compRes] = await Promise.all([
        api.getSalesReport({
          storeId: activeStoreId ?? undefined,
          from: fromDate,
          to: toDate,
        }),
        api.getMoversReport({
          storeId: activeStoreId ?? undefined,
          from: fromDate,
          to: toDate,
        }),
        canCompareStores
          ? api.getStoreComparisonReport().catch(() => ({ data: [] }))
          : Promise.resolve({ data: [] }),
      ]);
      setSalesReport(salesRes);
      setFastMovers(moversRes.fastMovers ?? []);
      setSlowMovers(moversRes.slowMovers ?? []);
      setStoreComparison(compRes.data ?? []);
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Unable to load reports.',
      });
    } finally {
      setLoading(false);
    }
  }, [activeStoreId, fromDate, toDate, isOnline, canCompareStores]);

  useEffect(() => {
    void loadReports();
  }, [loadReports]);

  const handleExport = async (reportType: 'SALES' | 'INVENTORY' | 'CREDIT_AGING' | 'LEDGER') => {
    setBanner(null);
    try {
      const res = await api.exportReportCsv({
        reportType,
        storeId: activeStoreId ?? undefined,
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
        text: `CSV export (${reportType}) queued — Job ${res.jobId} (${res.status}).`,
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
    </div>
  );
}
