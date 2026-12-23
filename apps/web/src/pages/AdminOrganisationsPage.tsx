import type { TaxMode } from '@kiranaos/contracts';
import {
  AlertTriangle,
  Building2,
  CheckCircle2,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, ApiClientError } from '../lib/api.js';
import { formatDateTimeShort } from '../lib/format.js';
import type { AdminOrganisationDto, DeadLetterJobDto } from '../lib/types.js';

export default function AdminOrganisationsPage() {
  const [orgs, setOrgs] = useState<AdminOrganisationDto[]>([]);
  const [dlq, setDlq] = useState<DeadLetterJobDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [banner, setBanner] = useState<{ tone: 'error' | 'success'; text: string } | null>(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState('');
  const [storeName, setStoreName] = useState('Main Store');
  const [storeCode, setStoreCode] = useState('MAIN');
  const [taxMode, setTaxMode] = useState<TaxMode>('INCLUSIVE');
  const [ownerEmail, setOwnerEmail] = useState('');
  const [ownerFullName, setOwnerFullName] = useState('');
  const [ownerPassword, setOwnerPassword] = useState('');
  const [creating, setCreating] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [orgsRes, dlqRes] = await Promise.all([
        api.adminListOrganisations(),
        api.adminListDlq(),
      ]);
      setOrgs(orgsRes.data ?? []);
      setDlq(dlqRes.data ?? []);
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Unable to load platform console.',
      });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleCreateOrg = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setCreating(true);
    setBanner(null);
    try {
      const created = await api.adminCreateOrganisation({
        name: name.trim(),
        storeName: storeName.trim() || 'Main Store',
        storeCode: storeCode.trim() || 'MAIN',
        taxMode,
        ownerEmail: ownerEmail.trim() || undefined,
        ownerFullName: ownerFullName.trim() || undefined,
        ownerPassword: ownerPassword || undefined,
      });
      setCreateOpen(false);
      setName('');
      setOwnerEmail('');
      setOwnerFullName('');
      setOwnerPassword('');
      const inviteSuffix = created.owner?.inviteToken
        ? ` — Invite link: ${window.location.origin}/accept-invite?token=${created.owner.inviteToken}`
        : '';
      setBanner({
        tone: 'success',
        text: `Provisioned ${created.name} (${created.slug})${inviteSuffix}`,
      });
      await loadData();
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Failed to create organisation.',
      });
    } finally {
      setCreating(false);
    }
  };

  const handleToggleStatus = async (org: AdminOrganisationDto) => {
    const nextStatus = org.status === 'ACTIVE' ? 'SUSPENDED' : 'ACTIVE';
    setBanner(null);
    try {
      await api.adminUpdateOrganisation(org.id, { status: nextStatus });
      setBanner({
        tone: 'success',
        text: `${org.name} status updated to ${nextStatus}.`,
      });
      await loadData();
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Failed to update status.',
      });
    }
  };

  const handleReplayDlq = async (job: DeadLetterJobDto) => {
    setBanner(null);
    try {
      await api.adminReplayDlq(job.id);
      setBanner({
        tone: 'success',
        text: `Requeued DLQ job ${job.jobId} (${job.queueName}).`,
      });
      await loadData();
    } catch (err) {
      setBanner({
        tone: 'error',
        text: err instanceof ApiClientError ? err.message : 'Failed to replay DLQ job.',
      });
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-heading text-2xl font-bold flex items-center gap-2">
            <ShieldCheck className="h-6 w-6 text-[#EF4444]" />
            Platform Organisations &amp; DLQ
          </h1>
          <p className="text-xs text-[#94A3B8]">
            Provision tenant organisations, suspend/activate access, and replay dead-letter worker jobs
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
          <button
            type="button"
            onClick={() => setCreateOpen(true)}
            className="inline-flex min-h-11 items-center gap-1.5 rounded-lg bg-[#EF4444] px-4 py-2 text-xs font-bold text-black hover:opacity-90"
          >
            <Plus className="h-4 w-4" />
            New Organisation
          </button>
        </div>
      </div>

      {banner && (
        <div
          role={banner.tone === 'error' ? 'alert' : 'status'}
          className={`flex items-center gap-2 rounded-lg border px-4 py-3 text-xs font-semibold break-all ${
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

      <section className="space-y-3">
        <h2 className="font-heading text-base font-bold flex items-center gap-2">
          <Building2 className="h-4 w-4 text-[#EF4444]" />
          Tenant Organisations ({orgs.length})
        </h2>
        <div className="overflow-x-auto rounded-xl border border-[#334155] bg-[#0E1223]">
          <table className="w-full text-left text-xs tabular-nums">
            <thead>
              <tr className="border-b border-[#334155] bg-[#0F172A] text-[#94A3B8]">
                <th scope="col" className="px-4 py-3 font-semibold">Organisation</th>
                <th scope="col" className="px-4 py-3 font-semibold">Slug</th>
                <th scope="col" className="px-4 py-3 font-semibold">Tax / TZ</th>
                <th scope="col" className="px-4 py-3 text-right font-semibold">Stores</th>
                <th scope="col" className="px-4 py-3 text-right font-semibold">Staff</th>
                <th scope="col" className="px-4 py-3 font-semibold">Status</th>
                <th scope="col" className="px-4 py-3 text-right font-semibold">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1E293B]">
              {loading ? (
                <tr>
                  <td colSpan={7} className="px-4 py-6 text-center text-[#94A3B8]">
                    Loading organisations…
                  </td>
                </tr>
              ) : orgs.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-6 text-center text-[#94A3B8]">
                    No organisations provisioned.
                  </td>
                </tr>
              ) : (
                orgs.map((o) => (
                  <tr key={o.id}>
                    <td className="px-4 py-3 font-semibold text-[#F8FAFC]">{o.name}</td>
                    <td className="px-4 py-3 font-mono text-[#94A3B8]">{o.slug}</td>
                    <td className="px-4 py-3 text-[#94A3B8]">
                      {o.taxMode} · {o.timezone}
                    </td>
                    <td className="px-4 py-3 text-right">{o.storeCount ?? 0}</td>
                    <td className="px-4 py-3 text-right">{o.activeMemberCount ?? 0}</td>
                    <td className="px-4 py-3">
                      <span
                        className={`rounded px-2 py-0.5 text-[10px] font-bold ${
                          o.status === 'ACTIVE'
                            ? 'bg-emerald-950/60 text-emerald-300'
                            : 'bg-red-950/70 text-red-300'
                        }`}
                      >
                        {o.status}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-right">
                      <button
                        type="button"
                        onClick={() => void handleToggleStatus(o)}
                        className="min-h-11 rounded-lg border border-[#334155] bg-[#1E293B] px-3 py-1.5 text-xs font-semibold hover:bg-[#334155]"
                      >
                        {o.status === 'ACTIVE' ? 'Suspend' : 'Activate'}
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="space-y-3">
        <h2 className="font-heading text-base font-bold">Dead-Letter Queue ({dlq.length})</h2>
        <div className="overflow-x-auto rounded-xl border border-[#334155] bg-[#0E1223]">
          <table className="w-full text-left text-xs tabular-nums">
            <thead>
              <tr className="border-b border-[#334155] bg-[#0F172A] text-[#94A3B8]">
                <th scope="col" className="px-4 py-3 font-semibold">Queue / Job</th>
                <th scope="col" className="px-4 py-3 font-semibold">Event</th>
                <th scope="col" className="px-4 py-3 font-semibold">Error</th>
                <th scope="col" className="px-4 py-3 font-semibold">Failed At</th>
                <th scope="col" className="px-4 py-3 text-right font-semibold">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1E293B]">
              {dlq.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-4 py-6 text-center text-emerald-300">
                    Zero dead-letter jobs. All worker queues healthy.
                  </td>
                </tr>
              ) : (
                dlq.map((job) => (
                  <tr key={job.id}>
                    <td className="px-4 py-3">
                      <p className="font-semibold text-[#F8FAFC]">{job.queueName}</p>
                      <p className="font-mono text-[11px] text-[#94A3B8]">{job.jobId}</p>
                    </td>
                    <td className="px-4 py-3 font-mono">{job.eventType ?? '—'}</td>
                    <td className="px-4 py-3 text-red-300">{job.lastError ?? '—'}</td>
                    <td className="px-4 py-3 text-[#94A3B8]">
                      {formatDateTimeShort(job.createdAt)}
                    </td>
                    <td className="px-4 py-3 text-right">
                      <button
                        type="button"
                        onClick={() => void handleReplayDlq(job)}
                        className="inline-flex min-h-11 items-center gap-1.5 rounded-lg bg-[#EF4444] px-3 py-1.5 text-xs font-bold text-black hover:opacity-90"
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                        Replay
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {createOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="admin-org-title"
        >
          <div className="w-full max-w-md rounded-xl border border-[#334155] bg-[#0E1223] p-5 text-[#F8FAFC]">
            <div className="flex items-center justify-between border-b border-[#334155] pb-3">
              <h2 id="admin-org-title" className="font-heading text-lg font-bold">
                Provision New Organisation
              </h2>
              <button
                type="button"
                onClick={() => setCreateOpen(false)}
                aria-label="Close modal"
                className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-[#334155] bg-[#1E293B]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={(e) => void handleCreateOrg(e)} className="mt-4 space-y-3">
              <div>
                <label htmlFor="org-name" className="block text-xs font-semibold text-[#94A3B8]">
                  Organisation Name
                </label>
                <input
                  id="org-name"
                  type="text"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="org-store" className="block text-xs font-semibold text-[#94A3B8]">
                    Store Name
                  </label>
                  <input
                    id="org-store"
                    type="text"
                    value={storeName}
                    onChange={(e) => setStoreName(e.target.value)}
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
                  />
                </div>
                <div>
                  <label htmlFor="org-code" className="block text-xs font-semibold text-[#94A3B8]">
                    Store Code
                  </label>
                  <input
                    id="org-code"
                    type="text"
                    value={storeCode}
                    onChange={(e) => setStoreCode(e.target.value)}
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 font-mono text-sm text-[#F8FAFC]"
                  />
                </div>
              </div>
              <div>
                <label htmlFor="org-tax" className="block text-xs font-semibold text-[#94A3B8]">
                  Tax Mode
                </label>
                <select
                  id="org-tax"
                  value={taxMode}
                  onChange={(e) => setTaxMode(e.target.value as TaxMode)}
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
                >
                  <option value="INCLUSIVE">INCLUSIVE</option>
                  <option value="EXCLUSIVE">EXCLUSIVE</option>
                </select>
              </div>
              <div>
                <label htmlFor="org-owner-email" className="block text-xs font-semibold text-[#94A3B8]">
                  Bootstrap Owner Email (optional)
                </label>
                <input
                  id="org-owner-email"
                  type="email"
                  value={ownerEmail}
                  onChange={(e) => setOwnerEmail(e.target.value)}
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
                />
              </div>
              {ownerEmail.trim() && (
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="org-owner-name" className="block text-xs font-semibold text-[#94A3B8]">
                      Owner Name
                    </label>
                    <input
                      id="org-owner-name"
                      type="text"
                      value={ownerFullName}
                      onChange={(e) => setOwnerFullName(e.target.value)}
                      className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
                    />
                  </div>
                  <div>
                    <label htmlFor="org-owner-pass" className="block text-xs font-semibold text-[#94A3B8]">
                      Initial Password (optional)
                    </label>
                    <input
                      id="org-owner-pass"
                      type="password"
                      value={ownerPassword}
                      onChange={(e) => setOwnerPassword(e.target.value)}
                      placeholder="Leave blank to invite"
                      className="mt-1 min-h-11 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC]"
                    />
                  </div>
                </div>
              )}
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setCreateOpen(false)}
                  className="min-h-11 rounded-lg border border-[#334155] bg-[#1E293B] px-4 py-2 text-xs font-semibold"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={creating}
                  className="min-h-11 rounded-lg bg-[#EF4444] px-4 py-2 text-xs font-bold text-black disabled:opacity-50"
                >
                  {creating ? 'Creating…' : 'Create Organisation'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
