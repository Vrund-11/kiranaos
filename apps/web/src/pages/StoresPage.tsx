import { ROLE_ENUM, type Role } from '@kiranaos/contracts';
import {
  AlertTriangle,
  Building2,
  CheckCircle2,
  Plus,
  RefreshCw,
  ShieldAlert,
  Users,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, ApiClientError } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { useSync } from '../lib/sync-engine.js';
import type { StaffMemberDto, StoreDto } from '../lib/types.js';

export default function StoresPage() {
  const { stores, refreshStores, hasRole } = useAuth();
  const { isOnline } = useSync();
  const isOwner = hasRole('OWNER');

  const [staff, setStaff] = useState<StaffMemberDto[]>([]);
  const [loadingStaff, setLoadingStaff] = useState(true);
  const [banner, setBanner] = useState<{ tone: 'error' | 'success'; text: string } | null>(null);

  const [storeModalOpen, setStoreModalOpen] = useState(false);
  const [storeCode, setStoreCode] = useState('');
  const [storeName, setStoreName] = useState('');
  const [storeAddress, setStoreAddress] = useState('');
  const [creatingStore, setCreatingStore] = useState(false);

  const [toggleTarget, setToggleTarget] = useState<StoreDto | null>(null);
  const [toggling, setToggling] = useState(false);

  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteName, setInviteName] = useState('');
  const [inviteRole, setInviteRole] = useState<Role>('CASHIER');
  const [inviteStoreId, setInviteStoreId] = useState('');
  const [inviting, setInviting] = useState(false);

  const loadData = useCallback(async () => {
    setLoadingStaff(true);
    try {
      await refreshStores();
      const staffRes = await api.listStaff();
      setStaff(staffRes.data ?? []);
    } catch (err) {
      if (err instanceof ApiClientError && err.status !== 403) {
        setBanner({ tone: 'error', text: err.message });
      }
    } finally {
      setLoadingStaff(false);
    }
  }, [refreshStores]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleCreateStore = async (e: FormEvent) => {
    e.preventDefault();
    if (!storeCode.trim() || !storeName.trim()) return;
    setCreatingStore(true);
    setBanner(null);
    try {
      const created = await api.createStore({
        code: storeCode.trim(),
        name: storeName.trim(),
        address: storeAddress.trim() || undefined,
        timezone: 'Asia/Kolkata',
        allowNegativeStock: false,
      });
      setStoreModalOpen(false);
      setStoreCode('');
      setStoreName('');
      setStoreAddress('');
      setBanner({ tone: 'success', text: `Created store ${created.name} (${created.code}).` });
      await refreshStores();
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Unable to create store.',
      });
    } finally {
      setCreatingStore(false);
    }
  };

  const confirmNegativeStockToggle = async () => {
    if (!toggleTarget) return;
    setToggling(true);
    setBanner(null);
    try {
      const nextValue = !toggleTarget.allowNegativeStock;
      await api.updateStore(toggleTarget.id, { allowNegativeStock: nextValue });
      setBanner({
        tone: 'success',
        text: `Updated ${toggleTarget.name}: allowNegativeStock = ${String(nextValue)}.`,
      });
      setToggleTarget(null);
      await refreshStores();
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Failed to update store policy.',
      });
    } finally {
      setToggling(false);
    }
  };

  const handleInviteStaff = async (e: FormEvent) => {
    e.preventDefault();
    if (!inviteEmail.trim() || !inviteName.trim()) return;
    const isOrgWideRole = inviteRole === 'OWNER' || inviteRole === 'ACCOUNTANT';
    const resolvedStoreId = isOrgWideRole ? null : inviteStoreId;
    if (!isOrgWideRole && !resolvedStoreId) {
      setBanner({
        tone: 'error',
        text: `Role ${inviteRole} must be assigned to a specific store.`,
      });
      return;
    }
    setInviting(true);
    setBanner(null);
    try {
      await api.inviteStaff({
        email: inviteEmail.trim(),
        fullName: inviteName.trim(),
        role: inviteRole,
        storeId: resolvedStoreId,
      });
      setInviteOpen(false);
      setInviteEmail('');
      setInviteName('');
      setBanner({ tone: 'success', text: `Staff invitation created for ${inviteEmail.trim()}.` });
      await loadData();
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Unable to invite staff member.',
      });
    } finally {
      setInviting(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-heading text-2xl font-bold">Stores &amp; Staff Access</h1>
          <p className="text-xs text-[#94A3B8]">
            Manage branch stores, negative-stock safeguards, and store-scoped RBAC memberships
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void loadData()}
            className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-[#334155] bg-[#0E1223] px-3 py-2 text-xs font-semibold hover:bg-[#1E293B]"
          >
            <RefreshCw className="h-4 w-4" />
            Refresh
          </button>
          {isOwner && (
            <>
              <button
                type="button"
                disabled={!isOnline}
                onClick={() => setStoreModalOpen(true)}
                className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-[#334155] bg-[#1E293B] px-3.5 py-2 text-xs font-semibold text-[#F8FAFC] hover:bg-[#334155] disabled:opacity-50"
              >
                <Building2 className="h-4 w-4" />
                Add Store
              </button>
              <button
                type="button"
                disabled={!isOnline}
                onClick={() => {
                  setInviteStoreId(stores[0]?.id ?? '');
                  setInviteOpen(true);
                }}
                className="inline-flex min-h-11 items-center gap-1.5 rounded-lg bg-[#EF4444] px-4 py-2 text-xs font-bold text-black hover:opacity-90 disabled:opacity-50"
              >
                <Plus className="h-4 w-4" />
                Invite Staff
              </button>
            </>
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

      {/* Stores Grid */}
      <section className="space-y-3">
        <h2 className="font-heading text-base font-bold flex items-center gap-2">
          <Building2 className="h-4 w-4 text-[#EF4444]" />
          Active Stores ({stores.length})
        </h2>
        <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
          {stores.map((s) => (
            <div
              key={s.id}
              className="rounded-xl border border-[#334155] bg-[#0E1223] p-4 space-y-3"
            >
              <div className="flex items-start justify-between gap-2">
                <div>
                  <p className="font-heading text-base font-bold text-[#F8FAFC]">{s.name}</p>
                  <p className="font-mono text-xs text-[#94A3B8]">{s.code}</p>
                </div>
                <span
                  className={`rounded px-2 py-0.5 text-[10px] font-bold ${
                    s.active ? 'bg-emerald-950/60 text-emerald-300' : 'bg-red-950/60 text-red-300'
                  }`}
                >
                  {s.active ? 'ACTIVE' : 'INACTIVE'}
                </span>
              </div>

              <p className="text-xs text-[#94A3B8]">{s.address ?? 'No address set'}</p>

              <div className="flex items-center justify-between border-t border-[#334155] pt-3 text-xs">
                <span className="text-[#94A3B8]">
                  Negative Stock:{' '}
                  <strong className={s.allowNegativeStock ? 'text-amber-300' : 'text-emerald-300'}>
                    {s.allowNegativeStock ? 'ALLOWED' : 'BLOCKED'}
                  </strong>
                </span>
                {isOwner && (
                  <button
                    type="button"
                    disabled={!isOnline}
                    onClick={() => setToggleTarget(s)}
                    className="min-h-11 rounded-lg border border-[#334155] bg-[#1E293B] px-3 py-1.5 text-xs font-semibold hover:bg-[#334155] disabled:opacity-50"
                  >
                    Toggle Policy
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Staff Directory */}
      <section className="space-y-3">
        <h2 className="font-heading text-base font-bold flex items-center gap-2">
          <Users className="h-4 w-4 text-[#EF4444]" />
          Staff Memberships
        </h2>

        <div className="overflow-x-auto rounded-xl border border-[#334155] bg-[#0E1223]">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-[#334155] bg-[#0F172A] text-[#94A3B8]">
                <th scope="col" className="px-4 py-3 font-semibold">Name</th>
                <th scope="col" className="px-4 py-3 font-semibold">Email</th>
                <th scope="col" className="px-4 py-3 font-semibold">Role</th>
                <th scope="col" className="px-4 py-3 font-semibold">Store Scope</th>
                <th scope="col" className="px-4 py-3 font-semibold">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1E293B]">
              {loadingStaff ? (
                <tr>
                  <td colSpan={5} className="px-4 py-6 text-center text-[#94A3B8]">
                    Loading staff directory…
                  </td>
                </tr>
              ) : staff.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-4 py-6 text-center text-[#94A3B8]">
                    No staff memberships visible for your scope.
                  </td>
                </tr>
              ) : (
                staff.map((m) => {
                  const storeNameFound = m.storeId
                    ? stores.find((s) => s.id === m.storeId)?.name ?? m.storeId
                    : 'All Org Stores';
                  return (
                    <tr key={m.id}>
                      <td className="px-4 py-3 font-semibold text-[#F8FAFC]">{m.fullName}</td>
                      <td className="px-4 py-3 font-mono text-[#94A3B8]">{m.email}</td>
                      <td className="px-4 py-3">
                        <span className="rounded bg-[#1E293B] px-2 py-0.5 text-[10px] font-bold">
                          {m.role}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-[#94A3B8]">{storeNameFound}</td>
                      <td className="px-4 py-3">
                        <span
                          className={`rounded px-2 py-0.5 text-[10px] font-bold ${
                            m.status === 'ACTIVE'
                              ? 'bg-emerald-950/60 text-emerald-300'
                              : 'bg-amber-950/60 text-amber-300'
                          }`}
                        >
                          {m.status}
                        </span>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      {storeModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="create-store-title"
        >
          <div className="w-full max-w-md rounded-xl border border-[#334155] bg-[#0E1223] p-5 text-[#F8FAFC]">
            <div className="flex items-center justify-between border-b border-[#334155] pb-3">
              <h2 id="create-store-title" className="font-heading text-lg font-bold">
                Add Store Branch
              </h2>
              <button
                type="button"
                onClick={() => setStoreModalOpen(false)}
                aria-label="Close store modal"
                className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-[#334155] bg-[#1E293B]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={(e) => void handleCreateStore(e)} className="mt-4 space-y-3">
              <div>
                <label htmlFor="store-code" className="block text-xs font-semibold text-[#94A3B8]">
                  Store Code
                </label>
                <input
                  id="store-code"
                  type="text"
                  required
                  value={storeCode}
                  onChange={(e) => setStoreCode(e.target.value)}
                  placeholder="indiranagar-2"
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 font-mono text-sm text-[#F8FAFC]"
                />
              </div>
              <div>
                <label htmlFor="store-name" className="block text-xs font-semibold text-[#94A3B8]">
                  Store Name
                </label>
                <input
                  id="store-name"
                  type="text"
                  required
                  value={storeName}
                  onChange={(e) => setStoreName(e.target.value)}
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
                />
              </div>
              <div>
                <label htmlFor="store-addr" className="block text-xs font-semibold text-[#94A3B8]">
                  Address (optional)
                </label>
                <input
                  id="store-addr"
                  type="text"
                  value={storeAddress}
                  onChange={(e) => setStoreAddress(e.target.value)}
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setStoreModalOpen(false)}
                  className="min-h-11 rounded-lg border border-[#334155] bg-[#1E293B] px-4 py-2 text-xs font-semibold"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={creatingStore}
                  className="min-h-11 rounded-lg bg-[#EF4444] px-4 py-2 text-xs font-bold text-black disabled:opacity-50"
                >
                  {creatingStore ? 'Creating…' : 'Create Store'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {toggleTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="neg-stock-title"
        >
          <div className="w-full max-w-md rounded-xl border border-amber-500/60 bg-[#0E1223] p-5 text-[#F8FAFC] space-y-4">
            <div className="flex items-center gap-2 text-amber-300">
              <ShieldAlert className="h-5 w-5" />
              <h2 id="neg-stock-title" className="font-heading text-base font-bold">
                Confirm Negative Stock Policy Change
              </h2>
            </div>
            <p className="text-xs leading-relaxed text-[#94A3B8]">
              Store <strong className="text-[#F8FAFC]">{toggleTarget.name}</strong> currently has{' '}
              <code>allowNegativeStock={String(toggleTarget.allowNegativeStock)}</code>. Changing
              this updates checkout &amp; offline conflict enforcement immediately.
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setToggleTarget(null)}
                className="min-h-11 rounded-lg border border-[#334155] bg-[#1E293B] px-4 py-2 text-xs font-semibold"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={toggling}
                onClick={() => void confirmNegativeStockToggle()}
                className="min-h-11 rounded-lg bg-[#EF4444] px-4 py-2 text-xs font-bold text-black disabled:opacity-50"
              >
                {toggling ? 'Updating…' : 'Confirm Policy Change'}
              </button>
            </div>
          </div>
        </div>
      )}

      {inviteOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="invite-staff-title"
        >
          <div className="w-full max-w-md rounded-xl border border-[#334155] bg-[#0E1223] p-5 text-[#F8FAFC]">
            <div className="flex items-center justify-between border-b border-[#334155] pb-3">
              <h2 id="invite-staff-title" className="font-heading text-lg font-bold">
                Invite Staff Member
              </h2>
              <button
                type="button"
                onClick={() => setInviteOpen(false)}
                aria-label="Close invite modal"
                className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-[#334155] bg-[#1E293B]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={(e) => void handleInviteStaff(e)} className="mt-4 space-y-3">
              <div>
                <label htmlFor="inv-name" className="block text-xs font-semibold text-[#94A3B8]">
                  Full Name
                </label>
                <input
                  id="inv-name"
                  type="text"
                  required
                  value={inviteName}
                  onChange={(e) => setInviteName(e.target.value)}
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
                />
              </div>
              <div>
                <label htmlFor="inv-email" className="block text-xs font-semibold text-[#94A3B8]">
                  Email
                </label>
                <input
                  id="inv-email"
                  type="email"
                  required
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="inv-role" className="block text-xs font-semibold text-[#94A3B8]">
                    Role
                  </label>
                  <select
                    id="inv-role"
                    value={inviteRole}
                    onChange={(e) => {
                      const nextRole = e.target.value as Role;
                      setInviteRole(nextRole);
                      if (nextRole === 'OWNER' || nextRole === 'ACCOUNTANT') {
                        setInviteStoreId('');
                      } else if (!inviteStoreId) {
                        setInviteStoreId(stores[0]?.id ?? '');
                      }
                    }}
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-xs text-[#F8FAFC]"
                  >
                    {ROLE_ENUM.map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="inv-store" className="block text-xs font-semibold text-[#94A3B8]">
                    Store Scope
                  </label>
                  <select
                    id="inv-store"
                    value={inviteRole === 'OWNER' || inviteRole === 'ACCOUNTANT' ? '' : inviteStoreId}
                    disabled={inviteRole === 'OWNER' || inviteRole === 'ACCOUNTANT'}
                    onChange={(e) => setInviteStoreId(e.target.value)}
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-xs text-[#F8FAFC] disabled:opacity-60"
                  >
                    {inviteRole === 'OWNER' || inviteRole === 'ACCOUNTANT' ? (
                      <option value="">All Org Stores (Required)</option>
                    ) : (
                      stores.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name}
                        </option>
                      ))
                    )}
                  </select>
                </div>
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setInviteOpen(false)}
                  className="min-h-11 rounded-lg border border-[#334155] bg-[#1E293B] px-4 py-2 text-xs font-semibold"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={inviting}
                  className="min-h-11 rounded-lg bg-[#EF4444] px-4 py-2 text-xs font-bold text-black disabled:opacity-50"
                >
                  {inviting ? 'Sending…' : 'Send Invite'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
