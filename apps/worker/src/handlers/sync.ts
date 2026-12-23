import type { Logger } from 'pino';
import type { Queryable } from '../db.js';

export interface SyncJobPayload {
  organisationId: string;
  storeId?: string;
  commandId?: string;
  deviceId?: string;
}

export interface SyncHandlerResult {
  conflictsNotified: number;
  deviceTouchUpdated: boolean;
}

export async function handleSync(
  deps: { db: Queryable; logger: Logger },
  payload: SyncJobPayload,
): Promise<SyncHandlerResult> {
  let deviceTouchUpdated = false;

  if (payload.deviceId) {
    const touchRes = await deps.db.query(
      `UPDATE device_registrations
       SET last_sync_at = now()
       WHERE organisation_id = $1 AND device_id = $2`,
      [payload.organisationId, payload.deviceId],
    );
    deviceTouchUpdated = (touchRes.rowCount ?? 0) > 0;
  }

  const conflictsRes = await deps.db.query<{
    id: string;
    store_id: string;
    device_id: string;
    device_seq: string;
    command_id: string;
    command_type: string;
    conflict_json: Record<string, unknown> | null;
  }>(
    `SELECT id, store_id, device_id, device_seq::text, command_id, command_type, conflict_json
     FROM sync_commands
     WHERE organisation_id = $1
       AND status = 'CONFLICT'
       AND ($2::uuid IS NULL OR store_id = $2)
       AND ($3::varchar IS NULL OR command_id = $3)
     ORDER BY received_at DESC
     LIMIT 100`,
    [payload.organisationId, payload.storeId ?? null, payload.commandId ?? null],
  );

  let conflictsNotified = 0;

  for (const row of conflictsRes.rows) {
    const dedupKey = `sync_conflict:${row.command_id}`.slice(0, 160);
    const conflictCode =
      typeof row.conflict_json?.code === 'string' ? row.conflict_json.code : 'SYNC_CONFLICT';
    const title = `Sync conflict (${conflictCode}) on ${row.device_id}`.slice(0, 140);
    const body = `Offline command ${row.command_id} (${row.command_type}, seq ${row.device_seq}) requires review.`;

    const insertRes = await deps.db.query<{ id: string }>(
      `INSERT INTO notifications (
         organisation_id, store_id, target_role, type, severity, dedup_key, title, body, meta_json
       ) VALUES ($1, $2, 'MANAGER', 'SYNC_CONFLICT', 'WARN', $3, $4, $5, $6::jsonb)
       ON CONFLICT (organisation_id, dedup_key) WHERE dedup_key IS NOT NULL
       DO NOTHING
       RETURNING id`,
      [
        payload.organisationId,
        row.store_id,
        dedupKey,
        title,
        body,
        JSON.stringify({
          syncCommandRowId: row.id,
          commandId: row.command_id,
          deviceId: row.device_id,
          deviceSeq: row.device_seq,
          commandType: row.command_type,
          conflictCode,
        }),
      ],
    );

    if (insertRes.rows[0]?.id) {
      conflictsNotified++;
    }
  }

  deps.logger.info(
    {
      organisationId: payload.organisationId,
      conflictsNotified,
      deviceTouchUpdated,
    },
    'Processed sync worker job',
  );

  return { conflictsNotified, deviceTouchUpdated };
}
