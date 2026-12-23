import {
  AlertTriangle,
  CheckCircle2,
  RefreshCw,
  ShieldAlert,
  Trash2,
  X,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { useAuth } from '../lib/auth.js';
import { formatDateTimeShort, formatQty } from '../lib/format.js';
import { extractConflictAvailableQty, useSync } from '../lib/sync-engine.js';
import type { OfflineCommandRecord } from '../lib/types.js';

function ConflictCard({
  cmd,
  canOverride,
  onResolve,
  onRetry,
  onDiscard,
}: {
  cmd: OfflineCommandRecord;
  canOverride: boolean;
  onResolve: (
    commandId: string,
    action: 'ADJUST_QTY' | 'PARTIAL' | 'VOID' | 'OVERRIDE',
    opts?: {
      reason?: string;
      adjustedItems?: Array<{ productId: string; inputUnit: string; inputQuantity: string }>;
    },
  ) => Promise<void>;
  onRetry: (commandId: string) => Promise<void>;
  onDiscard: (commandId: string) => Promise<void>;
}) {
  const conflict = cmd.conflict;
  const availableQty = extractConflictAvailableQty(conflict);
  const isCreditConflict = conflict?.code === 'CREDIT_LIMIT_EXCEEDED';
  const isStockConflict = !isCreditConflict && conflict?.code === 'INSUFFICIENT_STOCK';
  const canAdjustQty =
    (isStockConflict || isCreditConflict) &&
    Boolean(conflict?.suggestedResolutions.includes('ADJUST_QTY'));
  const canPartial = Boolean(conflict?.suggestedResolutions.includes('PARTIAL'));
  const rawItems = Array.isArray(cmd.payload.items)
    ? (cmd.payload.items as Array<{
        productId: string;
        inputUnit: string;
        inputQuantity: string;
        discountMinor?: number;
      }>)
    : [];

  const [lineQtys, setLineQtys] = useState<string[]>(() =>
    rawItems.map((it) => it.inputQuantity),
  );
  const [reasonNote, setReasonNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  const targetProductId =
    typeof conflict?.expected?.productId === 'string'
      ? conflict.expected.productId
      : rawItems[0]?.productId ?? '';

  useEffect(() => {
    const items = Array.isArray(cmd.payload.items)
      ? (cmd.payload.items as Array<{
          productId: string;
          inputUnit: string;
          inputQuantity: string;
        }>)
      : [];
    setLineQtys(
      items.map((it, idx) =>
        availableQty && (it.productId === targetProductId || idx === 0)
          ? availableQty
          : it.inputQuantity,
      ),
    );
  }, [cmd.commandId, cmd.payload.items, availableQty, targetProductId]);

  const handleAdjust = async () => {
    setSubmitting(true);
    setErrMsg(null);
    try {
      const adjustedItems = rawItems
        .map((it, idx) => ({
          ...it,
          inputQuantity: (lineQtys[idx] ?? it.inputQuantity).trim(),
        }))
        .filter((it) => Number(it.inputQuantity) > 0);
      if (adjustedItems.length === 0) {
        setErrMsg('Keep at least one line with quantity > 0, or click Void / Discard.');
        return;
      }
      await onResolve(cmd.commandId, 'ADJUST_QTY', { adjustedItems });
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : 'Failed to adjust quantity');
    } finally {
      setSubmitting(false);
    }
  };

  const handleAction = async (action: 'PARTIAL' | 'VOID' | 'OVERRIDE') => {
    if ((action === 'VOID' || action === 'OVERRIDE') && reasonNote.trim().length < 3) {
      setErrMsg('Enter a short reason (min 3 characters) before submitting.');
      return;
    }
    setSubmitting(true);
    setErrMsg(null);
    try {
      await onResolve(cmd.commandId, action, {
        reason: reasonNote.trim() || `${action} confirmed from Conflict Drawer`,
      });
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : `Failed to execute ${action}`);
    } finally {
      setSubmitting(false);
    }
  };

  const handleRetry = async () => {
    setSubmitting(true);
    setErrMsg(null);
    try {
      await onRetry(cmd.commandId);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : 'Retry failed');
    } finally {
      setSubmitting(false);
    }
  };

  const handleLocalDiscard = async () => {
    setSubmitting(true);
    setErrMsg(null);
    try {
      await onDiscard(cmd.commandId);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : 'Discard failed');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="rounded-xl border border-[#EF4444]/60 bg-[#0E1223] p-4 space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-[#EF4444]">
            <AlertTriangle className="h-4 w-4" />
            <span>{conflict?.code ?? 'SYNC_CONFLICT'}</span>
          </div>
          <p className="mt-1 font-mono text-xs text-[#94A3B8] tabular-nums">
            {cmd.commandId} · {formatDateTimeShort(cmd.clientCreatedAt)}
          </p>
        </div>
        <span className="rounded bg-[#1E293B] px-2 py-0.5 text-xs font-semibold text-[#F8FAFC]">
          {cmd.type}
        </span>
      </div>

      <p className="text-sm text-[#F8FAFC]">
        {conflict?.message ?? cmd.lastError ?? 'Server rejected command due to state conflict.'}
      </p>

      {conflict && (
        <div className="grid grid-cols-2 gap-3 rounded-lg border border-[#334155] bg-[#020617] p-3 text-xs">
          <div>
            <p className="font-semibold uppercase tracking-wider text-[#94A3B8]">Expected</p>
            <dl className="mt-1.5 space-y-1 tabular-nums">
              {Object.entries(conflict.expected).map(([k, v]) => (
                <div key={k} className="flex justify-between gap-2">
                  <dt className="text-[#94A3B8]">{k}</dt>
                  <dd className="font-semibold text-[#F8FAFC]">{String(v)}</dd>
                </div>
              ))}
            </dl>
          </div>
          <div>
            <p className="font-semibold uppercase tracking-wider text-[#94A3B8]">Actual Server</p>
            <dl className="mt-1.5 space-y-1 tabular-nums">
              {Object.entries(conflict.actual).map(([k, v]) => (
                <div key={k} className="flex justify-between gap-2">
                  <dt className="text-[#94A3B8]">{k}</dt>
                  <dd className="font-semibold text-amber-300">{String(v)}</dd>
                </div>
              ))}
            </dl>
          </div>
        </div>
      )}

      {canAdjustQty && rawItems.length > 0 && (
        <div className="rounded-lg border border-[#334155] bg-[#0F172A] p-3 space-y-2.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-[#F8FAFC]">
              Adjust line quantities
              {availableQty ? ` (server available: ${formatQty(availableQty)})` : ''}
            </span>
            <button
              type="button"
              disabled={submitting}
              onClick={() => void handleAdjust()}
              className="min-h-11 rounded-lg bg-[#EF4444] px-3 py-2 text-xs font-bold text-black transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              Apply Adjusted Qty
            </button>
          </div>
          <div className="space-y-1.5">
            {rawItems.map((it, idx) => (
              <div
                key={`${it.productId}-${it.inputUnit}-${idx}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded border border-[#334155] bg-[#020617] px-2.5 py-1.5 text-xs"
              >
                <span className="font-mono text-[#94A3B8]">
                  {it.productId.slice(0, 8)}… ({it.inputUnit}) · orig {it.inputQuantity}
                </span>
                <input
                  id={`adjust-${cmd.commandId}-${idx}`}
                  aria-label={`Adjusted quantity for line ${idx + 1}`}
                  type="text"
                  inputMode="decimal"
                  value={lineQtys[idx] ?? it.inputQuantity}
                  onChange={(e) =>
                    setLineQtys((prev) =>
                      prev.map((v, i) => (i === idx ? e.target.value : v)),
                    )
                  }
                  className="w-24 rounded-lg border border-[#334155] bg-[#0E1223] px-2 py-1.5 text-sm text-[#F8FAFC] tabular-nums focus:border-white focus:outline-none"
                />
              </div>
            ))}
          </div>
        </div>
      )}

      <div>
        <label
          htmlFor={`reason-${cmd.commandId}`}
          className="block text-xs font-medium text-[#94A3B8]"
        >
          Resolution / Void / Override Reason
        </label>
        <input
          id={`reason-${cmd.commandId}`}
          type="text"
          value={reasonNote}
          onChange={(e) => setReasonNote(e.target.value)}
          placeholder="e.g., Customer took remaining stock / Voided duplicate"
          className="mt-1 w-full rounded-lg border border-[#334155] bg-[#020617] px-3 py-2 text-sm text-[#F8FAFC] placeholder:text-[#64748B] focus:border-white focus:outline-none"
        />
      </div>

      {errMsg && (
        <p role="alert" className="text-xs font-semibold text-[#EF4444]">
          {errMsg}
        </p>
      )}

      <div className="flex flex-wrap gap-2 pt-1">
        {canPartial && (
          <button
            type="button"
            disabled={submitting}
            onClick={() => void handleAction('PARTIAL')}
            className="min-h-11 rounded-lg border border-[#334155] bg-[#1E293B] px-3 py-2 text-xs font-semibold text-[#F8FAFC] hover:bg-[#334155] disabled:opacity-50"
          >
            Sell Partial
          </button>
        )}

        <button
          type="button"
          disabled={submitting}
          onClick={() => void handleRetry()}
          className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-[#334155] bg-[#1E293B] px-3 py-2 text-xs font-semibold text-[#F8FAFC] hover:bg-[#334155] disabled:opacity-50"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          Retry
        </button>

        <button
          type="button"
          disabled={submitting}
          onClick={() =>
            conflict ? void handleAction('VOID') : void handleLocalDiscard()
          }
          className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-red-500/40 bg-red-950/40 px-3 py-2 text-xs font-semibold text-red-200 hover:bg-red-950/70 disabled:opacity-50"
        >
          <Trash2 className="h-3.5 w-3.5" />
          Void / Discard
        </button>

        {canOverride ? (
          <button
            type="button"
            disabled={submitting}
            onClick={() => void handleAction('OVERRIDE')}
            className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-amber-500/50 bg-amber-950/40 px-3 py-2 text-xs font-semibold text-amber-200 hover:bg-amber-950/70 disabled:opacity-50"
          >
            <ShieldAlert className="h-3.5 w-3.5" />
            Supervisor Override
          </button>
        ) : (
          <span
            title="Supervisor Override requires Manager or Owner"
            className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-[#334155] bg-[#0F172A] px-3 py-2 text-xs text-[#64748B]"
          >
            <ShieldAlert className="h-3.5 w-3.5" />
            Override requires Manager/Owner
          </span>
        )}
      </div>
    </div>
  );
}

export function ConflictDrawer() {
  const { hasRole } = useAuth();
  const {
    drawerOpen,
    drawerTab,
    openDrawer,
    closeDrawer,
    queuedCommands,
    conflictCommands,
    rejectedCommands,
    lastSyncedAt,
    lastSyncMessage,
    isSyncing,
    isOnline,
    syncNow,
    resolveConflict,
    retryCommand,
    discardCommand,
  } = useSync();

  useEffect(() => {
    if (!drawerOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        closeDrawer();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [drawerOpen, closeDrawer]);

  if (!drawerOpen) return null;

  const canOverride = hasRole('OWNER', 'MANAGER');
  const queueAndRejected = [...queuedCommands, ...rejectedCommands];

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/70 backdrop-blur-xs no-print"
      role="dialog"
      aria-modal="true"
      aria-labelledby="sync-drawer-title"
    >
      <div className="flex h-full w-full max-w-xl flex-col border-l border-[#334155] bg-[#020617] text-[#F8FAFC] shadow-2xl">
        <div className="flex items-center justify-between border-b border-[#334155] bg-[#0E1223] px-5 py-4">
          <div>
            <h2 id="sync-drawer-title" className="font-heading text-lg font-bold">
              Offline Sync Queue &amp; Conflicts
            </h2>
            <p className="mt-0.5 text-xs text-[#94A3B8] tabular-nums">
              {lastSyncedAt
                ? `Last synced: ${formatDateTimeShort(lastSyncedAt)}`
                : 'Not yet synced in this session'}
            </p>
          </div>
          <button
            type="button"
            onClick={closeDrawer}
            aria-label="Close sync drawer"
            className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-[#334155] bg-[#1E293B] text-[#F8FAFC] hover:bg-[#334155]"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="flex items-center justify-between border-b border-[#334155] bg-[#0F172A] px-5 py-2.5">
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => openDrawer('conflicts')}
              className={`min-h-11 rounded-lg px-3 py-2 text-xs font-semibold transition-colors tabular-nums ${
                drawerTab === 'conflicts'
                  ? 'bg-[#EF4444] text-black'
                  : 'bg-[#1E293B] text-[#F8FAFC] hover:bg-[#334155]'
              }`}
            >
              Conflicts ({conflictCommands.length})
            </button>
            <button
              type="button"
              onClick={() => openDrawer('queue')}
              className={`min-h-11 rounded-lg px-3 py-2 text-xs font-semibold transition-colors tabular-nums ${
                drawerTab === 'queue'
                  ? 'bg-[#EF4444] text-black'
                  : 'bg-[#1E293B] text-[#F8FAFC] hover:bg-[#334155]'
              }`}
            >
              Queue &amp; Rejected ({queueAndRejected.length})
            </button>
          </div>

          <button
            type="button"
            disabled={!isOnline || isSyncing}
            onClick={() => void syncNow()}
            className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-[#334155] bg-[#1E293B] px-3 py-2 text-xs font-semibold text-[#F8FAFC] hover:bg-[#334155] disabled:opacity-50"
          >
            <RefreshCw className={`h-4 w-4 ${isSyncing ? 'animate-spin' : ''}`} />
            Sync now
          </button>
        </div>

        {lastSyncMessage && (
          <div className="border-b border-[#334155] bg-[#0E1223] px-5 py-2.5 text-xs text-[#94A3B8]">
            {lastSyncMessage}
          </div>
        )}

        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {drawerTab === 'conflicts' ? (
            conflictCommands.length === 0 ? (
              <div className="flex flex-col items-center justify-center rounded-xl border border-[#334155] bg-[#0E1223] py-12 text-center">
                <CheckCircle2 className="h-8 w-8 text-emerald-400" />
                <p className="mt-3 font-heading text-base font-semibold">No pending conflicts</p>
                <p className="mt-1 max-w-xs text-xs text-[#94A3B8]">
                  All offline commands match server inventory and credit limits.
                </p>
              </div>
            ) : (
              conflictCommands.map((cmd) => (
                <ConflictCard
                  key={cmd.commandId}
                  cmd={cmd}
                  canOverride={canOverride}
                  onResolve={resolveConflict}
                  onRetry={retryCommand}
                  onDiscard={discardCommand}
                />
              ))
            )
          ) : queueAndRejected.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-xl border border-[#334155] bg-[#0E1223] py-12 text-center">
              <CheckCircle2 className="h-8 w-8 text-emerald-400" />
              <p className="mt-3 font-heading text-base font-semibold">Pending queue is empty</p>
              <p className="mt-1 max-w-xs text-xs text-[#94A3B8]">
                Offline POS sales queue here with monotonic device sequence IDs.
              </p>
            </div>
          ) : (
            queueAndRejected.map((cmd) => (
              <div
                key={cmd.commandId}
                className="rounded-xl border border-[#334155] bg-[#0E1223] p-4 space-y-2.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <span
                      className={`inline-block rounded px-2 py-0.5 text-xs font-bold ${
                        cmd.status === 'REJECTED'
                          ? 'bg-red-950 text-red-300'
                          : 'bg-amber-950 text-amber-300'
                      }`}
                    >
                      {cmd.status}
                    </span>
                    <p className="mt-1 font-mono text-xs text-[#94A3B8] tabular-nums">
                      {cmd.commandId} · seq #{cmd.deviceSeq}
                    </p>
                  </div>
                  <span className="text-xs text-[#94A3B8] tabular-nums">
                    {formatDateTimeShort(cmd.clientCreatedAt)}
                  </span>
                </div>

                {cmd.lastError && (
                  <p className="text-xs font-medium text-red-300">{cmd.lastError}</p>
                )}

                <div className="flex flex-wrap gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => void retryCommand(cmd.commandId)}
                    className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-[#334155] bg-[#1E293B] px-3 py-2 text-xs font-semibold text-[#F8FAFC] hover:bg-[#334155]"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    Retry
                  </button>
                  <button
                    type="button"
                    onClick={() => void discardCommand(cmd.commandId)}
                    className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-red-500/40 bg-red-950/40 px-3 py-2 text-xs font-semibold text-red-200 hover:bg-red-950/70"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    Discard
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
