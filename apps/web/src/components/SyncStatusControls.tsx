import {
  AlertTriangle,
  CheckCircle2,
  CloudOff,
  Loader2,
  RefreshCw,
  XCircle,
} from 'lucide-react';
import { useSync } from '../lib/sync-engine.js';

export function SyncStatusControls() {
  const {
    isOnline,
    isSyncing,
    queuedCommands,
    conflictCommands,
    rejectedCommands,
    openDrawer,
    syncNow,
  } = useSync();

  const queuedCount = queuedCommands.length;
  const conflictCount = conflictCommands.length;
  const rejectedCount = rejectedCommands.length;

  let badgeStyle =
    'border-emerald-500/40 bg-emerald-950/50 text-emerald-200 hover:bg-emerald-950/80';
  let label = 'Online · Synced';
  let Icon = CheckCircle2;
  let targetTab: 'conflicts' | 'queue' = 'queue';

  if (conflictCount > 0) {
    badgeStyle = 'border-[#EF4444] bg-[#EF4444]/15 text-red-200 hover:bg-[#EF4444]/25';
    label = `${conflictCount} conflict${conflictCount > 1 ? 's' : ''} — review`;
    Icon = AlertTriangle;
    targetTab = 'conflicts';
  } else if (rejectedCount > 0) {
    badgeStyle = 'border-red-500/50 bg-red-950/60 text-red-200 hover:bg-red-950/80';
    label = `${rejectedCount} rejected — fix`;
    Icon = XCircle;
    targetTab = 'queue';
  } else if (isSyncing) {
    badgeStyle = 'border-sky-500/40 bg-sky-950/50 text-sky-200 hover:bg-sky-950/80';
    label = `Syncing ${queuedCount}…`;
    Icon = Loader2;
    targetTab = 'queue';
  } else if (!isOnline) {
    badgeStyle = 'border-amber-500/50 bg-amber-950/50 text-amber-200 hover:bg-amber-950/80';
    label = queuedCount > 0 ? `Offline · ${queuedCount} queued` : 'Offline';
    Icon = CloudOff;
    targetTab = 'queue';
  } else if (queuedCount > 0) {
    badgeStyle = 'border-amber-500/50 bg-amber-950/50 text-amber-200 hover:bg-amber-950/80';
    label = `Online · ${queuedCount} queued`;
    Icon = CloudOff;
    targetTab = 'queue';
  }

  return (
    <div className="flex items-center gap-1.5 sm:gap-2">
      <button
        type="button"
        onClick={() => openDrawer(targetTab)}
        aria-label={`Sync status: ${label}`}
        className={`inline-flex min-h-11 items-center gap-1.5 sm:gap-2 rounded-lg border px-2.5 sm:px-3 py-2 text-xs font-semibold transition-colors tabular-nums ${badgeStyle}`}
      >
        <Icon className={`h-4 w-4 shrink-0 ${isSyncing ? 'animate-spin' : ''}`} />
        <span className="hidden sm:inline">{label}</span>
      </button>

      <button
        type="button"
        onClick={() => void syncNow()}
        disabled={!isOnline || isSyncing}
        aria-label="Sync now"
        className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-[#334155] bg-[#1E293B] px-2.5 sm:px-3 py-2 text-xs font-semibold text-[#F8FAFC] transition-colors hover:bg-[#334155] disabled:opacity-50"
      >
        <RefreshCw className={`h-4 w-4 ${isSyncing ? 'animate-spin' : ''}`} />
        <span className="hidden sm:inline">Sync now</span>
      </button>
    </div>
  );
}
