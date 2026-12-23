import { PassThrough } from 'node:stream';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { createWorkerConfig } from '../src/config.js';
import type { Queryable, QueryResult, QueryResultRow } from '../src/db.js';
import { handleInventoryAlerts } from '../src/handlers/inventory-alerts.js';
import { handleSync } from '../src/handlers/sync.js';
import { PINO_REDACT_PATHS } from '../src/logger.js';
import type { Mailer } from '../src/mailer.js';
import { buildRedisConnectionOptions } from '../src/queues.js';

describe('sync handler, config, logger redaction & Mailpit resilience', () => {
  it('updates device last_sync_at and deduplicates SYNC_CONFLICT notifications', async () => {
    const insertedDedupKeys = new Set<string>();
    const db: Queryable = {
      async query<T extends QueryResultRow = QueryResultRow>(
        sql: string,
        values?: unknown[],
      ): Promise<QueryResult<T>> {
        if (sql.includes('UPDATE device_registrations')) {
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('FROM sync_commands')) {
          return {
            rows: [
              {
                id: 'sc-1',
                store_id: 'store-1',
                device_id: 'pos-tab-01',
                device_seq: '42',
                command_id: 'cmd-42',
                command_type: 'CREATE_SALE',
                conflict_json: { code: 'INSUFFICIENT_STOCK' },
              } as unknown as T,
            ],
            rowCount: 1,
          };
        }
        if (sql.includes('INSERT INTO notifications')) {
          const dedupKey = String(values?.[2] ?? '');
          if (insertedDedupKeys.has(dedupKey)) {
            return { rows: [], rowCount: 0 };
          }
          insertedDedupKeys.add(dedupKey);
          return { rows: [{ id: 'notif-1' } as unknown as T], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
    };

    const logger = pino({ level: 'silent' });
    const first = await handleSync(
      { db, logger },
      { organisationId: 'org-1', storeId: 'store-1', deviceId: 'pos-tab-01' },
    );
    expect(first).toEqual({ conflictsNotified: 1, deviceTouchUpdated: true });

    const second = await handleSync(
      { db, logger },
      { organisationId: 'org-1', storeId: 'store-1', deviceId: 'pos-tab-01' },
    );
    expect(second).toEqual({ conflictsNotified: 0, deviceTouchUpdated: true });
  });

  it('parses Redis connection URLs including TLS, credentials, and db index', () => {
    expect(buildRedisConnectionOptions('redis://:secretpass@redis.internal:6380/2')).toEqual({
      host: 'redis.internal',
      port: 6380,
      password: 'secretpass',
      db: 2,
      maxRetriesPerRequest: null,
      enableReadyCheck: false,
    });

    expect(buildRedisConnectionOptions('rediss://user1:pw@cache.example.com')).toEqual({
      host: 'cache.example.com',
      port: 6379,
      username: 'user1',
      password: 'pw',
      db: 0,
      tls: {},
      maxRetriesPerRequest: null,
      enableReadyCheck: false,
    });
  });

  it('respects worker config overrides for poll interval and AI/OCR flags', () => {
    const cfg = createWorkerConfig({
      NODE_ENV: 'test',
      OUTBOX_POLL_INTERVAL_MS: '750',
      OCR_ENABLED: 'false',
      AI_ENABLED: 'true',
    });
    expect(cfg.pollIntervalMs).toBe(750);
    expect(cfg.aiEnabled).toBe(true);
    expect(cfg.outboxBatchSize).toBe(50);
  });

  it('redacts sensitive fields in pino logger streams', () => {
    const stream = new PassThrough();
    const chunks: string[] = [];
    stream.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')));

    const logger = pino(
      {
        level: 'info',
        redact: { paths: PINO_REDACT_PATHS, censor: '[Redacted]' },
      },
      stream,
    );

    logger.info(
      {
        payload: {
          password: 'p1',
          email: 'owner@kirana.local',
          phone: '+919999999999',
          token: 'tok-123',
          sku: 'RICE-1',
        },
      },
      'test log',
    );

    const output = chunks.join('');
    expect(output).toContain('[Redacted]');
    expect(output).toContain('RICE-1');
    expect(output).not.toContain('owner@kirana.local');
    expect(output).not.toContain('tok-123');
  });

  it('preserves in-app notifications when Mailpit SMTP fails', async () => {
    const db: Queryable = {
      async query<T extends QueryResultRow = QueryResultRow>(sql: string): Promise<QueryResult<T>> {
        if (sql.includes('FROM stock_balances sb')) {
          return {
            rows: [
              {
                organisation_id: 'org-1',
                store_id: 'store-1',
                store_name: 'Main Store',
                store_timezone: 'Asia/Kolkata',
                product_id: 'prod-1',
                product_name: 'Toor Dal',
                sku: 'DAL-1KG',
                base_unit: 'kg',
                quantity_on_hand: '0.0000',
                reorder_level: '5.0000',
                local_date: '2026-12-22',
              } as unknown as T,
            ],
            rowCount: 1,
          };
        }
        if (sql.includes('FROM product_batches pb')) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes('INSERT INTO notifications')) {
          return { rows: [{ id: 'notif-1' } as unknown as T], rowCount: 1 };
        }
        if (sql.includes('FROM memberships m')) {
          return { rows: [{ email: 'owner@kirana.local' } as unknown as T], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
    };

    const mailer: Mailer = {
      send: vi.fn(async () => {
        throw new Error('ECONNREFUSED 127.0.0.1:1025');
      }),
      close: vi.fn(),
    };

    const result = await handleInventoryAlerts(
      { db, mailer, logger: pino({ level: 'silent' }) },
      { organisationId: 'org-1' },
    );

    expect(result).toEqual({
      lowStockAlertsCreated: 1,
      expiryAlertsCreated: 0,
      emailsSent: 0,
    });
  });
});
