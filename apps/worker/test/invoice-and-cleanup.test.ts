import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { Queryable, QueryResult, QueryResultRow } from '../src/db.js';
import { DEFAULT_CLEANUP_RETENTION, handleCleanup } from '../src/handlers/cleanup.js';
import {
  handleInvoiceProcessing,
  matchInvoiceLinesToProducts,
  parseInvoiceTextLines,
  type CatalogProductCandidate,
} from '../src/handlers/invoice-processing.js';

describe('invoice processing & retention cleanup', () => {
  const catalog: CatalogProductCandidate[] = [
    {
      id: 'p-1',
      sku: 'RICE-BAS-5KG',
      barcode: '8901234567890',
      name: 'India Gate Basmati Rice 5kg',
      base_unit: 'pcs',
      cost_price_minor: 45000,
      tax_rate_bps: 500,
    },
    {
      id: 'p-2',
      sku: 'OIL-SUN-1L',
      barcode: '8909876543210',
      name: 'Sunflower Cooking Oil 1L',
      base_unit: 'l',
      cost_price_minor: 14500,
      tax_rate_bps: 500,
    },
  ];

  it('matches invoice lines deterministically by barcode, SKU, and product name similarity', () => {
    const parsed = parseInvoiceTextLines('RICE-BAS-5KG x 4\nSunflower Cooking Oil 1L x 10\nUnknown Mystery Box x 1');
    const matched = matchInvoiceLinesToProducts(
      [{ barcode: '8909876543210', quantity: '2' }, ...parsed],
      catalog,
    );

    expect(matched[0]?.matchStrategy).toBe('BARCODE');
    expect(matched[0]?.productId).toBe('p-2');
    expect(matched[1]?.matchStrategy).toBe('SKU');
    expect(matched[1]?.productId).toBe('p-1');
    expect(matched[2]?.matchStrategy).toBe('TEXT_SIMILARITY');
    expect(matched[2]?.productId).toBe('p-2');
    expect(matched[3]?.matchStrategy).toBe('UNMATCHED');
    expect(matched[3]?.productId).toBeNull();
  });

  it('skips OCR when AI_ENABLED=false and no invoice text metadata is provided', async () => {
    const updates: unknown[][] = [];
    const db: Queryable = {
      async query<T extends QueryResultRow = QueryResultRow>(sql: string, values?: unknown[]): Promise<QueryResult<T>> {
        if (sql.includes('FROM uploaded_files')) {
          return {
            rows: [
              {
                id: 'file-1',
                organisation_id: 'org-1',
                object_key: 'org-1/store-1/inv.jpg',
                ocr_status: 'PENDING',
                ocr_draft_json: null,
              } as unknown as T,
            ],
            rowCount: 1,
          };
        }
        if (sql.includes('UPDATE uploaded_files')) {
          updates.push(values ?? []);
        }
        return { rows: [], rowCount: 1 };
      },
    };

    const res = await handleInvoiceProcessing(
      { db, logger: pino({ level: 'silent' }), aiEnabled: false },
      { uploadedFileId: 'file-1', organisationId: 'org-1' },
    );

    expect(res.ocrStatus).toBe('SKIPPED');
    expect(res.aiUsed).toBe(false);
    expect(updates[0]?.[0]).toBe('file-1');
  });

  it('cleans up idempotency_keys (>48h), outbox_events (>7d), refresh_sessions (>30d), and temp uploads (>24h)', async () => {
    const calls: Array<{ sql: string; values: unknown[] | undefined }> = [];
    const db: Queryable = {
      async query<T extends QueryResultRow = QueryResultRow>(sql: string, values?: unknown[]): Promise<QueryResult<T>> {
        calls.push({ sql, values });
        if (sql.includes('DELETE FROM idempotency_keys')) return { rows: [], rowCount: 12 };
        if (sql.includes('DELETE FROM outbox_events')) return { rows: [], rowCount: 34 };
        if (sql.includes('DELETE FROM refresh_sessions')) return { rows: [], rowCount: 7 };
        if (sql.includes('DELETE FROM uploaded_files')) {
          return {
            rows: [
              { id: 'u1', object_key: 'org/store/temp1.csv' } as unknown as T,
              { id: 'u2', object_key: 'org/store/temp2.png' } as unknown as T,
            ],
            rowCount: 2,
          };
        }
        return { rows: [], rowCount: 0 };
      },
    };

    const deleteStorageObject = vi.fn(async () => undefined);
    const res = await handleCleanup({
      db,
      logger: pino({ level: 'silent' }),
      deleteStorageObject,
    });

    expect(res).toEqual({
      deletedIdempotencyKeys: 12,
      deletedOutboxEvents: 34,
      deletedRefreshSessions: 7,
      deletedTempUploads: 2,
      deletedObjectKeys: ['org/store/temp1.csv', 'org/store/temp2.png'],
    });
    expect(deleteStorageObject).toHaveBeenCalledTimes(2);
    expect(calls[0]?.values).toEqual([DEFAULT_CLEANUP_RETENTION.idempotencyHours]);
    expect(calls[1]?.values).toEqual([DEFAULT_CLEANUP_RETENTION.outboxDays]);
    expect(calls[2]?.values).toEqual([DEFAULT_CLEANUP_RETENTION.refreshSessionDays]);
    expect(calls[3]?.values).toEqual([DEFAULT_CLEANUP_RETENTION.tempUploadHours]);
  });
});
