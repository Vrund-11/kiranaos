import pino from 'pino';
import { describe, expect, it } from 'vitest';
import type { Queryable, QueryResult, QueryResultRow } from '../src/db.js';
import {
  aggregateDailySalesRows,
  calculateReorderPriority,
  handleReports,
} from '../src/handlers/reports.js';

describe('reports daily rollups & moving-average reorder priority', () => {
  it('aggregates daily sales minor totals using exact BigInt arithmetic', () => {
    const bigAmount = '9007199254740993'; // > Number.MAX_SAFE_INTEGER
    const agg = aggregateDailySalesRows([
      {
        payment_method: 'CASH',
        subtotal_minor: bigAmount,
        discount_minor: '100',
        tax_minor: '500',
        total_amount_minor: '9007199254741393',
        amount_paid_minor: '9007199254741393',
        amount_credit_minor: '0',
      },
      {
        payment_method: 'SPLIT',
        subtotal_minor: '10000',
        discount_minor: '0',
        tax_minor: '1800',
        total_amount_minor: '11800',
        amount_paid_minor: '5000',
        amount_credit_minor: '6800',
      },
      {
        payment_method: 'DIGITAL_MOCK',
        subtotal_minor: '2500',
        discount_minor: '0',
        tax_minor: '0',
        total_amount_minor: '2500',
        amount_paid_minor: '2500',
        amount_credit_minor: '0',
      },
    ]);

    expect(agg.salesCount).toBe(3);
    expect(agg.grossMinor).toBe(9007199254753493n);
    expect(agg.discountMinor).toBe(100n);
    expect(agg.taxMinor).toBe(2300n);
    expect(agg.netMinor).toBe(9007199254755693n);
    expect(agg.cashMinor).toBe(9007199254746393n);
    expect(agg.creditMinor).toBe(6800n);
    expect(agg.digitalMockMinor).toBe(2500n);
  });

  it('computes deterministic 14-day moving-average reorder priority and formula explanation', () => {
    const fastMover = calculateReorderPriority({
      productId: 'p1',
      sku: 'RICE-5KG',
      name: 'Basmati Rice 5kg',
      currentStock: 4,
      reorderLevel: 5,
      dailySalesQuantities: [2, 3, 2, 1, 2, 4, 0, 2, 3, 2, 1, 2, 2, 2], // sum = 28, avg = 2/day
      leadTimeDays: 3,
      targetCoverDays: 7,
    });

    expect(fastMover.avgDailySales).toBe(2);
    expect(fastMover.daysOfCover).toBe(2);
    expect(fastMover.safetyStock).toBe(5); // max(5, 2 * 3 * 0.5 = 3)
    expect(fastMover.recommendedOrderQty).toBe(21); // 2 * 10 + 5 - 4 = 21
    expect(fastMover.priorityBand).toBe('HIGH');
    expect(fastMover.formulaExplanation).toContain('avgDailySales=28/14=2');
  });

  it('handles zero sales safely without NaN or Infinity', () => {
    const slowItem = calculateReorderPriority({
      productId: 'p2',
      sku: 'SPICE-100G',
      name: 'Cardamom 100g',
      currentStock: 0,
      reorderLevel: 4,
      dailySalesQuantities: Array(14).fill(0) as number[],
    });

    expect(slowItem.avgDailySales).toBe(0);
    expect(slowItem.daysOfCover).toBeNull();
    expect(slowItem.recommendedOrderQty).toBe(4);
    expect(slowItem.priorityBand).toBe('CRITICAL');
    expect(slowItem.formulaExplanation).toContain('zeroSales over 14d');
  });

  it('upserts daily_sales_rollups with parameterized BigInt string totals', async () => {
    const queries: Array<{ sql: string; values: unknown[] | undefined }> = [];
    const db: Queryable = {
      async query<T extends QueryResultRow = QueryResultRow>(sql: string, values?: unknown[]): Promise<QueryResult<T>> {
        queries.push({ sql, values });
        if (sql.includes('FROM stores s')) {
          return {
            rows: [
              {
                organisation_id: 'org-1',
                store_id: 'store-1',
                business_date: '2026-12-22',
              } as unknown as T,
            ],
            rowCount: 1,
          };
        }
        if (sql.includes('FROM sales sa')) {
          return {
            rows: [
              {
                payment_method: 'CASH',
                subtotal_minor: '15000',
                discount_minor: '500',
                tax_minor: '725',
                total_amount_minor: '15225',
                amount_paid_minor: '15225',
                amount_credit_minor: '0',
              } as unknown as T,
            ],
            rowCount: 1,
          };
        }
        if (sql.includes('FROM stock_balances sb')) {
          return {
            rows: [
              {
                product_id: 'p1',
                sku: 'SKU-1',
                name: 'Sugar 1kg',
                current_stock: '3.0000',
                reorder_level: '10.0000',
                sold_in_window: '14.0000',
              } as unknown as T,
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 1 };
      },
    };

    const result = await handleReports(
      { db, logger: pino({ level: 'silent' }) },
      { organisationId: 'org-1', storeId: 'store-1', businessDate: '2026-12-22' },
    );

    expect(result).toEqual({ storesRolledUp: 1, reorderHintsComputed: 1 });
    const upsert = queries.find((q) => q.sql.includes('INSERT INTO daily_sales_rollups'));
    expect(upsert?.values).toEqual([
      'org-1',
      'store-1',
      '2026-12-22',
      1,
      '15000',
      '500',
      '725',
      '15225',
      '15225',
      '0',
      '0',
    ]);
  });
});
