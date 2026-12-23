import { OUTBOX_EVENT_TYPES } from '@kiranaos/contracts';
import { Queue, Worker, type ConnectionOptions, type Job } from 'bullmq';
import type { Logger } from 'pino';
import type { WorkerConfig } from './config.js';
import type { Queryable } from './db.js';
import { recordDeadLetterJob } from './dlq.js';
import { handleCleanup, type CleanupJobPayload } from './handlers/cleanup.js';
import { handleExports, type ExportsJobPayload } from './handlers/exports.js';
import {
  handleInventoryAlerts,
  type InventoryAlertJobPayload,
} from './handlers/inventory-alerts.js';
import {
  handleInvoiceProcessing,
  type InvoiceProcessingJobPayload,
} from './handlers/invoice-processing.js';
import { handleReports, type ReportsJobPayload } from './handlers/reports.js';
import { handleSync, type SyncJobPayload } from './handlers/sync.js';
import type { Mailer } from './mailer.js';

export const QUEUE_NAMES = [
  'inventory-alerts',
  'invoice-processing',
  'reports',
  'sync',
  'exports',
  'cleanup',
] as const;

export type QueueName = (typeof QUEUE_NAMES)[number];

export interface QueueRuntimeConfig {
  concurrency: number;
  attempts: number;
  backoffDelayMs: number;
}

export const QUEUE_CONFIGS: Record<QueueName, QueueRuntimeConfig> = {
  'inventory-alerts': { concurrency: 4, attempts: 5, backoffDelayMs: 2_000 },
  'invoice-processing': { concurrency: 1, attempts: 3, backoffDelayMs: 5_000 },
  reports: { concurrency: 2, attempts: 3, backoffDelayMs: 10_000 },
  sync: { concurrency: 2, attempts: 5, backoffDelayMs: 2_000 },
  exports: { concurrency: 2, attempts: 3, backoffDelayMs: 5_000 },
  cleanup: { concurrency: 1, attempts: 3, backoffDelayMs: 30_000 },
};

const EVENT_QUEUE_MAP: Record<string, QueueName[]> = {
  [OUTBOX_EVENT_TYPES.SALE_COMPLETED]: ['inventory-alerts', 'reports'],
  [OUTBOX_EVENT_TYPES.SALE_VOIDED]: ['inventory-alerts', 'reports'],
  [OUTBOX_EVENT_TYPES.SALE_RETURNED]: ['inventory-alerts', 'reports'],
  [OUTBOX_EVENT_TYPES.CREDIT_REPAYMENT_RECORDED]: ['reports'],
  [OUTBOX_EVENT_TYPES.SUPPLIER_PAYMENT_RECORDED]: ['reports'],
  [OUTBOX_EVENT_TYPES.STOCK_ADJUSTED]: ['inventory-alerts'],
  [OUTBOX_EVENT_TYPES.RECONCILIATION_REPAIRED]: ['inventory-alerts'],
  [OUTBOX_EVENT_TYPES.TRANSFER_DISPATCHED]: ['inventory-alerts'],
  [OUTBOX_EVENT_TYPES.TRANSFER_RECEIVED]: ['inventory-alerts'],
  [OUTBOX_EVENT_TYPES.PURCHASE_RECEIVED]: ['inventory-alerts'],
  [OUTBOX_EVENT_TYPES.INVOICE_OCR_REQUESTED]: ['invoice-processing'],
  [OUTBOX_EVENT_TYPES.REPORT_EXPORT_REQUESTED]: ['exports'],
  [OUTBOX_EVENT_TYPES.SYNC_CONFLICT_RESOLVED]: ['sync'],
  [OUTBOX_EVENT_TYPES.STAFF_INVITED]: ['sync'],
  'sale.committed': ['inventory-alerts', 'reports'],
  'sale.voided': ['inventory-alerts', 'reports'],
  'stock.adjusted': ['inventory-alerts'],
  'purchase.received': ['inventory-alerts'],
  'transfer.dispatched': ['inventory-alerts'],
  'transfer.received': ['inventory-alerts'],
  'inventory.low_stock': ['inventory-alerts'],
  'inventory.expiring': ['inventory-alerts'],
  'invoice.uploaded': ['invoice-processing'],
  'report.rollup_requested': ['reports'],
  'report.nightly': ['reports'],
  'sync.bulk_requested': ['sync'],
  'sync.deferred': ['sync'],
  'sync.conflict': ['sync'],
  'export.requested': ['exports'],
  'export.csv': ['exports'],
  'cleanup.requested': ['cleanup'],
};

export function resolveTargetQueues(eventType: string): QueueName[] {
  const exact = EVENT_QUEUE_MAP[eventType];
  if (exact) return [...exact];

  if (eventType.startsWith('sale.') || eventType.startsWith('stock.') || eventType.startsWith('inventory.')) {
    return ['inventory-alerts'];
  }
  if (eventType.startsWith('invoice.')) {
    return ['invoice-processing'];
  }
  if (eventType.startsWith('report.')) {
    return ['reports'];
  }
  if (eventType.startsWith('sync.')) {
    return ['sync'];
  }
  if (eventType.startsWith('export.')) {
    return ['exports'];
  }
  if (eventType.startsWith('cleanup.')) {
    return ['cleanup'];
  }
  return [];
}

