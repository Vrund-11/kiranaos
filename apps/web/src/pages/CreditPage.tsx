import {
  AlertTriangle,
  CheckCircle2,
  CreditCard,
  Edit3,
  Plus,
  RefreshCw,
  Search,
  UserPlus,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiClientError, isNetworkError } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { formatDateTimeShort, formatINR, parseRupeesToMinor } from '../lib/format.js';
import { getCustomersSnapshot, upsertCustomersSnapshot } from '../lib/offline-db.js';
import { useSync } from '../lib/sync-engine.js';
import type { CreditLedgerEntryDto, CustomerDto } from '../lib/types.js';

export default function CreditPage() {
  const { activeStoreId, hasRole } = useAuth();
  const { isOnline, enqueueCreditPayment } = useSync();
  const canRecordRepayment = hasRole('OWNER', 'MANAGER', 'ACCOUNTANT');
  const canCreateCustomer = hasRole('OWNER', 'MANAGER', 'CASHIER');
  const canSetLimit = hasRole('OWNER', 'MANAGER');

  const [customers, setCustomers] = useState<CustomerDto[]>([]);
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selectedId;

  const [ledger, setLedger] = useState<CreditLedgerEntryDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [ledgerLoading, setLedgerLoading] = useState(false);
  const [banner, setBanner] = useState<{ tone: 'error' | 'success' | 'info'; text: string } | null>(
    null,
  );

  const [repayRupees, setRepayRupees] = useState('');
  const [repayMethod, setRepayMethod] = useState<'CASH' | 'DIGITAL_MOCK'>('CASH');
  const [repayNote, setRepayNote] = useState('');
  const [repaying, setRepaying] = useState(false);

  const [createOpen, setCreateOpen] = useState(false);
  const [editingCustomer, setEditingCustomer] = useState<CustomerDto | null>(null);
  const [custName, setCustName] = useState('');
  const [custPhone, setCustPhone] = useState('');
  const [custAddress, setCustAddress] = useState('');
  const [custLimitRupees, setCustLimitRupees] = useState(() =>
    canSetLimit ? '2000.00' : '0.00',
  );
  const [custActive, setCustActive] = useState(true);
  const [savingCust, setSavingCust] = useState(false);

  const loadCustomers = useCallback(async () => {
    setLoading(true);
    try {
      if (isOnline) {
        const res = await api.listCustomers(search.trim() || undefined);
        const rows = res.data ?? [];
        setCustomers(rows);
        await upsertCustomersSnapshot(rows).catch(() => {});
        if (rows[0] && !selectedIdRef.current) {
          setSelectedId(rows[0].id);
        }
      } else {
        throw new Error('Offline');
      }
    } catch (err) {
      const cached = await getCustomersSnapshot().catch(() => []);
      setCustomers(cached);
      if (isOnline && err instanceof ApiClientError) {
        setBanner({ tone: 'error', text: err.message });
      } else if (!isOnline) {
        setBanner({ tone: 'info', text: 'Offline mode — showing cached customer balances.' });
      }
    } finally {
      setLoading(false);
    }
  }, [isOnline, search]);

  useEffect(() => {
    void loadCustomers();
  }, [loadCustomers]);

  const loadLedger = useCallback(
    async (customerId: string) => {
      if (!isOnline) {
        setLedger([]);
        return;
      }
      setLedgerLoading(true);
      try {
        const res = await api.getCustomerLedger(customerId);
        setLedger(res.data ?? []);
      } catch {
        setLedger([]);
      } finally {
        setLedgerLoading(false);
      }
    },
    [isOnline],
  );

  useEffect(() => {
    if (selectedId) {
      void loadLedger(selectedId);
    }
  }, [selectedId, loadLedger]);

  const selectedCustomer = customers.find((c) => c.id === selectedId) ?? null;

  const handleRepayment = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedCustomer || !activeStoreId) return;

    let amountMinor: number;
    try {
      amountMinor = parseRupeesToMinor(repayRupees);
      if (amountMinor <= 0) throw new Error('Repayment must be greater than zero.');
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Enter valid repayment amount.',
      });
      return;
    }

    setRepaying(true);
    setBanner(null);
    const queueOfflineRepayment = async () => {
      const cmd = await enqueueCreditPayment(selectedCustomer.id, {
        amountMinor,
        method: repayMethod,
        referenceNote: repayNote.trim() || undefined,
      });
      setRepayRupees('');
      setRepayNote('');
      setBanner({
        tone: 'info',
        text: `Offline repayment ${formatINR(amountMinor)} queued as ${cmd.commandId}. Will sync on reconnect.`,
      });
    };

    try {
      if (!isOnline) {
        await queueOfflineRepayment();
        return;
      }
      const res = await api.recordCreditPayment(selectedCustomer.id, {
        storeId: activeStoreId,
        amountMinor,
        method: repayMethod,
        referenceNote: repayNote.trim() || undefined,
      });
      setRepayRupees('');
      setRepayNote('');
      setBanner({
        tone: 'success',
        text: `Recorded repayment of ${formatINR(amountMinor)}. New balance: ${formatINR(res.balanceAfterMinor)}.`,
      });
      await Promise.all([loadCustomers(), loadLedger(selectedCustomer.id)]);
    } catch (err) {
      if (isNetworkError(err)) {
        await queueOfflineRepayment();
      } else {
        setBanner({
          tone: 'error',
          text: err instanceof ApiClientError ? err.message : 'Failed to record repayment.',
        });
      }
    } finally {
      setRepaying(false);
    }
  };

  const openCreateCustomerModal = () => {
    setEditingCustomer(null);
    setCustName('');
    setCustPhone('');
    setCustAddress('');
    setCustLimitRupees(canSetLimit ? '2000.00' : '0.00');
    setCustActive(true);
    setCreateOpen(true);
  };

  const openEditCustomerModal = (cust: CustomerDto) => {
    setEditingCustomer(cust);
    setCustName(cust.name);
    setCustPhone(cust.phone ?? '');
    setCustAddress(cust.address ?? '');
    setCustLimitRupees((cust.creditLimitMinor / 100).toFixed(2));
    setCustActive(cust.active ?? true);
    setCreateOpen(true);
  };

  const handleSaveCustomer = async (e: FormEvent) => {
    e.preventDefault();
    if (!custName.trim()) return;

    let creditLimitMinor = 0;
    if (canSetLimit) {
      try {
        creditLimitMinor = parseRupeesToMinor(custLimitRupees);
      } catch (err) {
        setBanner({
          tone: 'error',
          text: err instanceof Error ? err.message : 'Invalid credit limit.',
        });
        return;
      }
    }

    setSavingCust(true);
    setBanner(null);
    try {
      if (editingCustomer) {
        const updated = await api.updateCustomer(editingCustomer.id, {
          name: custName.trim(),
          phone: custPhone.trim() || undefined,
          address: custAddress.trim() || undefined,
          ...(canSetLimit ? { creditLimitMinor } : {}),
          active: custActive,
        });
        setCreateOpen(false);
        setEditingCustomer(null);
        setBanner({ tone: 'success', text: `Updated customer ${updated.name}.` });
      } else {
        const created = await api.createCustomer({
          name: custName.trim(),
          phone: custPhone.trim() || undefined,
          address: custAddress.trim() || undefined,
          creditLimitMinor,
        });
        setCreateOpen(false);
        setSelectedId(created.id);
        setBanner({ tone: 'success', text: `Added customer ${created.name}.` });
      }
      await loadCustomers();
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Failed to save customer.',
      });
    } finally {
      setSavingCust(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-heading text-2xl font-bold">Customer Credit Ledger</h1>
          <p className="text-xs text-[#94A3B8]">
            Track store credit limits, append-only udhaar debits, and partial repayments
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void loadCustomers()}
            className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-[#334155] bg-[#0E1223] px-3 py-2 text-xs font-semibold text-[#F8FAFC] hover:bg-[#1E293B]"
          >
            <RefreshCw className="h-4 w-4" />
            Refresh
          </button>
          {canCreateCustomer && (
            <button
              type="button"
              disabled={!isOnline}
              onClick={openCreateCustomerModal}
              className="inline-flex min-h-11 items-center gap-1.5 rounded-lg bg-[#EF4444] px-4 py-2 text-xs font-bold text-black hover:opacity-90 disabled:opacity-50"
            >
              <UserPlus className="h-4 w-4" />
              Add Customer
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
              : banner.tone === 'success'
                ? 'border-emerald-500/50 bg-emerald-950/50 text-emerald-200'
                : 'border-amber-500/50 bg-amber-950/40 text-amber-200'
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

      <div className="grid gap-5 lg:grid-cols-12">
        {/* Customer Directory */}
        <div className="lg:col-span-5 space-y-3">
          <div className="relative">
            <label htmlFor="credit-search" className="sr-only">
              Search customers by name or phone
            </label>
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#94A3B8]" />
            <input
              id="credit-search"
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search customer name or phone…"
              className="min-h-11 w-full rounded-lg border border-[#334155] bg-[#0E1223] pl-9 pr-3 py-2 text-sm text-[#F8FAFC] placeholder:text-[#64748B]"
            />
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
          ) : customers.length === 0 ? (
            <div className="rounded-xl border border-[#334155] bg-[#0E1223] p-8 text-center">
              <CreditCard className="mx-auto h-8 w-8 text-[#94A3B8]" />
              <p className="mt-2 font-heading text-base font-semibold">No customers found</p>
            </div>
          ) : (
            <div className="space-y-2.5">
              {customers.map((c) => {
                const ratio =
                  c.creditLimitMinor > 0
                    ? Math.min(100, Math.round((c.currentBalanceMinor / c.creditLimitMinor) * 100))
                    : 0;
                const active = c.id === selectedId;
                return (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => setSelectedId(c.id)}
                    className={`w-full rounded-xl border p-4 text-left transition-colors ${
                      active
                        ? 'border-[#EF4444] bg-[#0F172A]'
                        : 'border-[#334155] bg-[#0E1223] hover:border-[#64748B]'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <p className="font-heading text-sm font-bold text-[#F8FAFC]">{c.name}</p>
                        <p className="text-xs text-[#94A3B8]">{c.phone ?? 'No phone'}</p>
                      </div>
                      <div className="text-right tabular-nums">
                        <p className="text-sm font-bold text-[#F8FAFC]">
                          {formatINR(c.currentBalanceMinor)}
                        </p>
                        <p className="text-[11px] text-[#94A3B8]">
                          Limit {formatINR(c.creditLimitMinor)}
                        </p>
                      </div>
                    </div>
                    <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-[#020617]">
                      <div
                        className={`h-full ${ratio >= 90 ? 'bg-[#EF4444]' : 'bg-amber-400'}`}
                        style={{ width: `${ratio}%` }}
                      />
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Selected Customer Ledger & Repayment */}
        <div className="lg:col-span-7 space-y-4">
          {!selectedCustomer ? (
            <div className="rounded-xl border border-[#334155] bg-[#0E1223] p-10 text-center text-sm text-[#94A3B8]">
              Select a customer to inspect credit ledger entries and record repayments.
            </div>
          ) : (
            <>
              <div className="rounded-xl border border-[#334155] bg-[#0E1223] p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#334155] pb-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <h2 className="font-heading text-lg font-bold">{selectedCustomer.name}</h2>
                      {canSetLimit && (
                        <button
                          type="button"
                          disabled={!isOnline}
                          onClick={() => openEditCustomerModal(selectedCustomer)}
                          className="inline-flex min-h-9 items-center gap-1 rounded-lg border border-[#334155] bg-[#1E293B] px-2.5 py-1 text-xs font-semibold hover:bg-[#334155] disabled:opacity-50"
                        >
                          <Edit3 className="h-3.5 w-3.5" />
                          Edit
                        </button>
                      )}
                    </div>
                    <p className="text-xs text-[#94A3B8]">
                      {selectedCustomer.phone ?? '—'} · {selectedCustomer.address ?? 'No address'} · Limit{' '}
                      {formatINR(selectedCustomer.creditLimitMinor)}
                    </p>
                  </div>
                  <div className="text-right tabular-nums">
                    <p className="text-xs text-[#94A3B8]">Outstanding Balance</p>
                    <p className="font-heading text-xl font-bold text-[#F8FAFC]">
                      {formatINR(selectedCustomer.currentBalanceMinor)}
                    </p>
                  </div>
                </div>

                {canRecordRepayment && (
                  <form onSubmit={(e) => void handleRepayment(e)} className="grid gap-3 sm:grid-cols-12">
                    <div className="sm:col-span-3">
                      <label
                        htmlFor="repay-amount"
                        className="block text-xs font-semibold text-[#94A3B8]"
                      >
                        Repay (₹)
                      </label>
                      <input
                        id="repay-amount"
                        type="text"
                        inputMode="decimal"
                        value={repayRupees}
                        onChange={(e) => setRepayRupees(e.target.value)}
                        placeholder="100.00"
                        className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC] tabular-nums"
                      />
                    </div>
                    <div className="sm:col-span-3">
                      <label
                        htmlFor="repay-method"
                        className="block text-xs font-semibold text-[#94A3B8]"
                      >
                        Method
                      </label>
                      <select
                        id="repay-method"
                        value={repayMethod}
                        onChange={(e) => setRepayMethod(e.target.value as 'CASH' | 'DIGITAL_MOCK')}
                        className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
                      >
                        <option value="CASH">CASH</option>
                        <option value="DIGITAL_MOCK">UPI / Digital</option>
                      </select>
                    </div>
                    <div className="sm:col-span-3">
                      <label
                        htmlFor="repay-note"
                        className="block text-xs font-semibold text-[#94A3B8]"
                      >
                        Note
                      </label>
                      <input
                        id="repay-note"
                        type="text"
                        value={repayNote}
                        onChange={(e) => setRepayNote(e.target.value)}
                        placeholder="Partial settle"
                        className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
                      />
                    </div>
                    <div className="flex items-end sm:col-span-3">
                      <button
                        type="submit"
                        disabled={repaying}
                        className="min-h-11 w-full rounded-lg bg-[#EF4444] px-3 py-2 text-xs font-bold text-black hover:opacity-90 disabled:opacity-50"
                      >
                        {repaying
                          ? 'Saving…'
                          : isOnline
                            ? 'Record Payment'
                            : 'Queue Offline Payment'}
                      </button>
                    </div>
                  </form>
                )}
              </div>

              <div className="overflow-x-auto rounded-xl border border-[#334155] bg-[#0E1223]">
                {ledgerLoading ? (
                  <div className="p-6 text-xs text-[#94A3B8]">Loading credit ledger…</div>
                ) : ledger.length === 0 ? (
                  <div className="p-8 text-center text-xs text-[#94A3B8]">
                    No credit entries recorded for this customer yet.
                  </div>
                ) : (
                  <table className="w-full text-left text-xs tabular-nums">
                    <thead>
                      <tr className="border-b border-[#334155] bg-[#0F172A] text-[#94A3B8]">
                        <th scope="col" className="px-4 py-3 font-semibold">Date</th>
                        <th scope="col" className="px-4 py-3 font-semibold">Type</th>
                        <th scope="col" className="px-4 py-3 font-semibold">Reference</th>
                        <th scope="col" className="px-4 py-3 text-right font-semibold">Amount</th>
                        <th scope="col" className="px-4 py-3 text-right font-semibold">Balance After</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#1E293B]">
                      {ledger.map((entry) => {
                        const entryType = entry.entryType ?? entry.type ?? 'MANUAL_ADJUSTMENT';
                        const note = entry.referenceNote ?? entry.notes ?? '—';
                        const isDebit = entry.amountMinor > 0;
                        return (
                          <tr key={entry.id}>
                            <td className="px-4 py-3 text-[#94A3B8]">
                              {formatDateTimeShort(entry.createdAt)}
                            </td>
                            <td className="px-4 py-3">
                              <span
                                className={`rounded px-2 py-0.5 text-[10px] font-bold ${
                                  isDebit
                                    ? 'bg-amber-950/70 text-amber-300'
                                    : 'bg-emerald-950/60 text-emerald-300'
                                }`}
                              >
                                {entryType}
                              </span>
                            </td>
                            <td className="px-4 py-3 text-[#94A3B8]">
                              {note}
                            </td>
                            <td
                              className={`px-4 py-3 text-right font-semibold ${
                                isDebit ? 'text-amber-300' : 'text-emerald-300'
                              }`}
                            >
                              {isDebit ? '+' : '-'}
                              {formatINR(Math.abs(entry.amountMinor))}
                            </td>
                            <td className="px-4 py-3 text-right font-bold text-[#F8FAFC]">
                              {formatINR(entry.balanceAfterMinor)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      {createOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="add-customer-title"
        >
          <div className="w-full max-w-md rounded-xl border border-[#334155] bg-[#0E1223] p-5 text-[#F8FAFC] shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#334155] pb-3">
              <h2 id="add-customer-title" className="font-heading text-lg font-bold">
                {editingCustomer ? `Edit Customer · ${editingCustomer.name}` : 'Add Credit Customer'}
              </h2>
              <button
                type="button"
                onClick={() => {
                  setCreateOpen(false);
                  setEditingCustomer(null);
                }}
                aria-label="Close customer modal"
                className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-[#334155] bg-[#1E293B]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={(e) => void handleSaveCustomer(e)} className="mt-4 space-y-3">
              <div>
                <label htmlFor="cust-name" className="block text-xs font-semibold text-[#94A3B8]">
                  Customer Name
                </label>
                <input
                  id="cust-name"
                  type="text"
                  required
                  value={custName}
                  onChange={(e) => setCustName(e.target.value)}
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
                />
              </div>
              <div>
                <label htmlFor="cust-phone" className="block text-xs font-semibold text-[#94A3B8]">
                  Phone (optional)
                </label>
                <input
                  id="cust-phone"
                  type="tel"
                  value={custPhone}
                  onChange={(e) => setCustPhone(e.target.value)}
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
                />
              </div>
              <div>
                <label htmlFor="cust-addr" className="block text-xs font-semibold text-[#94A3B8]">
                  Address (optional)
                </label>
                <input
                  id="cust-addr"
                  type="text"
                  value={custAddress}
                  onChange={(e) => setCustAddress(e.target.value)}
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
                />
              </div>
              {canSetLimit && (
                <div>
                  <label htmlFor="cust-limit" className="block text-xs font-semibold text-[#94A3B8]">
                    Credit Limit (₹)
                  </label>
                  <input
                    id="cust-limit"
                    type="text"
                    inputMode="decimal"
                    value={custLimitRupees}
                    onChange={(e) => setCustLimitRupees(e.target.value)}
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC] tabular-nums"
                  />
                </div>
              )}
              {editingCustomer && (
                <label className="inline-flex items-center gap-2 text-xs cursor-pointer">
                  <input
                    type="checkbox"
                    checked={custActive}
                    onChange={(e) => setCustActive(e.target.checked)}
                    className="h-4 w-4 accent-[#EF4444]"
                  />
                  <span>Active Customer</span>
                </label>
              )}

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => {
                    setCreateOpen(false);
                    setEditingCustomer(null);
                  }}
                  className="min-h-11 rounded-lg border border-[#334155] bg-[#1E293B] px-4 py-2 text-xs font-semibold"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingCust}
                  className="inline-flex min-h-11 items-center gap-1.5 rounded-lg bg-[#EF4444] px-4 py-2 text-xs font-bold text-black hover:opacity-90 disabled:opacity-50"
                >
                  <Plus className="h-4 w-4" />
                  {savingCust ? 'Saving…' : editingCustomer ? 'Save Customer' : 'Add Customer'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
