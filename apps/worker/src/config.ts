import { loadDotEnvFile, loadEnv, type Env } from '@kiranaos/config';
import { SYNC_OUTCOME_ENUM } from '@kiranaos/contracts';

export const DEFAULT_OUTBOX_POLL_INTERVAL_MS = 500;
export const DEFAULT_STALE_LOCK_TIMEOUT_MS = 60_000;
export const DEFAULT_OUTBOX_BATCH_SIZE = 50;
export const DEFAULT_OUTBOX_MAX_ATTEMPTS = 5;
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 15_000;

export interface WorkerConfig {
  env: Env;
  supportedSyncOutcomes: typeof SYNC_OUTCOME_ENUM;
  pollIntervalMs: number;
  staleLockTimeoutMs: number;
  outboxBatchSize: number;
  outboxMaxAttempts: number;
  aiEnabled: boolean;
  shutdownTimeoutMs: number;
}

function parseBooleanFlag(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === '') return fallback;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  return fallback;
}

export function createWorkerConfig(overrides?: Record<string, string | undefined>): WorkerConfig {
  if (!overrides) {
    loadDotEnvFile();
  }
  const env = loadEnv(overrides);
  const rawPoll = overrides?.OUTBOX_POLL_INTERVAL_MS ?? process.env.OUTBOX_POLL_INTERVAL_MS;
  const pollIntervalMs =
    rawPoll !== undefined && rawPoll.trim() !== ''
      ? env.OUTBOX_POLL_INTERVAL_MS
      : DEFAULT_OUTBOX_POLL_INTERVAL_MS;

  const rawAi = overrides?.AI_ENABLED ?? process.env.AI_ENABLED;
  const aiEnabled = env.OCR_ENABLED || parseBooleanFlag(rawAi, false);

  return {
    env,
    supportedSyncOutcomes: SYNC_OUTCOME_ENUM,
    pollIntervalMs,
    staleLockTimeoutMs: DEFAULT_STALE_LOCK_TIMEOUT_MS,
    outboxBatchSize: DEFAULT_OUTBOX_BATCH_SIZE,
    outboxMaxAttempts: DEFAULT_OUTBOX_MAX_ATTEMPTS,
    aiEnabled,
    shutdownTimeoutMs: DEFAULT_SHUTDOWN_TIMEOUT_MS,
  };
}
