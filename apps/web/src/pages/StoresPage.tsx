import type { TaxMode } from '@kiranaos/contracts';
import { ROLE_ENUM, type Role } from '@kiranaos/contracts';
import {
  AlertTriangle,
  Building2,
  CheckCircle2,
  Copy,
  Edit3,
  Plus,
  RefreshCw,
  ShieldAlert,
  UserX,
  Users,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, ApiClientError } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { useSync } from '../lib/sync-engine.js';
import type { StaffMemberDto, StoreDto } from '../lib/types.js';

export default function StoresPage() {
  const { stores, organisation, refreshStores, refreshOrganisation, hasRole } = useAuth();
  const { isOnline } = useSync();
  const isOwner = hasRole('OWNER');

  const [staff, setStaff] = useState<StaffMemberDto[]>([]);
  const [loadingStaff, setLoadingStaff] = useState(true);
  const [banner, setBanner] = useState<{ tone: 'error' | 'success'; text: string } | null>(null);
  const [latestInviteLink, setLatestInviteLink] = useState<string | null>(null);

  // Org settings state
  const [orgName, setOrgName] = useState('');
  const [orgTaxMode, setOrgTaxMode] = useState<TaxMode>('INCLUSIVE');
  const [orgTimezone, setOrgTimezone] = useState('Asia/Kolkata');
  const [savingOrg, setSavingOrg] = useState(false);

  // Store create/edit state
  const [storeModalOpen, setStoreModalOpen] = useState(false);
  const [editingStore, setEditingStore] = useState<StoreDto | null>(null);
  const [storeCode, setStoreCode] = useState('');
  const [storeName, setStoreName] = useState('');
  const [storeAddress, setStoreAddress] = useState('');
  const [storeTimezone, setStoreTimezone] = useState('Asia/Kolkata');
  const [storeActive, setStoreActive] = useState(true);
  const [savingStore, setSavingStore] = useState(false);

  const [toggleTarget, setToggleTarget] = useState<StoreDto | null>(null);
  const [toggling, setToggling] = useState(false);

  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteName, setInviteName] = useState('');
  const [inviteRole, setInviteRole] = useState<Role>('CASHIER');
  const [inviteStoreId, setInviteStoreId] = useState('');
  const [inviting, setInviting] = useState(false);

  // Staff edit modal
  const [editingMember, setEditingMember] = useState<StaffMemberDto | null>(null);
  const [editRole, setEditRole] = useState<Role>('CASHIER');
  const [editStoreId, setEditStoreId] = useState('');
  const [savingMember, setSavingMember] = useState(false);

  useEffect(() => {
    if (organisation) {
      setOrgName(organisation.name);
      setOrgTaxMode(organisation.taxMode);
      setOrgTimezone(organisation.timezone);
    }
  }, [organisation]);

  const loadData = useCallback(async () => {
    setLoadingStaff(true);
    try {
      await Promise.all([refreshStores(), refreshOrganisation()]);
      const staffRes = await api.listStaff();
      setStaff(staffRes.data ?? []);
    } catch (err) {
      if (err instanceof ApiClientError && err.status !== 403) {
        setBanner({ tone: 'error', text: err.message });
      }
    } finally {
      setLoadingStaff(false);
    }
  }, [refreshStores, refreshOrganisation]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleSaveOrg = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgName.trim()) return;
    setSavingOrg(true);
    setBanner(null);
    try {
      await api.updateOrganisation({
        name: orgName.trim(),
        taxMode: orgTaxMode,
        timezone: orgTimezone.trim() || 'Asia/Kolkata',
      });
      await refreshOrganisation();
      setBanner({ tone: 'success', text: 'Organisation settings updated.' });
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Unable to update organisation.',
      });
    } finally {
      setSavingOrg(false);
    }
  };

  const openCreateStoreModal = () => {
    setEditingStore(null);
    setStoreCode('');
    setStoreName('');
    setStoreAddress('');
    setStoreTimezone(organisation?.timezone ?? 'Asia/Kolkata');
    setStoreActive(true);
    setStoreModalOpen(true);
  };

  const openEditStoreModal = (s: StoreDto) => {
    setEditingStore(s);
    setStoreCode(s.code);
    setStoreName(s.name);
    setStoreAddress(s.address ?? '');
    setStoreTimezone(s.timezone);
    setStoreActive(s.active);
    setStoreModalOpen(true);
  };

  const handleSaveStore = async (e: FormEvent) => {
    e.preventDefault();
    if (!storeName.trim() || (!editingStore && !storeCode.trim())) return;
    setSavingStore(true);
    setBanner(null);
    try {
      if (editingStore) {
        const updated = await api.updateStore(editingStore.id, {
          name: storeName.trim(),
          address: storeAddress.trim() || null,
          timezone: storeTimezone.trim() || 'Asia/Kolkata',
          active: storeActive,
        });
        setBanner({ tone: 'success', text: `Updated store ${updated.name}.` });
      } else {
        const created = await api.createStore({
          code: storeCode.trim(),
          name: storeName.trim(),
          address: storeAddress.trim() || undefined,
          timezone: storeTimezone.trim() || 'Asia/Kolkata',
          allowNegativeStock: false,
        });
        setBanner({ tone: 'success', text: `Created store ${created.name} (${created.code}).` });
      }
      setStoreModalOpen(false);
      await refreshStores();
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Unable to save store.',
      });
    } finally {
      setSavingStore(false);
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
      const created = await api.inviteStaff({
        email: inviteEmail.trim(),
        fullName: inviteName.trim(),
        role: inviteRole,
        storeId: resolvedStoreId,
      });
      setInviteOpen(false);
      setInviteEmail('');
      setInviteName('');
      if (created.inviteToken) {
        const link = `${window.location.origin}/accept-invite?token=${encodeURIComponent(created.inviteToken)}`;
        setLatestInviteLink(link);
      }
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

  const handleSaveMember = async (e: FormEvent) => {
    e.preventDefault();
    if (!editingMember) return;
    const isOrgWideRole = editRole === 'OWNER' || editRole === 'ACCOUNTANT';
    const resolvedStoreId = isOrgWideRole ? null : editStoreId;
    if (!isOrgWideRole && !resolvedStoreId) {
      setBanner({ tone: 'error', text: `Role ${editRole} requires a store.` });
      return;
    }
    setSavingMember(true);
    setBanner(null);
    try {
      await api.updateStaffMembership(editingMember.id, {
        role: editRole,
        storeId: resolvedStoreId,
      });
      setEditingMember(null);
      setBanner({ tone: 'success', text: `Updated access for ${editingMember.fullName}.` });
      await loadData();
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Unable to update staff membership.',
      });
    } finally {
      setSavingMember(false);
    }
  };

  const handleRevokeMember = async (m: StaffMemberDto) => {
    setBanner(null);
    try {
      await api.updateStaffMembership(m.id, { status: 'REVOKED' });
      setBanner({ tone: 'success', text: `Revoked access for ${m.fullName}.` });
      await loadData();
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Unable to revoke staff membership.',
      });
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
                onClick={openCreateStoreModal}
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

      {latestInviteLink && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-emerald-500/50 bg-emerald-950/30 p-4 text-xs">
          <div className="min-w-0 flex-1">
            <p className="font-bold text-emerald-200">Shareable Staff Invite Link</p>
            <p className="mt-1 truncate font-mono text-[#F8FAFC]">{latestInviteLink}</p>
          </div>
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard?.writeText(latestInviteLink);
              setBanner({ tone: 'success', text: 'Invite link copied to clipboard.' });
            }}
            className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-[#334155] bg-[#1E293B] px-3 py-2 font-semibold hover:bg-[#334155]"
          >
            <Copy className="h-4 w-4" />
            Copy Link
          </button>
        </div>
      )}

      {organisation && (
        <section className="rounded-xl border border-[#334155] bg-[#0E1223] p-4 space-y-3">
          <h2 className="font-heading text-base font-bold">Organisation Settings</h2>
          <form onSubmit={(e) => void handleSaveOrg(e)} className="grid gap-3 sm:grid-cols-12">
            <div className="sm:col-span-4">
              <label htmlFor="org-set-name" className="block text-xs font-semibold text-[#94A3B8]">
                Organisation Name
              </label>
              <input
                id="org-set-name"
                type="text"
                disabled={!isOwner}
                value={orgName}
                onChange={(e) => setOrgName(e.target.value)}
                className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-xs text-[#F8FAFC] disabled:opacity-60"
              />
            </div>
            <div className="sm:col-span-3">
              <label htmlFor="org-set-tax" className="block text-xs font-semibold text-[#94A3B8]">
                Tax Mode
              </label>
              <select
                id="org-set-tax"
                disabled={!isOwner}
                value={orgTaxMode}
                onChange={(e) => setOrgTaxMode(e.target.value as TaxMode)}
                className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-xs text-[#F8FAFC] disabled:opacity-60"
              >
                <option value="INCLUSIVE">INCLUSIVE</option>
                <option value="EXCLUSIVE">EXCLUSIVE</option>
              </select>
            </div>
            <div className="sm:col-span-3">
              <label htmlFor="org-set-tz" className="block text-xs font-semibold text-[#94A3B8]">
                Timezone
              </label>
              <input
                id="org-set-tz"
                type="text"
                disabled={!isOwner}
                value={orgTimezone}
                onChange={(e) => setOrgTimezone(e.target.value)}
                className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 font-mono text-xs text-[#F8FAFC] disabled:opacity-60"
              />
            </div>
            {isOwner && (
              <div className="flex items-end sm:col-span-2">
                <button
                  type="submit"
                  disabled={!isOnline || savingOrg}
                  className="min-h-11 w-full rounded-lg bg-[#EF4444] px-3 py-2 text-xs font-bold text-black disabled:opacity-50"
                >
                  {savingOrg ? 'Saving…' : 'Save Org'}
                </button>
              </div>
            )}
          </form>
        </section>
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
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={!isOnline}
                      onClick={() => openEditStoreModal(s)}
                      className="min-h-11 rounded-lg border border-[#334155] bg-[#1E293B] px-2.5 py-1.5 text-xs font-semibold hover:bg-[#334155] disabled:opacity-50"
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      disabled={!isOnline}
                      onClick={() => setToggleTarget(s)}
                      className="min-h-11 rounded-lg border border-[#334155] bg-[#1E293B] px-2.5 py-1.5 text-xs font-semibold hover:bg-[#334155] disabled:opacity-50"
                    >
                      Policy
                    </button>
                  </div>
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
                {isOwner && <th scope="col" className="px-4 py-3 text-right font-semibold">Actions</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1E293B]">
              {loadingStaff ? (
                <tr>
                  <td colSpan={isOwner ? 6 : 5} className="px-4 py-6 text-center text-[#94A3B8]">
                    Loading staff directory…
                  </td>
                </tr>
              ) : staff.length === 0 ? (
                <tr>
                  <td colSpan={isOwner ? 6 : 5} className="px-4 py-6 text-center text-[#94A3B8]">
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
                              : m.status === 'REVOKED'
                                ? 'bg-red-950/60 text-red-300'
                                : 'bg-amber-950/60 text-amber-300'
                          }`}
                        >
                          {m.status}
                        </span>
                      </td>
                      {isOwner && (
                        <td className="px-4 py-3 text-right">
                          {m.status !== 'REVOKED' && (
                            <div className="inline-flex gap-1.5">
                              <button
                                type="button"
                                disabled={!isOnline}
                                onClick={() => {
                                  setEditingMember(m);
                                  setEditRole(m.role);
                                  setEditStoreId(m.storeId ?? stores[0]?.id ?? '');
                                }}
                                className="inline-flex min-h-11 items-center gap-1 rounded-lg border border-[#334155] bg-[#1E293B] px-2.5 py-1.5 text-xs font-semibold hover:bg-[#334155] disabled:opacity-50"
                              >
                                <Edit3 className="h-3.5 w-3.5" />
                                Edit
                              </button>
                              <button
                                type="button"
                                disabled={!isOnline}
                                onClick={() => void handleRevokeMember(m)}
                                className="inline-flex min-h-11 items-center gap-1 rounded-lg border border-red-500/40 bg-red-950/40 px-2.5 py-1.5 text-xs font-semibold text-red-200 hover:bg-red-950/70 disabled:opacity-50"
                              >
                                <UserX className="h-3.5 w-3.5" />
                                Revoke
                              </button>
                            </div>
                          )}
                        </td>
                      )}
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
                {editingStore ? `Edit Store · ${editingStore.code}` : 'Add Store Branch'}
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
            <form onSubmit={(e) => void handleSaveStore(e)} className="mt-4 space-y-3">
              {!editingStore && (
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
              )}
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
              <div>
                <label htmlFor="store-tz" className="block text-xs font-semibold text-[#94A3B8]">
                  Timezone
                </label>
                <input
                  id="store-tz"
                  type="text"
                  value={storeTimezone}
                  onChange={(e) => setStoreTimezone(e.target.value)}
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 font-mono text-sm text-[#F8FAFC]"
                />
              </div>
              {editingStore && (
                <label className="inline-flex items-center gap-2 text-xs cursor-pointer">
                  <input
                    type="checkbox"
                    checked={storeActive}
                    onChange={(e) => setStoreActive(e.target.checked)}
                    className="h-4 w-4 accent-[#EF4444]"
                  />
                  <span>Store Active</span>
                </label>
              )}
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
                  disabled={savingStore}
                  className="min-h-11 rounded-lg bg-[#EF4444] px-4 py-2 text-xs font-bold text-black disabled:opacity-50"
                >
                  {savingStore ? 'Saving…' : editingStore ? 'Save Changes' : 'Create Store'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {editingMember && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="edit-member-title"
        >
          <div className="w-full max-w-md rounded-xl border border-[#334155] bg-[#0E1223] p-5 text-[#F8FAFC]">
            <div className="flex items-center justify-between border-b border-[#334155] pb-3">
              <h2 id="edit-member-title" className="font-heading text-lg font-bold">
                Edit Staff Access · {editingMember.fullName}
              </h2>
              <button
                type="button"
                onClick={() => setEditingMember(null)}
                aria-label="Close staff modal"
                className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-[#334155] bg-[#1E293B]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={(e) => void handleSaveMember(e)} className="mt-4 space-y-3">
              <div>
                <label htmlFor="edit-role" className="block text-xs font-semibold text-[#94A3B8]">
                  Role
                </label>
                <select
                  id="edit-role"
                  value={editRole}
                  onChange={(e) => {
                    const next = e.target.value as Role;
                    setEditRole(next);
                    if (next === 'OWNER' || next === 'ACCOUNTANT') {
                      setEditStoreId('');
                    } else if (!editStoreId) {
                      setEditStoreId(stores[0]?.id ?? '');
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
                <label htmlFor="edit-store" className="block text-xs font-semibold text-[#94A3B8]">
                  Store Scope
                </label>
                <select
                  id="edit-store"
                  disabled={editRole === 'OWNER' || editRole === 'ACCOUNTANT'}
                  value={editRole === 'OWNER' || editRole === 'ACCOUNTANT' ? '' : editStoreId}
                  onChange={(e) => setEditStoreId(e.target.value)}
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-xs text-[#F8FAFC] disabled:opacity-60"
                >
                  {editRole === 'OWNER' || editRole === 'ACCOUNTANT' ? (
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
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setEditingMember(null)}
                  className="min-h-11 rounded-lg border border-[#334155] bg-[#1E293B] px-4 py-2 text-xs font-semibold"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingMember}
                  className="min-h-11 rounded-lg bg-[#EF4444] px-4 py-2 text-xs font-bold text-black disabled:opacity-50"
                >
                  {savingMember ? 'Saving…' : 'Save Access'}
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
