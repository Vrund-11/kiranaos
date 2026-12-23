import type { Logger } from 'pino';
import type { Queryable } from '../db.js';

export const DEFAULT_CLEANUP_RETENTION = {
  idempotencyHours: 48,
  outboxDays: 7,
  refreshSessionDays: 30,
  tempUploadHours: 24,
} as const;

export interface CleanupJobPayload {
  idempotencyHours?: number;
  outboxDays?: number;
  refreshSessionDays?: number;
  tempUploadHours?: number;
}

export interface CleanupResult {
  deletedIdempotencyKeys: number;
  deletedOutboxEvents: number;
  deletedRefreshSessions: number;
  deletedTempUploads: number;
  deletedObjectKeys: string[];
}

export async function handleCleanup(
  deps: {
    db: Queryable;
    logger: Logger;
    deleteStorageObject?: (objectKey: string) => Promise<void>;
  },
  payload: CleanupJobPayload = {},
): Promise<CleanupResult> {
  const idempotencyHours = payload.idempotencyHours ?? DEFAULT_CLEANUP_RETENTION.idempotencyHours;
  const outboxDays = payload.outboxDays ?? DEFAULT_CLEANUP_RETENTION.outboxDays;
  const refreshSessionDays =
    payload.refreshSessionDays ?? DEFAULT_CLEANUP_RETENTION.refreshSessionDays;
  const tempUploadHours = payload.tempUploadHours ?? DEFAULT_CLEANUP_RETENTION.tempUploadHours;

  const idemRes = await deps.db.query(
    `DELETE FROM idempotency_keys
     WHERE expires_at < now() - make_interval(hours => $1)`,
    [idempotencyHours],
  );

  const outboxRes = await deps.db.query(
    `DELETE FROM outbox_events
     WHERE status = 'PUBLISHED'
       AND published_at < now() - make_interval(days => $1)`,
    [outboxDays],
  );

  const sessionsRes = await deps.db.query(
    `DELETE FROM refresh_sessions
     WHERE (revoked_at IS NOT NULL AND revoked_at < now() - make_interval(days => $1))
        OR expires_at < now() - make_interval(days => $1)`,
    [refreshSessionDays],
  );

  const uploadsRes = await deps.db.query<{ id: string; object_key: string }>(
    `DELETE FROM uploaded_files
     WHERE expires_at IS NOT NULL
       AND expires_at < now() - make_interval(hours => $1)
     RETURNING id, object_key`,
    [tempUploadHours],
  );

  const deletedObjectKeys: string[] = [];
  for (const row of uploadsRes.rows) {
    deletedObjectKeys.push(row.object_key);
    if (deps.deleteStorageObject) {
      try {
        await deps.deleteStorageObject(row.object_key);
      } catch (err) {
        deps.logger.warn(
          { err, objectKey: row.object_key },
          'Failed deleting expired object from storage',
        );
      }
    }
  }

  const result: CleanupResult = {
    deletedIdempotencyKeys: idemRes.rowCount ?? 0,
    deletedOutboxEvents: outboxRes.rowCount ?? 0,
    deletedRefreshSessions: sessionsRes.rowCount ?? 0,
    deletedTempUploads: uploadsRes.rowCount ?? uploadsRes.rows.length,
    deletedObjectKeys,
  };

  deps.logger.info(result, 'Completed scheduled retention cleanup');
  return result;
}
