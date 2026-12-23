import type { Logger } from 'pino';
import { withTransaction, type PoolLike } from './db.js';
import { recordDeadLetterJob, redactStringSecrets } from './dlq.js';
import { QUEUE_CONFIGS, resolveTargetQueues, type QueueName } from './queues.js';

export type OutboxEventRow = {
  id: string;
  organisation_id: string;
  store_id: string | null;
  event_type: string;
  aggregate_type: string;
  aggregate_id: string;
  payload_json: Record<string, unknown>;
  attempts: number;
  created_at: string;
};

export interface OutboxEnqueueOptions {
  jobId: string;
  attempts?: number;
  backoffDelayMs?: number;
}

export interface OutboxQueueDispatcher {
  enqueue(
    queueName: QueueName,
    jobName: string,
    data: Record<string, unknown>,
    options: OutboxEnqueueOptions,
  ): Promise<void>;
}

export interface OutboxRelayOptions {
  pool: PoolLike;
  dispatcher: OutboxQueueDispatcher;
  logger: Logger;
  pollIntervalMs?: number;
  staleLockTimeoutMs?: number;
  batchSize?: number;
  maxAttempts?: number;
}

export interface OutboxPollStats {
  claimed: number;
  published: number;
  retried: number;
  deadLettered: number;
}

export function buildOutboxJobData(row: OutboxEventRow): Record<string, unknown> {
  return {
    ...(row.payload_json && typeof row.payload_json === 'object' ? row.payload_json : {}),
    outboxEventId: row.id,
    organisationId: row.organisation_id,
    storeId: row.store_id,
    eventType: row.event_type,
    aggregateType: row.aggregate_type,
    aggregateId: row.aggregate_id,
  };
}

export class OutboxRelay {
  private readonly pool: PoolLike;
  private readonly dispatcher: OutboxQueueDispatcher;
  private readonly logger: Logger;
  private readonly pollIntervalMs: number;
  private readonly staleLockTimeoutMs: number;
  private readonly batchSize: number;
  private readonly maxAttempts: number;

  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private inFlightPoll: Promise<OutboxPollStats> | null = null;
  private consecutiveErrors = 0;

  constructor(options: OutboxRelayOptions) {
    this.pool = options.pool;
    this.dispatcher = options.dispatcher;
    this.logger = options.logger;
    this.pollIntervalMs = options.pollIntervalMs ?? 500;
    this.staleLockTimeoutMs = options.staleLockTimeoutMs ?? 60_000;
    this.batchSize = options.batchSize ?? 50;
    this.maxAttempts = options.maxAttempts ?? 5;
  }

  async claimBatch(): Promise<OutboxEventRow[]> {
    const staleLockSeconds = Math.max(1, Math.ceil(this.staleLockTimeoutMs / 1000));
    return withTransaction(this.pool, async (client) => {
      const res = await client.query<OutboxEventRow>(
        `WITH claimed AS (
           SELECT id
           FROM outbox_events
           WHERE (status = 'PENDING' AND next_attempt_at <= now())
              OR (status = 'PROCESSING' AND next_attempt_at <= now())
           ORDER BY next_attempt_at ASC, created_at ASC
           LIMIT $1
           FOR UPDATE SKIP LOCKED
         )
         UPDATE outbox_events o
         SET status = 'PROCESSING',
             next_attempt_at = now() + make_interval(secs => $2)
         FROM claimed
         WHERE o.id = claimed.id
         RETURNING
           o.id,
           o.organisation_id,
           o.store_id,
           o.event_type,
           o.aggregate_type,
           o.aggregate_id,
           o.payload_json,
           o.attempts,
           o.created_at::text`,
        [this.batchSize, staleLockSeconds],
      );
      return res.rows;
    });
  }

  async pollOnce(): Promise<OutboxPollStats> {
    const rows = await this.claimBatch();
    const stats: OutboxPollStats = {
      claimed: rows.length,
      published: 0,
      retried: 0,
      deadLettered: 0,
    };

    for (const row of rows) {
      const targetQueues = resolveTargetQueues(row.event_type);
      if (targetQueues.length === 0) {
        this.logger.warn(
          { outboxEventId: row.id, eventType: row.event_type },
          'No queue route registered for outbox event; marking PUBLISHED',
        );
        await this.pool.query(
          `UPDATE outbox_events
           SET status = 'PUBLISHED', published_at = now(), last_error = NULL
           WHERE id = $1`,
          [row.id],
        );
        stats.published++;
        continue;
      }

      const jobData = buildOutboxJobData(row);
      try {
        for (const queueName of targetQueues) {
          const cfg = QUEUE_CONFIGS[queueName];
          await this.dispatcher.enqueue(queueName, row.event_type, jobData, {
            jobId: row.id,
            attempts: cfg.attempts,
            backoffDelayMs: cfg.backoffDelayMs,
          });
        }

        await this.pool.query(
          `UPDATE outbox_events
           SET status = 'PUBLISHED', published_at = now(), last_error = NULL
           WHERE id = $1`,
          [row.id],
        );
        stats.published++;
      } catch (err) {
        const nextAttempts = row.attempts + 1;
        const safeError = redactStringSecrets(
          err instanceof Error ? err.message : String(err),
        ).slice(0, 500);

        if (nextAttempts >= this.maxAttempts) {
          await this.pool.query(
            `UPDATE outbox_events
             SET status = 'FAILED', attempts = $2, last_error = $3
             WHERE id = $1`,
            [row.id, nextAttempts, safeError],
          );

          await recordDeadLetterJob(this.pool, this.logger, {
            queueName: 'outbox-relay',
            jobId: row.id,
            eventType: row.event_type,
            organisationId: row.organisation_id,
            storeId: row.store_id,
            attemptsMade: nextAttempts,
            payload: jobData,
            error: err,
          });
          stats.deadLettered++;
        } else {
          const backoffSeconds = Math.min(60, 2 ** nextAttempts);
          await this.pool.query(
            `UPDATE outbox_events
             SET status = 'PENDING',
                 attempts = $2,
                 next_attempt_at = now() + make_interval(secs => $3),
                 last_error = $4
             WHERE id = $1`,
            [row.id, nextAttempts, backoffSeconds, safeError],
          );
          stats.retried++;
        }
      }
    }

    return stats;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.scheduleNextTick(0);
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inFlightPoll) {
      await this.inFlightPoll.catch(() => undefined);
    }
  }

  private scheduleNextTick(delayMs: number): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      void this.tick();
    }, delayMs);
    this.timer.unref?.();
  }

  private async tick(): Promise<void> {
    if (!this.running) return;
    try {
      this.inFlightPoll = this.pollOnce();
      await this.inFlightPoll;
      this.consecutiveErrors = 0;
      this.scheduleNextTick(this.pollIntervalMs);
    } catch (err) {
      this.consecutiveErrors++;
      const backoffMs = Math.min(30_000, this.pollIntervalMs * 2 ** Math.min(this.consecutiveErrors, 6));
      this.logger.error(
        { err, consecutiveErrors: this.consecutiveErrors, nextDelayMs: backoffMs },
        'Outbox relay poll cycle failed',
      );
      this.scheduleNextTick(backoffMs);
    } finally {
      this.inFlightPoll = null;
    }
  }
}
