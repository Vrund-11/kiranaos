import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { Queryable, QueryResult, QueryResultRow } from '../src/db.js';
import { escapeCsvCell, formatCsv, handleExports } from '../src/handlers/exports.js';

describe('CSV export formatting & injection safety', () => {
  it('escapes RFC 4180 quotes, commas, newlines and neutralizes formula injection', () => {
    expect(escapeCsvCell('plain')).toBe('plain');
    expect(escapeCsvCell('Rice, 5kg "Premium"')).toBe('"Rice, 5kg ""Premium"""');
    expect(escapeCsvCell('=HYPERLINK("http://evil")')).toBe('"\'=HYPERLINK(""http://evil"")"');
    expect(escapeCsvCell('+cmd|calc')).toBe("'+cmd|calc");
    expect(escapeCsvCell('@SUM(A1:A2)')).toBe("'@SUM(A1:A2)");
    expect(escapeCsvCell('-cmd|calc')).toBe("'-cmd|calc");
    // Numeric negative deltas in inventory_ledger must remain valid signed numbers
    expect(escapeCsvCell('-5.0000')).toBe('-5.0000');
  });

  it('formats headers and rows into deterministic CSV lines', () => {
    const csv = formatCsv(
      ['sku', 'qty_delta', 'note'],
      [
        ['RICE-1', '-2.0000', 'Sold at counter'],
        ['DAL-2', '10.0000', 'Line 1\nLine 2'],
      ],
    );
    expect(csv).toBe(
      ['sku,qty_delta,note', 'RICE-1,-2.0000,Sold at counter', 'DAL-2,10.0000,"Line 1\nLine 2"'].join(
        '\n',
      ),
    );
  });

  it('generates SALES and LEDGER CSV exports with SHA-256 checksums', async () => {
    const db: Queryable = {
      async query<T extends QueryResultRow = QueryResultRow>(sql: string): Promise<QueryResult<T>> {
        if (sql.includes('FROM sales')) {
          return {
            rows: [
              {
                created_at: '2026-12-22T12:00:00Z',
                store_id: 'store-1',
                receipt_number: 'RCP-001',
                status: 'COMPLETED',
                payment_method: 'CASH',
                payment_status: 'PAID',
                currency: 'INR',
                subtotal_minor: '10000',
                discount_minor: '0',
                tax_minor: '500',
                total_amount_minor: '10500',
                amount_paid_minor: '10500',
                amount_credit_minor: '0',
              } as unknown as T,
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      },
    };

    const onExportGenerated = vi.fn(async () => undefined);
    const result = await handleExports(
      { db, logger: pino({ level: 'silent' }), onExportGenerated },
      { organisationId: 'org-1', exportType: 'SALES', uploadedFileId: 'file-1' },
    );

    expect(result.exportType).toBe('SALES');
    expect(result.rowCount).toBe(1);
    expect(result.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result.csv).toContain('receipt_number');
    expect(result.csv).toContain('RCP-001,COMPLETED,CASH,PAID,INR,10000,0,500,10500,10500,0');
    expect(onExportGenerated).toHaveBeenCalledTimes(1);
  });
});
