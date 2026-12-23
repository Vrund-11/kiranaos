import type { Logger } from 'pino';
import type { Queryable } from './db.js';

const SENSITIVE_KEY_PATTERN =
  /(password|secret|token|authorization|cookie|api[-_]?key|pepper|private[-_]?key|credential|phone|email|address|invoicefilebytes|database[-_]?url|redis[-_]?url|minio[-_]?secret|smtp[-_]?pass|invite[-_]?token|access[-_]?key|signature)/i;

const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;
const BEARER_PATTERN = /\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi;
const URL_CREDENTIAL_PATTERN = /([a-z][a-z0-9+.-]*:\/\/[^:\s/@]*:)([^@\s/]+)(@)/gi;
const URL_QUERY_SECRET_PATTERN =
  /([?&](?:X-Amz-Signature|X-Amz-Credential|token|secret|password|api_key|apiKey|signature|access_token|refresh_token)=)([^&\s]+)/gi;

const MAX_REDACT_DEPTH = 12;

export function redactStringSecrets(input: string): string {
  return input
    .replace(BEARER_PATTERN, '$1[REDACTED]')
    .replace(URL_CREDENTIAL_PATTERN, '$1[REDACTED]$3')
    .replace(URL_QUERY_SECRET_PATTERN, '$1[REDACTED]')
    .replace(JWT_PATTERN, '[REDACTED_JWT]');
}

export function redactSecrets<T>(
  value: T,
  seen = new WeakSet<object>(),
  depth = 0,
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactStringSecrets(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();

  if (depth >= MAX_REDACT_DEPTH) {
    return '[MAX_DEPTH_TRUNCATED]';
  }

  if (value instanceof Error) {
    if (seen.has(value)) return '[CIRCULAR]';
    seen.add(value);
    const errRecord: Record<string, unknown> = {
      name: value.name,
      message: redactStringSecrets(value.message),
    };
    const code = (value as { code?: unknown }).code;
    if (typeof code === 'string' || typeof code === 'number') {
      errRecord.code = code;
    }
    const cause = (value as { cause?: unknown }).cause;
    if (cause !== undefined) {
      errRecord.cause = redactSecrets(cause, seen, depth + 1);
    }
    for (const [k, v] of Object.entries(value as unknown as Record<string, unknown>)) {
      if (k === 'name' || k === 'message' || k === 'code' || k === 'cause' || k === 'stack') {
        continue;
      }
      errRecord[k] = SENSITIVE_KEY_PATTERN.test(k)
        ? '[REDACTED]'
        : redactSecrets(v, seen, depth + 1);
    }
    return errRecord;
  }

  if (typeof value !== 'object') {
    return String(value);
  }

  if (seen.has(value)) {
    return '[CIRCULAR]';
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactSecrets(item, seen, depth + 1));
  }

  const out: Record<string, unknown> = {};
  for (const [key, rawVal] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      out[key] = '[REDACTED]';
    } else {
      out[key] = redactSecrets(rawVal, seen, depth + 1);
    }
  }
  return out;
}

export interface DeadLetterInput {
  queueName: string;
  jobId: string;
  eventType?: string;
  organisationId?: string | null;
  storeId?: string | null;
  attemptsMade: number;
  payload: unknown;
  error: unknown;
}

export interface DeadLetterResult {
  persistedToDlqTable: boolean;
  persistedToNotifications: boolean;
  redactedPayload: unknown;
  errorMessage: string;
}

export async function recordDeadLetterJob(
  db: Queryable,
  logger: Logger,
  input: DeadLetterInput,
): Promise<DeadLetterResult> {
  const redactedPayload = redactSecrets(input.payload);
  const rawErrorMsg =
    input.error instanceof Error
      ? redactStringSecrets(input.error.message)
      : redactStringSecrets(String(input.error));
  const errorMessage = rawErrorMsg.slice(0, 500);
  const redactedError =
    input.error instanceof Error ? redactSecrets(input.error) : errorMessage;

  logger.error(
    {
      dlq: true,
      queueName: input.queueName,
      jobId: input.jobId,
      eventType: input.eventType ?? null,
      organisationId: input.organisationId ?? null,
      storeId: input.storeId ?? null,
      attemptsMade: input.attemptsMade,
      errorMessage,
      err: redactedError,
      payload: redactedPayload,
    },
    'Job moved to dead-letter queue',
  );

  let persistedToDlqTable = false;
  let persistedToNotifications = false;

  const regRes = await db.query<{ tbl: string | null }>(
    `SELECT to_regclass('public.dead_letter_jobs') AS tbl`,
  );
  const hasDlqTable = Boolean(regRes.rows[0]?.tbl);

  if (hasDlqTable) {
    await db.query(
      `INSERT INTO dead_letter_jobs (
         queue_name, job_id, organisation_id, store_id, event_type, attempts_made, payload_json, last_error
       ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
       ON CONFLICT DO NOTHING`,
      [
        input.queueName,
        input.jobId,
        input.organisationId ?? null,
        input.storeId ?? null,
        input.eventType ?? null,
        input.attemptsMade,
        JSON.stringify(redactedPayload ?? {}),
        errorMessage,
      ],
    );
    persistedToDlqTable = true;
  }

  if (input.organisationId) {
    const dedupKey = `dlq:${input.queueName}:${input.jobId}`.slice(0, 160);
    const title = `Background job failed: ${input.queueName}`.slice(0, 140);
    const body = `Job ${input.jobId} failed after ${input.attemptsMade} attempts. Check worker logs for details.`;
    const meta = {
      queueName: input.queueName,
      jobId: input.jobId,
      eventType: input.eventType ?? null,
      attemptsMade: input.attemptsMade,
      payload: redactedPayload,
    };

    await db.query(
      `INSERT INTO notifications (
         organisation_id, store_id, target_role, type, severity, dedup_key, title, body, meta_json
       ) VALUES ($1, $2, 'OWNER', 'JOB_DLQ', 'CRITICAL', $3, $4, $5, $6::jsonb)
       ON CONFLICT (organisation_id, dedup_key) WHERE dedup_key IS NOT NULL
       DO NOTHING`,
      [
        input.organisationId,
        input.storeId ?? null,
        dedupKey,
        title,
        body,
        JSON.stringify(meta),
      ],
    );
    persistedToNotifications = true;
  }

  return {
    persistedToDlqTable,
    persistedToNotifications,
    redactedPayload,
    errorMessage,
  };
}