export function buildRedisConnectionOptions(redisUrl: string): ConnectionOptions {
  const parsed = new URL(redisUrl);
  const dbPath = parsed.pathname.replace(/^\//, '');
  const db = dbPath !== '' && Number.isInteger(Number(dbPath)) ? Number(dbPath) : 0;

  return {
    host: parsed.hostname || '127.0.0.1',
    port: parsed.port ? Number(parsed.port) : 6379,
    ...(parsed.username ? { username: decodeURIComponent(parsed.username) } : {}),
    ...(parsed.password ? { password: decodeURIComponent(parsed.password) } : {}),
    db,
    ...(parsed.protocol === 'rediss:' ? { tls: {} } : {}),
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
  };
}

export type WorkerQueues = Record<QueueName, Queue>;

export function createBullMqQueues(connection: ConnectionOptions): WorkerQueues {
  const queues = {} as WorkerQueues;
  for (const name of QUEUE_NAMES) {
    const cfg = QUEUE_CONFIGS[name];
    queues[name] = new Queue(name, {
      connection,
      defaultJobOptions: {
        attempts: cfg.attempts,
        backoff: {
          type: 'exponential',
          delay: cfg.backoffDelayMs,
        },
        removeOnComplete: { count: 1000 },
        removeOnFail: false,
      },
    });
  }
  return queues;
}

export interface WorkerRuntimeDeps {
  db: Queryable;
  mailer: Mailer;
  logger: Logger;
  config: WorkerConfig;
}

function extractOrgStoreFromJob(data: unknown): {
  organisationId?: string;
  storeId?: string;
  eventType?: string;
} {
  if (!data || typeof data !== 'object') return {};
  const record = data as Record<string, unknown>;
  return {
    ...(typeof record.organisationId === 'string' ? { organisationId: record.organisationId } : {}),
    ...(typeof record.storeId === 'string' ? { storeId: record.storeId } : {}),
    ...(typeof record.eventType === 'string' ? { eventType: record.eventType } : {}),
  };
}

export function createBullMqWorkers(
  connection: ConnectionOptions,
  deps: WorkerRuntimeDeps,
): Worker[] {
  const processors: Record<QueueName, (job: Job) => Promise<unknown>> = {
    'inventory-alerts': (job) =>
      handleInventoryAlerts(
        { db: deps.db, mailer: deps.mailer, logger: deps.logger },
        (job.data ?? {}) as InventoryAlertJobPayload,
      ),
    'invoice-processing': (job) =>
      handleInvoiceProcessing(
        {
          db: deps.db,
          logger: deps.logger,
          aiEnabled: deps.config.aiEnabled,
          ollamaUrl: deps.config.env.OLLAMA_URL,
          ollamaModel: deps.config.env.OLLAMA_MODEL,
        },
        job.data as InvoiceProcessingJobPayload,
      ),
    reports: (job) =>
      handleReports(
        { db: deps.db, logger: deps.logger },
        (job.data ?? {}) as ReportsJobPayload,
      ),
    sync: (job) =>
      handleSync({ db: deps.db, logger: deps.logger }, job.data as SyncJobPayload),
    exports: (job) =>
      handleExports(
        { db: deps.db, logger: deps.logger, env: deps.config.env },
        job.data as ExportsJobPayload,
      ),
    cleanup: (job) =>
      handleCleanup({ db: deps.db, logger: deps.logger }, (job.data ?? {}) as CleanupJobPayload),
  };

  return QUEUE_NAMES.map((name) => {
    const cfg = QUEUE_CONFIGS[name];
    const worker = new Worker(name, processors[name], {
      connection,
      concurrency: cfg.concurrency,
    });

    worker.on('failed', async (job, err) => {
      if (!job) {
        deps.logger.error({ queueName: name, err }, 'BullMQ job failed without job reference');
        return;
      }
      const maxAttempts = job.opts.attempts ?? cfg.attempts;
      if (job.attemptsMade >= maxAttempts) {
        const ctx = extractOrgStoreFromJob(job.data);
        try {
          await recordDeadLetterJob(deps.db, deps.logger, {
            queueName: name,
            jobId: String(job.id ?? job.name),
            ...(ctx.eventType ? { eventType: ctx.eventType } : {}),
            ...(ctx.organisationId ? { organisationId: ctx.organisationId } : {}),
            ...(ctx.storeId ? { storeId: ctx.storeId } : {}),
            attemptsMade: job.attemptsMade,
            payload: job.data,
            error: err,
          });
        } catch (dlqErr) {
          deps.logger.error(
            { queueName: name, jobId: job.id, dlqErr },
            'Failed persisting dead-letter job record',
          );
        }
      }
    });

    worker.on('error', (err) => {
      deps.logger.error({ queueName: name, err }, 'BullMQ worker error');
    });

    return worker;
  });
}

export async function registerScheduledJobs(queues: WorkerQueues): Promise<void> {
  await queues['inventory-alerts'].upsertJobScheduler(
    'scheduled-hourly-inventory-alerts',
    { pattern: '0 * * * *' },
    { name: 'hourly-expiry-low-stock', data: {} },
  );

  await queues.reports.upsertJobScheduler(
    'scheduled-nightly-daily-sales-rollup',
    { pattern: '15 0 * * *' },
    { name: 'nightly-sales-rollup', data: {} },
  );

  await queues.cleanup.upsertJobScheduler(
    'scheduled-daily-retention-cleanup',
    { pattern: '0 2 * * *' },
    { name: 'daily-retention-cleanup', data: {} },
  );
}
