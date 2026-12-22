import { loadDotEnvFile, loadEnv } from '@kiranaos/config';
import { SYNC_OUTCOME_ENUM } from '@kiranaos/contracts';
import pino from 'pino';

export function createWorkerConfig() {
  loadDotEnvFile();
  const env = loadEnv();
  return {
    env,
    supportedSyncOutcomes: SYNC_OUTCOME_ENUM,
    pollIntervalMs: env.OUTBOX_POLL_INTERVAL_MS,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { env } = createWorkerConfig();
  const logger = pino({ level: env.LOG_LEVEL });
  logger.info(
    { pollIntervalMs: env.OUTBOX_POLL_INTERVAL_MS, ocrEnabled: env.OCR_ENABLED },
    'KiranaOS worker stub initialized',
  );
}
