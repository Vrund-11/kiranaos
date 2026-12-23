import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { Queryable, QueryResult, QueryResultRow } from '../src/db.js';
import {
  buildAlertDedupKey,
  classifyBatchExpiry,
  classifyStockAlert,
  handleInventoryAlerts,
} from '../src/handlers/inventory-alerts.js';
import type { Mailer } from '../src/mailer.js';

describe('inventory alert thresholds & idempotent dispatch', () => {
  it('classifies stock balances against reorder_level thresholds', () => {
    expect(classifyStockAlert('0.0000', '5.0000')).toEqual({
      type: 'LOW_STOCK',
      severity: 'CRITICAL',
    });
    expect(classifyStockAlert('5.0000', '5.0000')).toEqual({
      type: 'LOW_STOCK',
      severity: 'WARN',
    });
    expect(classifyStockAlert('5.0001', '5.0000')).toBeNull();
  });

  it('classifies product batch expiry within 7-day window and expired batches', () => {
    expect(classifyBatchExpiry('2026-12-22', '2026-12-22', 7)).toEqual({
      type: 'EXPIRED_BATCH',
      severity: 'CRITICAL',
    });
    expect(classifyBatchExpiry('2026-12-29', '2026-12-22', 7)).toEqual({
      type: 'EXPIRING_SOON',
      severity: 'WARN',
    });
    expect(classifyBatchExpiry('2026-12-30', '2026-12-22', 7)).toBeNull();
  });

  it('deduplicates notifications and sends Mailpit email only on new inserts', async () => {
    const insertedKeys = new Set<string>();
    const db: Queryable = {
      async query<T extends QueryResultRow = QueryResultRow>(sql: string, values?: unknown[]): Promise<QueryResult<T>> {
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
                quantity_on_hand: '2.0000',
                reorder_level: '5.0000',
                local_date: '2026-12-22',
              } as unknown as T,
            ],
            rowCount: 1,
          };
        }
        if (sql.includes('FROM product_batches pb')) {
          return {
            rows: [
              {
                organisation_id: 'org-1',
                store_id: 'store-1',
                store_name: 'Main Store',
                product_id: 'prod-2',
                product_name: 'Fresh Milk',
                sku: 'MILK-1L',
                batch_id: 'batch-1',
                batch_number: 'B-DEC25',
                quantity: '10.0000',
                expires_at: '2026-12-25',
                local_date: '2026-12-22',
              } as unknown as T,
            ],
            rowCount: 1,
          };
        }
        if (sql.includes('INSERT INTO notifications')) {
          const dedupKey = String(values?.[4] ?? '');
          if (insertedKeys.has(dedupKey)) {
            return { rows: [], rowCount: 0 };
          }
          insertedKeys.add(dedupKey);
          return { rows: [{ id: `notif-${insertedKeys.size}` } as unknown as T], rowCount: 1 };
        }
        if (sql.includes('FROM memberships m')) {
          return {
            rows: [{ email: 'owner@kirana.local' } as unknown as T],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      },
    };

    const send = vi.fn(async () => ({ messageId: 'msg-1' }));
    const mailer: Mailer = { send, close: vi.fn() };
    const logger = pino({ level: 'silent' });

    const first = await handleInventoryAlerts({ db, mailer, logger }, { organisationId: 'org-1' });
    expect(first).toEqual({ lowStockAlertsCreated: 1, expiryAlertsCreated: 1, emailsSent: 2 });
    expect(send).toHaveBeenCalledTimes(2);

    const second = await handleInventoryAlerts({ db, mailer, logger }, { organisationId: 'org-1' });
    expect(second).toEqual({ lowStockAlertsCreated: 0, expiryAlertsCreated: 0, emailsSent: 0 });
    expect(send).toHaveBeenCalledTimes(2);

    expect(
      buildAlertDedupKey({
        alertType: 'LOW_STOCK',
        storeId: 'store-1',
        entityId: 'prod-1',
        localDate: '2026-12-22',
      }),
    ).toBe('low_stock:store-1:prod-1:2026-12-22');
  });
});
