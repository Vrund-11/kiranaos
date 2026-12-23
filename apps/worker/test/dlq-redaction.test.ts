import pino from 'pino';
import { describe, expect, it } from 'vitest';
import type { Queryable, QueryResult, QueryResultRow } from '../src/db.js';
import { recordDeadLetterJob, redactSecrets } from '../src/dlq.js';

describe('DLQ recursive secret redaction & persistence', () => {
  it('recursively redacts sensitive keys, nested arrays, circular refs, and inline credentials', () => {
    const circular: Record<string, unknown> = {
      ok: 'keep-me',
      password: 'plain-password',
      nested: {
        refreshToken: 'rt-123',
        phone: '+919999999999',
        email: 'cashier@example.com',
        items: [{ apiKey: 'ak-secret', sku: 'RICE-1' }],
      },
      dsn: 'postgresql://kirana:supersecret@db:5432/kiranaos',
      authHeader: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig_part_here',
    };
    circular.self = circular;

    const redacted = redactSecrets(circular) as Record<string, unknown>;
    expect(redacted.ok).toBe('keep-me');
    expect(redacted.password).toBe('[REDACTED]');
    expect(redacted.self).toBe('[CIRCULAR]');
    expect(redacted.dsn).toBe('postgresql://kirana:[REDACTED]@db:5432/kiranaos');
    expect(redacted.authHeader).toBe('Bearer [REDACTED]');

    const nested = redacted.nested as Record<string, unknown>;
    expect(nested.refreshToken).toBe('[REDACTED]');
    expect(nested.phone).toBe('[REDACTED]');
    expect(nested.email).toBe('[REDACTED]');
    expect(nested.items).toEqual([{ apiKey: '[REDACTED]', sku: 'RICE-1' }]);
  });

  it('inserts into dead_letter_jobs when table exists and emits JOB_DLQ notification', async () => {
    const queries: Array<{ sql: string; values: unknown[] | undefined }> = [];
    const db: Queryable = {
      async query<T extends QueryResultRow = QueryResultRow>(sql: string, values?: unknown[]): Promise<QueryResult<T>> {
        queries.push({ sql, values });
        if (sql.includes("to_regclass('public.dead_letter_jobs')")) {
          return { rows: [{ tbl: 'dead_letter_jobs' } as unknown as T], rowCount: 1 };
        }
        return { rows: [], rowCount: 1 };
      },
    };

    const res = await recordDeadLetterJob(db, pino({ level: 'silent' }), {
      queueName: 'exports',
      jobId: 'job-99',
      organisationId: 'org-1',
      storeId: 'store-1',
      attemptsMade: 3,
      payload: { secret: 'do-not-leak', exportType: 'SALES' },
      error: new Error('Failed connecting to redis://:myredispass@redis:6379'),
    });

    expect(res.persistedToDlqTable).toBe(true);
    expect(res.persistedToNotifications).toBe(true);
    expect(res.errorMessage).toBe('Failed connecting to redis://:[REDACTED]@redis:6379');

    const dlqInsert = queries.find((q) => q.sql.includes('INSERT INTO dead_letter_jobs'));
    expect(dlqInsert).toBeDefined();
    expect(String(dlqInsert?.values?.[6])).toContain('[REDACTED]');
    expect(String(dlqInsert?.values?.[6])).not.toContain('do-not-leak');

    const notifInsert = queries.find((q) => q.sql.includes('INSERT INTO notifications'));
    expect(notifInsert).toBeDefined();
  });

  it('falls back cleanly to notifications when dead_letter_jobs table is absent', async () => {
    const db: Queryable = {
      async query<T extends QueryResultRow = QueryResultRow>(sql: string): Promise<QueryResult<T>> {
        if (sql.includes("to_regclass('public.dead_letter_jobs')")) {
          return { rows: [{ tbl: null } as unknown as T], rowCount: 1 };
        }
        return { rows: [], rowCount: 1 };
      },
    };

    const res = await recordDeadLetterJob(db, pino({ level: 'silent' }), {
      queueName: 'reports',
      jobId: 'job-100',
      organisationId: 'org-1',
      attemptsMade: 3,
      payload: { passwordHash: 'argon2id...' },
      error: 'timeout',
    });

    expect(res.persistedToDlqTable).toBe(false);
    expect(res.persistedToNotifications).toBe(true);
    expect((res.redactedPayload as Record<string, unknown>).passwordHash).toBe('[REDACTED]');
  });
});
