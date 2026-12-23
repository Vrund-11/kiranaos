import {
  AlertTriangle,
  Bell,
  Check,
  Info,
  RefreshCw,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { api, ApiClientError } from '../lib/api.js';
import { formatDateTimeShort } from '../lib/format.js';
import { useSync } from '../lib/sync-engine.js';
import type { NotificationDto } from '../lib/types.js';

export default function NotificationsPage() {
  const { isOnline } = useSync();
  const [items, setItems] = useState<NotificationDto[]>([]);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadNotifications = useCallback(async () => {
    if (!isOnline) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await api.listNotifications(unreadOnly);
      setItems(res.data ?? []);
    } catch (err) {
      setErrorMsg(
        err instanceof ApiClientError ? err.message : 'Unable to load notifications.',
      );
    } finally {
      setLoading(false);
    }
  }, [isOnline, unreadOnly]);

  useEffect(() => {
    void loadNotifications();
  }, [loadNotifications]);

  const markRead = async (id: string) => {
    try {
      await api.markNotificationRead(id);
      setItems((prev) =>
        prev.map((n) => (n.id === id ? { ...n, readAt: new Date().toISOString() } : n)),
      );
    } catch (err) {
      setErrorMsg(
        err instanceof ApiClientError ? err.message : 'Failed to mark notification as read.',
      );
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-heading text-2xl font-bold">Notifications &amp; Alerts</h1>
          <p className="text-xs text-[#94A3B8]">
            Low stock, expiry warnings, sync conflicts, and transfer reminders
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setUnreadOnly((v) => !v)}
            className={`min-h-11 rounded-lg px-3.5 py-2 text-xs font-semibold ${
              unreadOnly
                ? 'bg-[#EF4444] text-black'
                : 'border border-[#334155] bg-[#0E1223] text-[#F8FAFC]'
            }`}
          >
            {unreadOnly ? 'Showing Unread' : 'Unread Only'}
          </button>
          <button
            type="button"
            onClick={() => void loadNotifications()}
            className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-[#334155] bg-[#0E1223] px-3 py-2 text-xs font-semibold hover:bg-[#1E293B]"
          >
            <RefreshCw className="h-4 w-4" />
            Refresh
          </button>
        </div>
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
        <div className="space-y-2">
          {Array.from({ length: 4 }).map((_, i) => (
            <div
              key={i}
              className="h-20 animate-pulse rounded-xl border border-[#334155] bg-[#0E1223]"
            />
          ))}
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-xl border border-[#334155] bg-[#0E1223] p-10 text-center">
          <Bell className="mx-auto h-8 w-8 text-[#94A3B8]" />
          <p className="mt-3 font-heading text-base font-semibold">All caught up</p>
          <p className="mt-1 text-xs text-[#94A3B8]">No notifications match the current filter.</p>
        </div>
      ) : (
        <div className="space-y-3">
          {items.map((n) => {
            const isCritical = n.severity === 'CRITICAL';
            const isWarn = n.severity === 'WARN';
            const Icon = isCritical || isWarn ? AlertTriangle : Info;
            return (
              <div
                key={n.id}
                className={`rounded-xl border p-4 flex flex-wrap items-start justify-between gap-3 ${
                  n.readAt
                    ? 'border-[#334155] bg-[#0E1223]/60 opacity-80'
                    : 'border-[#334155] bg-[#0E1223]'
                }`}
              >
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[10px] font-bold ${
                        isCritical
                          ? 'bg-red-950/80 text-red-200'
                          : isWarn
                            ? 'bg-amber-950/80 text-amber-200'
                            : 'bg-sky-950/80 text-sky-200'
                      }`}
                    >
                      <Icon className="h-3 w-3" />
                      {n.severity}
                    </span>
                    <span className="font-mono text-[11px] text-[#94A3B8]">{n.type}</span>
                    <span className="text-[11px] text-[#94A3B8] tabular-nums">
                      {formatDateTimeShort(n.createdAt)}
                    </span>
                  </div>
                  <p className="font-heading text-sm font-bold text-[#F8FAFC]">{n.title}</p>
                  <p className="text-xs text-[#94A3B8]">{n.body ?? n.message}</p>
                </div>

                {!n.readAt && (
                  <button
                    type="button"
                    disabled={!isOnline}
                    onClick={() => void markRead(n.id)}
                    className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-[#334155] bg-[#1E293B] px-3 py-2 text-xs font-semibold text-[#F8FAFC] hover:bg-[#334155] disabled:opacity-50"
                  >
                    <Check className="h-3.5 w-3.5" />
                    Mark read
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
