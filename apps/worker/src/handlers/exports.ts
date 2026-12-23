import crypto from 'node:crypto';
import type { Logger } from 'pino';
import type { Queryable } from '../db.js';

export type ExportType = 'SALES' | 'LEDGER';

export interface ExportsJobPayload {
  organisationId: string;
  storeId?: string;
  exportType: ExportType;
  fromIso?: string;
  toIso?: string;
  uploadedFileId?: string;
}

const SIGNED_NUMBER_REGEX = /^-?\d+(?:\.\d+)?$/;
const FORMULA_PREFIX_REGEX = /^[=+\t\r@]/;

export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let str = value instanceof Date ? value.toISOString() : String(value);

  const startsWithUnsafeDash = str.startsWith('-') && !SIGNED_NUMBER_REGEX.test(str);
  if (FORMULA_PREFIX_REGEX.test(str) || startsWithUnsafeDash) {
    str = `'${str}`;
  }

  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function formatCsv(headers: readonly string[], rows: readonly (readonly unknown[])[]): string {
  const headerLine = headers.map((h) => escapeCsvCell(h)).join(',');
  const dataLines = rows.map((row) => row.map((cell) => escapeCsvCell(cell)).join(','));
  return [headerLine, ...dataLines].join('\n');
}

export interface ExportsResult {
  exportType: ExportType;
  rowCount: number;
  sha256: string;
  csv: string;
}

export async function handleExports(
  deps: {
    db: Queryable;
    logger: Logger;
    onExportGenerated?: (artifact: {
      uploadedFileId?: string;
      exportType: ExportType;
      csv: string;
      sha256: string;
      rowCount: number;
    }) => Promise<void>;
  },
  payload: ExportsJobPayload,
): Promise<ExportsResult> {
  let headers: string[];
  let csvRows: unknown[][];

  if (payload.exportType === 'LEDGER') {
    headers = [
      'created_at',
      'store_id',
      'product_sku',
      'product_name',
      'event_type',
      'quantity_delta',
      'unit_cost_minor',
      'reference_type',
      'reference_id',
      'reason',
    ];

    const res = await deps.db.query<{
      created_at: string;
      store_id: string;
      sku: string;
      product_name: string;
      event_type: string;
      quantity_delta: string;
      unit_cost_minor: string | null;
      reference_type: string;
      reference_id: string;
      reason: string | null;
    }>(
      `SELECT
         il.created_at::text,
         il.store_id,
         p.sku,
         p.name AS product_name,
         il.event_type,
         il.quantity_delta::text,
         il.unit_cost_minor::text,
         il.reference_type,
         il.reference_id,
         il.reason
       FROM inventory_ledger il
       JOIN products p ON p.id = il.product_id AND p.organisation_id = il.organisation_id
       WHERE il.organisation_id = $1
         AND ($2::uuid IS NULL OR il.store_id = $2)
         AND ($3::timestamptz IS NULL OR il.created_at >= $3::timestamptz)
         AND ($4::timestamptz IS NULL OR il.created_at <= $4::timestamptz)
       ORDER BY il.created_at ASC, il.id ASC`,
      [
        payload.organisationId,
        payload.storeId ?? null,
        payload.fromIso ?? null,
        payload.toIso ?? null,
      ],
    );

    csvRows = res.rows.map((r) => [
      r.created_at,
      r.store_id,
      r.sku,
      r.product_name,
      r.event_type,
      r.quantity_delta,
      r.unit_cost_minor ?? '',
      r.reference_type,
      r.reference_id,
      r.reason ?? '',
    ]);
  } else {
    headers = [
      'created_at',
      'store_id',
      'receipt_number',
      'status',
      'payment_method',
      'payment_status',
      'currency',
      'subtotal_minor',
      'discount_minor',
      'tax_minor',
      'total_amount_minor',
      'amount_paid_minor',
      'amount_credit_minor',
    ];

    const res = await deps.db.query<{
      created_at: string;
      store_id: string;
      receipt_number: string;
      status: string;
      payment_method: string;
      payment_status: string;
      currency: string;
      subtotal_minor: string;
      discount_minor: string;
      tax_minor: string;
      total_amount_minor: string;
      amount_paid_minor: string;
      amount_credit_minor: string;
    }>(
      `SELECT
         created_at::text,
         store_id,
         receipt_number,
         status,
         payment_method,
         payment_status,
         currency,
         subtotal_minor::text,
         discount_minor::text,
         tax_minor::text,
         total_amount_minor::text,
         amount_paid_minor::text,
         amount_credit_minor::text
       FROM sales
       WHERE organisation_id = $1
         AND ($2::uuid IS NULL OR store_id = $2)
         AND ($3::timestamptz IS NULL OR created_at >= $3::timestamptz)
         AND ($4::timestamptz IS NULL OR created_at <= $4::timestamptz)
       ORDER BY created_at ASC, id ASC`,
      [
        payload.organisationId,
        payload.storeId ?? null,
        payload.fromIso ?? null,
        payload.toIso ?? null,
      ],
    );

    csvRows = res.rows.map((r) => [
      r.created_at,
      r.store_id,
      r.receipt_number,
      r.status,
      r.payment_method,
      r.payment_status,
      r.currency,
      r.subtotal_minor,
      r.discount_minor,
      r.tax_minor,
      r.total_amount_minor,
      r.amount_paid_minor,
      r.amount_credit_minor,
    ]);
  }

  const csv = formatCsv(headers, csvRows);
  const sha256 = crypto.createHash('sha256').update(csv, 'utf8').digest('hex');

  if (payload.uploadedFileId) {
    await deps.db.query(
      `UPDATE uploaded_files
       SET ocr_status = 'COMPLETED',
           size_bytes = $2,
           sha256 = $3,
           ocr_draft_json = $4::jsonb
       WHERE id = $1 AND organisation_id = $5`,
      [
        payload.uploadedFileId,
        Buffer.byteLength(csv, 'utf8'),
        sha256,
        JSON.stringify({
          exportType: payload.exportType,
          rowCount: csvRows.length,
          sha256,
        }),
        payload.organisationId,
      ],
    );
  }

  if (deps.onExportGenerated) {
    await deps.onExportGenerated({
      ...(payload.uploadedFileId ? { uploadedFileId: payload.uploadedFileId } : {}),
      exportType: payload.exportType,
      csv,
      sha256,
      rowCount: csvRows.length,
    });
  }

  deps.logger.info(
    {
      organisationId: payload.organisationId,
      exportType: payload.exportType,
      rowCount: csvRows.length,
      sha256,
    },
    'Generated CSV export summary',
  );

  return {
    exportType: payload.exportType,
    rowCount: csvRows.length,
    sha256,
    csv,
  };
}
