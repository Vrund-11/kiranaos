import { pathToFileURL } from 'node:url';
import type { Logger } from 'pino';
import { createWorkerConfig, type WorkerConfig } from './config.js';
import { createWorkerPool, type PoolLike } from './db.js';
import { createWorkerLogger } from './logger.js';
import { createMailpitMailer, type Mailer } from './mailer.js';
import { OutboxRelay, type OutboxQueueDispatcher } from './outbox-relay.js';
import {
  buildRedisConnectionOptions,
  createBullMqQueues,
  createBullMqWorkers,
  registerScheduledJobs,
} from './queues.js';

export * from './config.js';
export * from './db.js';
export * from './dlq.js';
export * from './logger.js';
export * from './mailer.js';
export * from './outbox-relay.js';
export * from './queues.js';
export * from './handlers/cleanup.js';
export * from './handlers/exports.js';
export * from './handlers/inventory-alerts.js';
export * from './handlers/invoice-processing.js';
export * from './handlers/reports.js';
export * from './handlers/sync.js';

export interface WorkerRuntimeHandle {
  config: WorkerConfig;
  logger: Logger;
  pool: PoolLike;
  mailer: Mailer;
  relay: OutboxRelay;
  shutdown(signal?: string): Promise<void>;
}

export async function startWorker(
  configOverrides?: Record<string, string | undefined>,
): Promise<WorkerRuntimeHandle> {
  const config = createWorkerConfig(configOverrides);
  const logger = createWorkerLogger(config.env.LOG_LEVEL);
  const pool = createWorkerPool(config.env.DATABASE_URL);
  const mailer = createMailpitMailer({
    host: config.env.SMTP_HOST,
    port: config.env.SMTP_PORT,
    from: config.env.SMTP_FROM,
    secure: config.env.SMTP_SECURE,
    user: config.env.SMTP_USER,
    pass: config.env.SMTP_PASS,
    nodeEnv: config.env.NODE_ENV,
  });

  const connection = buildRedisConnectionOptions(config.env.REDIS_URL);
  const queues = createBullMqQueues(connection);
  const workers = createBullMqWorkers(connection, { db: pool, mailer, logger, config });

  const dispatcher: OutboxQueueDispatcher = {
    async enqueue(queueName, jobName, data, opts) {
      await queues[queueName].add(jobName, data, {
        jobId: opts.jobId,
        ...(opts.attempts ? { attempts: opts.attempts } : {}),
        ...(opts.backoffDelayMs
          ? { backoff: { type: 'exponential', delay: opts.backoffDelayMs } }
          : {}),
      });
    },
  };

  await registerScheduledJobs(queues);

  const relay = new OutboxRelay({
    pool,
    dispatcher,
    logger,
    pollIntervalMs: config.pollIntervalMs,
    staleLockTimeoutMs: config.staleLockTimeoutMs,
    batchSize: config.outboxBatchSize,
    maxAttempts: config.outboxMaxAttempts,
  });

  relay.start();

  logger.info(
    {
      pollIntervalMs: config.pollIntervalMs,
      staleLockTimeoutMs: config.staleLockTimeoutMs,
      aiEnabled: config.aiEnabled,
      queues: Object.keys(queues),
    },
    'KiranaOS worker started',
  );

  let shutdownPromise: Promise<void> | null = null;

  const shutdown = (signal = 'MANUAL'): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;

    shutdownPromise = (async () => {
      logger.info({ signal }, 'Shutting down KiranaOS worker gracefully');
      await relay.stop();

      const closeWorkers = Promise.allSettled(workers.map((w) => w.close()));
      const timeout = new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, config.shutdownTimeoutMs);
        timer.unref?.();
      });
      await Promise.race([closeWorkers, timeout]);

      await Promise.allSettled(Object.values(queues).map((q) => q.close()));
      mailer.close();
      await pool.end();
      logger.info({ signal }, 'KiranaOS worker stopped cleanly');
    })();

    return shutdownPromise;
  };

  return {
    config,
    logger,
    pool,
    mailer,
    relay,
    shutdown,
  };
}

const isEntryPoint =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntryPoint) {
  startWorker()
    .then((runtime) => {
      const handleSignal = (signal: NodeJS.Signals) => {
        void runtime.shutdown(signal).then(
          () => process.exit(0),
          () => process.exit(1),
        );
      };
      process.once('SIGINT', () => handleSignal('SIGINT'));
      process.once('SIGTERM', () => handleSignal('SIGTERM'));
    })
    .catch((err) => {
      console.error('Fatal error starting KiranaOS worker:', err);
      process.exit(1);
    });
}
