import { OUTBOX_EVENT_TYPES } from '@kiranaos/contracts';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { PoolClientLike, PoolLike, QueryResult, QueryResultRow } from '../src/db.js';
import { OutboxRelay, type OutboxEventRow, type OutboxQueueDispatcher } from '../src/outbox-relay.js';
import { resolveTargetQueues } from '../src/queues.js';

function createSilentLogger() {
  return pino({ level: 'silent' });
}

function makeOutboxRow(overrides: Partial<OutboxEventRow> = {}): OutboxEventRow {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    organisation_id: '22222222-2222-4222-8222-222222222222',
    store_id: '33333333-3333-4333-8333-333333333333',
    event_type: 'sale.committed',
    aggregate_type: 'SALE',
    aggregate_id: '44444444-4444-4444-8444-444444444444',
    payload_json: { saleId: '44444444-4444-4444-8444-444444444444' },
    attempts: 0,
    created_at: '2026-12-22T10:00:00.000Z',
    ...overrides,
  };
}

describe('outbox routing & relay', () => {
  it('routes domain outbox event types to the expected queues', () => {
    expect(resolveTargetQueues('sale.committed')).toEqual(['inventory-alerts', 'reports']);
    expect(resolveTargetQueues('stock.adjusted')).toEqual(['inventory-alerts']);
    expect(resolveTargetQueues('invoice.uploaded')).toEqual(['invoice-processing']);
    expect(resolveTargetQueues('report.nightly')).toEqual(['reports']);
    expect(resolveTargetQueues('sync.conflict')).toEqual(['sync']);
    expect(resolveTargetQueues('export.requested')).toEqual(['exports']);
    expect(resolveTargetQueues('cleanup.requested')).toEqual(['cleanup']);
    expect(resolveTargetQueues('audit.ping')).toEqual([]);

    expect(resolveTargetQueues(OUTBOX_EVENT_TYPES.SALE_COMPLETED)).toEqual([
      'inventory-alerts',
      'reports',
    ]);
    expect(resolveTargetQueues(OUTBOX_EVENT_TYPES.SALE_VOIDED)).toEqual([
      'inventory-alerts',
      'reports',
    ]);
    expect(resolveTargetQueues(OUTBOX_EVENT_TYPES.CREDIT_REPAYMENT_RECORDED)).toEqual(['reports']);
    expect(resolveTargetQueues(OUTBOX_EVENT_TYPES.STOCK_ADJUSTED)).toEqual(['inventory-alerts']);
    expect(resolveTargetQueues(OUTBOX_EVENT_TYPES.RECONCILIATION_REPAIRED)).toEqual([
      'inventory-alerts',
    ]);
    expect(resolveTargetQueues(OUTBOX_EVENT_TYPES.TRANSFER_DISPATCHED)).toEqual([
      'inventory-alerts',
    ]);
    expect(resolveTargetQueues(OUTBOX_EVENT_TYPES.TRANSFER_RECEIVED)).toEqual([
      'inventory-alerts',
    ]);
    expect(resolveTargetQueues(OUTBOX_EVENT_TYPES.PURCHASE_RECEIVED)).toEqual(['inventory-alerts']);
    expect(resolveTargetQueues(OUTBOX_EVENT_TYPES.INVOICE_OCR_REQUESTED)).toEqual([
      'invoice-processing',
    ]);
    expect(resolveTargetQueues(OUTBOX_EVENT_TYPES.REPORT_EXPORT_REQUESTED)).toEqual(['exports']);
    expect(resolveTargetQueues(OUTBOX_EVENT_TYPES.SYNC_CONFLICT_RESOLVED)).toEqual(['sync']);
  });

  it('claims pending rows with FOR UPDATE SKIP LOCKED and 60s stale lock lease', async () => {
    const queries: Array<{ sql: string; values: unknown[] | undefined }> = [];
    const client: PoolClientLike = {
      async query<T extends QueryResultRow = QueryResultRow>(sql: string, values?: unknown[]): Promise<QueryResult<T>> {
        queries.push({ sql, values });
        if (sql.includes('FOR UPDATE SKIP LOCKED')) {
          return { rows: [makeOutboxRow() as unknown as T], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      release: vi.fn(),
    };

    const pool: PoolLike = {
      connect: async () => client,
      query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
      end: vi.fn(async () => undefined),
    };

    const dispatcher: OutboxQueueDispatcher = { enqueue: vi.fn() };
    const relay = new OutboxRelay({
      pool,
      dispatcher,
      logger: createSilentLogger(),
      pollIntervalMs: 500,
      staleLockTimeoutMs: 60_000,
      batchSize: 50,
    });

    const claimed = await relay.claimBatch();
    expect(claimed).toHaveLength(1);
    const claimQuery = queries.find((q) => q.sql.includes('FOR UPDATE SKIP LOCKED'));
    expect(claimQuery).toBeDefined();
    expect(claimQuery?.sql).toContain("SET status = 'PROCESSING'");
    expect(claimQuery?.values).toEqual([50, 60]);
  });

  it('publishes outbox events with jobId equal to row.id and marks PUBLISHED', async () => {
    const row = makeOutboxRow({ event_type: 'export.requested' });
    const poolQueries: Array<{ sql: string; values: unknown[] | undefined }> = [];

    const client: PoolClientLike = {
      async query<T extends QueryResultRow = QueryResultRow>(sql: string): Promise<QueryResult<T>> {
        if (sql.includes('FOR UPDATE SKIP LOCKED')) {
          return { rows: [row as unknown as T], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      release: vi.fn(),
    };

    const pool: PoolLike = {
      connect: async () => client,
      async query<T extends QueryResultRow = QueryResultRow>(sql: string, values?: unknown[]): Promise<QueryResult<T>> {
        poolQueries.push({ sql, values });
        return { rows: [], rowCount: 1 };
      },
      end: vi.fn(async () => undefined),
    };

    const enqueue = vi.fn(async () => undefined);
    const relay = new OutboxRelay({
      pool,
      dispatcher: { enqueue },
      logger: createSilentLogger(),
    });

    const stats = await relay.pollOnce();
    expect(stats).toEqual({ claimed: 1, published: 1, retried: 0, deadLettered: 0 });
    expect(enqueue).toHaveBeenCalledWith(
      'exports',
      'export.requested',
      expect.objectContaining({ outboxEventId: row.id }),
      expect.objectContaining({ jobId: row.id }),
    );
    expect(poolQueries[0]?.sql).toContain("SET status = 'PUBLISHED'");
    expect(poolQueries[0]?.values).toEqual([row.id]);
  });

  it('retries with exponential backoff before maxAttempts and persists DLQ when exhausted', async () => {
    const rowFirstFail = makeOutboxRow({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      event_type: 'export.requested',
      attempts: 1,
      payload_json: { apiKey: 'super-secret-value' },
    });
    const rowExhausted = makeOutboxRow({
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      event_type: 'export.requested',
      attempts: 4,
      payload_json: { apiKey: 'super-secret-value' },
    });

    const poolQueries: Array<{ sql: string; values: unknown[] | undefined }> = [];
    const client: PoolClientLike = {
      async query<T extends QueryResultRow = QueryResultRow>(sql: string): Promise<QueryResult<T>> {
        if (sql.includes('FOR UPDATE SKIP LOCKED')) {
          return { rows: [rowFirstFail, rowExhausted] as unknown as T[], rowCount: 2 };
        }
        return { rows: [], rowCount: 0 };
      },
      release: vi.fn(),
    };

    const pool: PoolLike = {
      connect: async () => client,
      async query<T extends QueryResultRow = QueryResultRow>(sql: string, values?: unknown[]): Promise<QueryResult<T>> {
        poolQueries.push({ sql, values });
        if (sql.includes("to_regclass('public.dead_letter_jobs')")) {
          return { rows: [{ tbl: null } as unknown as T], rowCount: 1 };
        }
        return { rows: [], rowCount: 1 };
      },
      end: vi.fn(async () => undefined),
    };

    const relay = new OutboxRelay({
      pool,
      dispatcher: {
        enqueue: async () => {
          throw new Error('Redis connection refused for Bearer topsecret123');
        },
      },
      logger: createSilentLogger(),
      maxAttempts: 5,
    });

    const stats = await relay.pollOnce();
    expect(stats).toEqual({ claimed: 2, published: 0, retried: 1, deadLettered: 1 });

    const retryQuery = poolQueries.find((q) => q.sql.includes("SET status = 'PENDING'"));
    expect(retryQuery?.values?.[0]).toBe(rowFirstFail.id);
    expect(retryQuery?.values?.[1]).toBe(2);
    expect(retryQuery?.values?.[2]).toBe(4);
    expect(String(retryQuery?.values?.[3])).toContain('Bearer [REDACTED]');

    const dlqNotifQuery = poolQueries.find((q) => q.sql.includes('INSERT INTO notifications'));
    expect(dlqNotifQuery).toBeDefined();
    expect(String(dlqNotifQuery?.values?.[5])).toContain('[REDACTED]');
    expect(String(dlqNotifQuery?.values?.[5])).not.toContain('super-secret-value');
  });
});
