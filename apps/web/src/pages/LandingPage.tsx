import {
  ArrowRight,
  CheckCircle2,
  CloudOff,
  Database,
  Layers,
  ShieldCheck,
  Store,
} from 'lucide-react';
import { Link } from 'react-router-dom';
import { useAuth } from '../lib/auth.js';

export default function LandingPage() {
  const { isAuthenticated } = useAuth();
  const primaryHref = isAuthenticated ? '/pos' : '/login';
  const primaryLabel = isAuthenticated ? 'Open POS Terminal' : 'Sign In to Counter';

  return (
    <div className="min-h-screen bg-[#020617] text-[#F8FAFC]">
      <header className="border-b border-[#334155] bg-[#020617]">
        <div className="mx-auto flex max-w-7xl items-center justify-between px-4 py-4 sm:px-6">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-[#EF4444] text-black">
              <Store className="h-5 w-5" />
            </div>
            <span className="font-heading text-lg font-bold tracking-tight">KiranaOS</span>
          </div>

          <Link
            to={primaryHref}
            className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-[#334155] bg-[#0F172A] px-4 py-2 text-sm font-semibold text-[#F8FAFC] transition-colors hover:bg-[#1E293B]"
          >
            {isAuthenticated ? 'Go to POS' : 'Counter Sign In'}
            <ArrowRight className="h-4 w-4" />
          </Link>
        </div>
      </header>

      <main>
        {/* Screen 1: Full-Viewport Hero */}
        <section className="mx-auto flex min-h-[calc(100vh-73px)] max-w-7xl flex-col justify-center px-4 py-12 sm:px-6 lg:py-16">
          <div className="grid items-center gap-10 lg:grid-cols-12">
            <div className="lg:col-span-6 space-y-6">
              <div className="inline-flex items-center gap-2 rounded-md border border-[#334155] bg-[#0E1223] px-3 py-1.5 text-xs font-semibold uppercase tracking-wider text-[#94A3B8]">
                <ShieldCheck className="h-4 w-4 text-[#EF4444]" />
                <span>Offline-First Retail POS &amp; Append-Only Ledger</span>
              </div>

              <h1 className="font-heading text-4xl font-bold leading-tight tracking-tight sm:text-5xl">
                Built for Indian Kirana Counters That Cannot Stop When Internet Drops
              </h1>

              <p className="max-w-xl text-base leading-relaxed text-[#94A3B8] sm:text-lg">
                Keyboard and HID-scanner checkout, FEFO expiry batch tracking, customer credit
                ledgers, and monotonic IndexedDB command sync with deterministic conflict
                resolution.
              </p>

              <div className="flex flex-wrap items-center gap-4 pt-2">
                <Link
                  to={primaryHref}
                  className="inline-flex min-h-12 items-center gap-2.5 rounded-lg bg-[#EF4444] px-6 py-3 text-base font-bold text-black transition-opacity hover:opacity-90"
                >
                  <span>{primaryLabel}</span>
                  <ArrowRight className="h-5 w-5" />
                </Link>
                <span className="text-xs font-semibold uppercase tracking-wider text-[#94A3B8] tabular-nums">
                  INR Paise-Exact · FEFO/FIFO · 80mm Print Ready
                </span>
              </div>
            </div>

            {/* Live-Looking POS & FEFO Ledger Preview Card */}
            <div className="lg:col-span-6">
              <div className="rounded-xl border border-[#334155] bg-[#0E1223] p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#334155] pb-3">
                  <div>
                    <p className="text-xs font-semibold uppercase tracking-wider text-[#94A3B8]">
                      Counter Preview · Main Bazaar
                    </p>
                    <p className="font-heading text-base font-bold">
                      POS Checkout + FEFO Deduction
                    </p>
                  </div>
                  <div className="inline-flex items-center gap-2 rounded-md border border-amber-500/40 bg-amber-950/50 px-2.5 py-1 text-xs font-semibold text-amber-200 tabular-nums">
                    <CloudOff className="h-3.5 w-3.5" />
                    <span>Offline · 2 queued</span>
                  </div>
                </div>

                <div className="overflow-x-auto rounded-lg border border-[#334155] bg-[#020617]">
                  <table className="w-full text-left text-xs tabular-nums">
                    <thead>
                      <tr className="border-b border-[#334155] text-[#94A3B8]">
                        <th scope="col" className="px-3 py-2.5 font-semibold">
                          SKU / Item
                        </th>
                        <th scope="col" className="px-3 py-2.5 font-semibold">
                          Batch / Expiry
                        </th>
                        <th scope="col" className="px-3 py-2.5 text-right font-semibold">
                          Qty
                        </th>
                        <th scope="col" className="px-3 py-2.5 text-right font-semibold">
                          Total
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#1E293B]">
                      <tr>
                        <td className="px-3 py-2.5">
                          <p className="font-semibold text-[#F8FAFC]">Sona Masoori Rice</p>
                          <p className="text-[11px] text-[#94A3B8]">LAK-RICE-01</p>
                        </td>
                        <td className="px-3 py-2.5 text-[#94A3B8]">FIFO · OPEN-MAIN-1</td>
                        <td className="px-3 py-2.5 text-right">2.5 kg</td>
                        <td className="px-3 py-2.5 text-right font-semibold">₹160.00</td>
                      </tr>
                      <tr>
                        <td className="px-3 py-2.5">
                          <p className="font-semibold text-[#F8FAFC]">Toned Milk Pouch 500ml</p>
                          <p className="text-[11px] text-[#94A3B8]">LAK-MILK-05</p>
                        </td>
                        <td className="px-3 py-2.5 text-amber-300">FEFO · 2027-01-15</td>
                        <td className="px-3 py-2.5 text-right">4 pcs</td>
                        <td className="px-3 py-2.5 text-right font-semibold">₹112.00</td>
                      </tr>
                      <tr>
                        <td className="px-3 py-2.5">
                          <p className="font-semibold text-[#F8FAFC]">Fresh Curd Cup 400g</p>
                          <p className="text-[11px] text-[#94A3B8]">LAK-CURD-06</p>
                        </td>
                        <td className="px-3 py-2.5 text-amber-300">FEFO · 2027-01-10</td>
                        <td className="px-3 py-2.5 text-right">2 pcs</td>
                        <td className="px-3 py-2.5 text-right font-semibold">₹76.00</td>
                      </tr>
                    </tbody>
                  </table>
                </div>

                <div className="grid grid-cols-3 gap-3 rounded-lg border border-[#334155] bg-[#0F172A] p-3 text-xs tabular-nums">
                  <div>
                    <p className="text-[#94A3B8]">Command ID</p>
                    <p className="mt-0.5 font-mono font-semibold text-[#F8FAFC]">
                      dev_c1-0000000124
                    </p>
                  </div>
                  <div>
                    <p className="text-[#94A3B8]">Ledger Drift</p>
                    <p className="mt-0.5 inline-flex items-center gap-1 font-semibold text-emerald-300">
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      0.0000
                    </p>
                  </div>
                  <div className="text-right">
                    <p className="text-[#94A3B8]">Receipt Total</p>
                    <p className="mt-0.5 text-base font-bold text-[#F8FAFC]">₹348.00</p>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Screen 2: 3-Step Workflow */}
        <section className="border-t border-[#334155] bg-[#0E1223] py-16">
          <div className="mx-auto max-w-7xl px-4 sm:px-6">
            <div className="max-w-2xl">
              <p className="text-xs font-semibold uppercase tracking-wider text-[#EF4444]">
                Deterministic Retail Pipeline
              </p>
              <h2 className="mt-2 font-heading text-2xl font-bold sm:text-3xl">
                Purchase to Offline POS to Verified Ledger Reconciliation
              </h2>
            </div>

            <div className="mt-10 grid gap-6 md:grid-cols-3">
              <div className="rounded-xl border border-[#334155] bg-[#020617] p-6 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="font-mono text-xs font-bold text-[#EF4444]">01</span>
                  <Layers className="h-5 w-5 text-[#94A3B8]" />
                </div>
                <h3 className="font-heading text-lg font-bold">Purchase &amp; FEFO Batches</h3>
                <p className="text-sm leading-relaxed text-[#94A3B8]">
                  Receive supplier stock with batch numbers and expiry dates. Perishables deduct
                  earliest-expiry first and exclude expired lots automatically.
                </p>
              </div>

              <div className="rounded-xl border border-[#334155] bg-[#020617] p-6 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="font-mono text-xs font-bold text-[#EF4444]">02</span>
                  <CloudOff className="h-5 w-5 text-[#94A3B8]" />
                </div>
                <h3 className="font-heading text-lg font-bold">POS Offline Sync Queue</h3>
                <p className="text-sm leading-relaxed text-[#94A3B8]">
                  Queue sales into IndexedDB with monotonic sequence IDs without storing auth
                  secrets. Auto-flushes on reconnect and surfaces stock conflicts cleanly.
                </p>
              </div>

              <div className="rounded-xl border border-[#334155] bg-[#020617] p-6 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="font-mono text-xs font-bold text-[#EF4444]">03</span>
                  <Database className="h-5 w-5 text-[#94A3B8]" />
                </div>
                <h3 className="font-heading text-lg font-bold">Ledger Reconciliation</h3>
                <p className="text-sm leading-relaxed text-[#94A3B8]">
                  Compare stock balances against append-only ledger sums and physical batches in
                  one audit view, with role-gated repairs and customer credit tracking.
                </p>
              </div>
            </div>

            <div className="mt-10 flex flex-wrap items-center justify-between gap-4 rounded-xl border border-[#334155] bg-[#0F172A] p-6">
              <div>
                <p className="font-heading text-lg font-bold">Ready to run counter operations?</p>
                <p className="text-sm text-[#94A3B8]">
                  Sign in with your store staff account or local seeded demo profile.
                </p>
              </div>
              <Link
                to={primaryHref}
                className="inline-flex min-h-12 items-center gap-2 rounded-lg bg-[#EF4444] px-6 py-3 text-sm font-bold text-black transition-opacity hover:opacity-90"
              >
                <span>{primaryLabel}</span>
                <ArrowRight className="h-4 w-4" />
              </Link>
            </div>
          </div>
        </section>
      </main>
    </div>
  );
}
