import {
  AlertTriangle,
  BarChart3,
  Boxes,
  ClipboardCheck,
  Clock,
  RefreshCw,
  ShoppingCart,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiClientError } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { formatINR } from '../lib/format.js';
import { useSync } from '../lib/sync-engine.js';
import type {
  InventoryReportSummary,
  SalesReportSummary,
  StoreComparisonRowDto,
} from '../lib/types.js';

export default function DashboardPage() {
  const { activeStoreId, activeStore, hasRole } = useAuth();
  const { isOnline, queuedCommands, conflictCommands, openDrawer } = useSync();
  const isOwner = hasRole('OWNER');

  const [todaySales, setTodaySales] = useState<SalesReportSummary | null>(null);
  const [invReport, setInvReport] = useState<InventoryReportSummary | null>(null);
  const [expiring7dCount, setExpiring7dCount] = useState(0);
  const [storeComp, setStoreComp] = useState<StoreComparisonRowDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadDashboard = useCallback(async () => {
    if (!activeStoreId || !isOnline) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setErrorMsg(null);
    const today = new Date().toISOString().slice(0, 10);
    try {
      const [salesRes, invRes, expRes, compRes] = await Promise.all([
        api.getSalesReport({ storeId: activeStoreId, from: today, to: today }),
        api.getInventoryReport(activeStoreId),
        api.listExpiring(activeStoreId, 7),
        isOwner ? api.getStoreComparisonReport().catch(() => ({ data: [] })) : Promise.resolve({ data: [] }),
      ]);
      setTodaySales(salesRes);
      setInvReport(invRes);
      setExpiring7dCount((expRes.data ?? []).length);
      setStoreComp(compRes.data ?? []);
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? err.message : 'Unable to load dashboard KPIs.');
    } finally {
      setLoading(false);
    }
  }, [activeStoreId, isOnline, isOwner]);

  useEffect(() => {
    void loadDashboard();
  }, [loadDashboard]);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-heading text-2xl font-bold">
            Store Operations Dashboard
          </h1>
          <p className="text-xs text-[#94A3B8]">
            {activeStore ? `${activeStore.name} (${activeStore.code})` : 'Select a store'} · Live sales, stock health, and offline sync status
          </p>
        </div>

        <button
          type="button"
          onClick={() => void loadDashboard()}
          className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-[#334155] bg-[#0E1223] px-3 py-2 text-xs font-semibold hover:bg-[#1E293B]"
        >
          <RefreshCw className="h-4 w-4" />
          Refresh
        </button>
      </div>

      {errorMsg && (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-lg border border-[#EF4444] bg-[#EF4444]/15 px-4 py-3 text-xs font-semibold text-red-200"
        >
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {loading ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <div
              key={i}
              className="h-28 animate-pulse rounded-xl border border-[#334155] bg-[#0E1223]"
            />
          ))}
        </div>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4 tabular-nums">
          <div className="rounded-xl border border-[#334155] bg-[#0E1223] p-4">
            <p className="text-xs text-[#94A3B8]">Today&apos;s Sales</p>
            <p className="mt-1 font-heading text-2xl font-bold">
              {formatINR(todaySales?.totalRevenueMinor ?? 0)}
            </p>
            <p className="mt-1 text-xs text-[#94A3B8]">
              {todaySales?.saleCount ?? 0} receipts completed today
            </p>
          </div>

          <div className="rounded-xl border border-[#334155] bg-[#0E1223] p-4">
            <p className="text-xs text-[#94A3B8]">Low Stock SKUs</p>
            <p className="mt-1 font-heading text-2xl font-bold text-amber-300">
              {invReport?.lowStockCount ?? 0}
            </p>
            <p className="mt-1 text-xs text-[#94A3B8]">
              of {invReport?.totalSkus ?? 0} active SKUs
            </p>
          </div>

          <div className="rounded-xl border border-[#334155] bg-[#0E1223] p-4">
            <p className="text-xs text-[#94A3B8]">Expiring &le; 7d / Expired</p>
            <p className="mt-1 font-heading text-2xl font-bold text-red-300">
              {expiring7dCount} / {invReport?.expiredCount ?? 0}
            </p>
            <p className="mt-1 text-xs text-[#94A3B8]">
              FEFO batches needing attention
            </p>
          </div>

          <button
            type="button"
            onClick={() => openDrawer(conflictCommands.length > 0 ? 'conflicts' : 'queue')}
            className="rounded-xl border border-[#334155] bg-[#0E1223] p-4 text-left hover:border-[#EF4444]"
          >
            <p className="text-xs text-[#94A3B8]">Offline Queue &amp; Conflicts</p>
            <p className="mt-1 font-heading text-2xl font-bold">
              {queuedCommands.length} /{' '}
              <span className={conflictCommands.length > 0 ? 'text-[#EF4444]' : ''}>
                {conflictCommands.length}
              </span>
            </p>
            <p className="mt-1 text-xs text-[#94A3B8]">Click to review sync drawer</p>
          </button>
        </div>
      )}

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Link
          to="/pos"
          className="flex min-h-14 items-center gap-3 rounded-xl border border-[#334155] bg-[#0E1223] p-4 hover:border-[#EF4444]"
        >
          <ShoppingCart className="h-5 w-5 text-[#EF4444]" />
          <div>
            <p className="font-heading text-sm font-bold">Open POS Counter</p>
            <p className="text-xs text-[#94A3B8]">Barcode &amp; offline billing</p>
          </div>
        </Link>
        <Link
          to="/purchases"
          className="flex min-h-14 items-center gap-3 rounded-xl border border-[#334155] bg-[#0E1223] p-4 hover:border-[#EF4444]"
        >
          <ClipboardCheck className="h-5 w-5 text-[#EF4444]" />
          <div>
            <p className="font-heading text-sm font-bold">Purchases &amp; Suppliers</p>
            <p className="text-xs text-[#94A3B8]">POs, direct receive &amp; ledger</p>
          </div>
        </Link>
        <Link
          to="/inventory"
          className="flex min-h-14 items-center gap-3 rounded-xl border border-[#334155] bg-[#0E1223] p-4 hover:border-[#EF4444]"
        >
          <Boxes className="h-5 w-5 text-[#EF4444]" />
          <div>
            <p className="font-heading text-sm font-bold">Inventory &amp; Expiry</p>
            <p className="text-xs text-[#94A3B8]">FEFO batches &amp; transfers</p>
          </div>
        </Link>
        <Link
          to="/reports"
          className="flex min-h-14 items-center gap-3 rounded-xl border border-[#334155] bg-[#0E1223] p-4 hover:border-[#EF4444]"
        >
          <BarChart3 className="h-5 w-5 text-[#EF4444]" />
          <div>
            <p className="font-heading text-sm font-bold">Reports &amp; Exports</p>
            <p className="text-xs text-[#94A3B8]">Aging, reorder &amp; CSV</p>
          </div>
        </Link>
      </div>

      {isOwner && storeComp.length > 0 && (
        <div className="rounded-xl border border-[#334155] bg-[#0E1223] p-4 space-y-3">
          <h2 className="font-heading text-base font-bold flex items-center gap-2">
            <Clock className="h-4 w-4 text-[#EF4444]" />
            Cross-Branch Store Performance
          </h2>
          <div className="overflow-x-auto rounded-lg border border-[#334155] bg-[#020617]">
            <table className="w-full text-left text-xs tabular-nums">
              <thead>
                <tr className="border-b border-[#334155] text-[#94A3B8]">
                  <th scope="col" className="px-3 py-2 font-semibold">Store</th>
                  <th scope="col" className="px-3 py-2 text-right font-semibold">Sales</th>
                  <th scope="col" className="px-3 py-2 text-right font-semibold">Low Stock</th>
                  <th scope="col" className="px-3 py-2 text-right font-semibold">Revenue</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1E293B]">
                {storeComp.map((s) => (
                  <tr key={s.storeId}>
                    <td className="px-3 py-2 font-semibold">{s.storeName}</td>
                    <td className="px-3 py-2 text-right">{s.saleCount}</td>
                    <td className="px-3 py-2 text-right text-amber-300">{s.lowStockCount}</td>
                    <td className="px-3 py-2 text-right font-bold">{formatINR(s.revenueMinor)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
