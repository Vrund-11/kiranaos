import crypto from 'node:crypto';
import type { Env } from '@kiranaos/config';
import type { Logger } from 'pino';
import type { Queryable } from '../db.js';

export type ExportType = 'SALES' | 'LEDGER' | 'INVENTORY' | 'CREDIT_AGING';

export interface ExportsJobPayload {
  organisationId: string;
  storeId?: string | null;
  exportType?: ExportType;
  reportType?: ExportType;
  fromIso?: string;
  toIso?: string;
  from?: string | null;
  to?: string | null;
  uploadedFileId?: string;
  outboxEventId?: string;
  requestedBy?: string;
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
  uploadedFileId?: string;
  objectKey?: string;
}

function encodeRfc3986(str: string): string {
  return encodeURIComponent(str).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

async function putCsvToMinio(env: Env, objectKey: string, body: Buffer): Promise<void> {
  const iso = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = iso.slice(0, 8);
  const base = new URL(env.MINIO_ENDPOINT);
  const basePath = base.pathname.replace(/\/+$/, '');
  const cleanKey = objectKey.replace(/^\/+/, '');
  const canonicalUri = `${basePath}/${encodeRfc3986(env.MINIO_BUCKET)}/${cleanKey
    .split('/')
    .map(encodeRfc3986)
    .join('/')}`;
  const url = `${base.protocol}//${base.host}${canonicalUri}`;
  const payloadHash = crypto.createHash('sha256').update(body).digest('hex');
  const contentType = 'text/csv; charset=utf-8';
  const credentialScope = `${dateStamp}/${env.MINIO_REGION}/s3/aws4_request`;

  const headersList: [string, string][] = [
    ['content-type', contentType],
    ['host', base.host],
    ['x-amz-content-sha256', payloadHash],
    ['x-amz-date', iso],
  ];
  const canonicalHeaders = headersList.map(([k, v]) => `${k}:${v}\n`).join('');
  const signedHeaders = headersList.map(([k]) => k).join(';');
  const canonicalRequest = [
    'PUT',
    canonicalUri,
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    iso,
    credentialScope,
    crypto.createHash('sha256').update(canonicalRequest).digest('hex'),
  ].join('\n');

  const hmac = (k: Buffer | string, d: string) =>
    crypto.createHmac('sha256', k).update(d, 'utf8').digest();
  const signingKey = hmac(
    hmac(hmac(hmac(`AWS4${env.MINIO_SECRET_KEY}`, dateStamp), env.MINIO_REGION), 's3'),
    'aws4_request',
  );
  const signature = hmac(signingKey, stringToSign).toString('hex');

  const res = await fetch(url, {
    method: 'PUT',
    headers: {
      'content-type': contentType,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': iso,
      Authorization: `AWS4-HMAC-SHA256 Credential=${env.MINIO_ACCESS_KEY}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
    body: new Uint8Array(body),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(`MinIO PUT failed for export (HTTP ${res.status})`);
  }
}

export async function handleExports(
  deps: {
    db: Queryable;
    logger: Logger;
    env?: Env;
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
  const exportType: ExportType = payload.exportType ?? payload.reportType ?? 'SALES';
  const fromIso =
    payload.fromIso ?? (payload.from ? `${payload.from}T00:00:00.000Z` : undefined);
  const toIso = payload.toIso ?? (payload.to ? `${payload.to}T23:59:59.999Z` : undefined);

  let headers: string[];
  let csvRows: unknown[][];

  if (exportType === 'LEDGER') {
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
        fromIso ?? null,
        toIso ?? null,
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
  } else if (exportType === 'INVENTORY') {
    headers = [
      'store_id',
      'product_sku',
      'product_name',
      'base_unit',
      'quantity_on_hand',
      'quantity_reserved',
      'reorder_level',
      'cost_price_minor',
      'selling_price_minor',
    ];

    const res = await deps.db.query<{
      store_id: string;
      sku: string;
      product_name: string;
      base_unit: string;
      quantity_on_hand: string;
      quantity_reserved: string;
      reorder_level: string;
      cost_price_minor: string;
      selling_price_minor: string;
    }>(
      `SELECT
         sb.store_id,
         p.sku,
         p.name AS product_name,
         p.base_unit,
         sb.quantity_on_hand::text,
         sb.quantity_reserved::text,
         p.reorder_level::text,
         p.cost_price_minor::text,
         p.selling_price_minor::text
       FROM stock_balances sb
       JOIN products p ON p.id = sb.product_id AND p.organisation_id = sb.organisation_id
       WHERE sb.organisation_id = $1
         AND p.deleted_at IS NULL
         AND ($2::uuid IS NULL OR sb.store_id = $2)
       ORDER BY sb.store_id ASC, p.name ASC`,
      [payload.organisationId, payload.storeId ?? null],
    );

    csvRows = res.rows.map((r) => [
      r.store_id,
      r.sku,
      r.product_name,
      r.base_unit,
      r.quantity_on_hand,
      r.quantity_reserved,
      r.reorder_level,
      r.cost_price_minor,
      r.selling_price_minor,
    ]);
  } else if (exportType === 'CREDIT_AGING') {
    headers = [
      'customer_id',
      'customer_name',
      'credit_limit_minor',
      'current_balance_minor',
      'days_since_debit',
    ];

    const res = await deps.db.query<{
      customer_id: string;
      name: string;
      credit_limit_minor: string;
      current_balance_minor: string;
      days_since_debit: string;
    }>(
      `SELECT
         c.id AS customer_id,
         c.name,
         c.credit_limit_minor::text,
         COALESCE(SUM(ce.amount_minor) FILTER (WHERE $2::uuid IS NULL OR ce.store_id = $2), 0)::text AS current_balance_minor,
         COALESCE(EXTRACT(DAY FROM (NOW() - MAX(ce.created_at) FILTER (WHERE ce.type = 'SALE_DEBIT' AND ($2::uuid IS NULL OR ce.store_id = $2))))::int, 0)::text AS days_since_debit
       FROM customers c
       LEFT JOIN credit_entries ce ON ce.organisation_id = c.organisation_id AND ce.customer_id = c.id
       WHERE c.organisation_id = $1
         AND c.deleted_at IS NULL
       GROUP BY c.id, c.name, c.credit_limit_minor
       ORDER BY c.name ASC`,
      [payload.organisationId, payload.storeId ?? null],
    );

    csvRows = res.rows.map((r) => [
      r.customer_id,
      r.name,
      r.credit_limit_minor,
      r.current_balance_minor,
      r.days_since_debit,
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
        fromIso ?? null,
        toIso ?? null,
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
  const csvBuf = Buffer.from(csv, 'utf8');
  const sha256 = crypto.createHash('sha256').update(csvBuf).digest('hex');

  let finalUploadedFileId = payload.uploadedFileId;
  let objectKey: string | undefined;

  if (deps.env) {
    const jobId = payload.outboxEventId ?? crypto.randomUUID();
    objectKey = `exports/${payload.organisationId}/${jobId}.csv`;
    await putCsvToMinio(deps.env, objectKey, csvBuf);

    let targetStoreId = payload.storeId ?? null;
    if (!targetStoreId) {
      const storeRes = await deps.db.query<{ id: string }>(
        `SELECT id FROM stores WHERE organisation_id = $1 AND deleted_at IS NULL ORDER BY created_at ASC LIMIT 1`,
        [payload.organisationId],
      );
      targetStoreId = storeRes.rows[0]?.id ?? null;
    }

    let uploadedBy = payload.requestedBy ?? null;
    if (!uploadedBy) {
      const ownerRes = await deps.db.query<{ user_id: string }>(
        `SELECT user_id FROM memberships WHERE organisation_id = $1 AND role = 'OWNER' AND status = 'ACTIVE' LIMIT 1`,
        [payload.organisationId],
      );
      uploadedBy = ownerRes.rows[0]?.user_id ?? null;
    }

    if (targetStoreId && uploadedBy) {
      const fileInsertRes = await deps.db.query<{ id: string }>(
        `INSERT INTO uploaded_files (
           organisation_id, store_id, uploaded_by, purpose, object_key, mime_type, size_bytes, sha256, ocr_status, ocr_draft_json, expires_at
         ) VALUES ($1, $2, $3, 'REPORT_EXPORT', $4, 'text/csv', $5, $6, 'COMPLETED', $7::jsonb, now() + interval '24 hours')
         ON CONFLICT (object_key) DO UPDATE SET
           size_bytes = EXCLUDED.size_bytes,
           sha256 = EXCLUDED.sha256,
           ocr_status = 'COMPLETED',
           ocr_draft_json = EXCLUDED.ocr_draft_json
         RETURNING id`,
        [
          payload.organisationId,
          targetStoreId,
          uploadedBy,
          objectKey,
          Math.max(1, csvBuf.length),
          sha256,
          JSON.stringify({ exportType, rowCount: csvRows.length, sha256 }),
        ],
      );
      finalUploadedFileId = fileInsertRes.rows[0]?.id ?? finalUploadedFileId;
    }

    if (payload.requestedBy && finalUploadedFileId) {
      await deps.db.query(
        `INSERT INTO notifications (
           organisation_id, store_id, user_id, type, severity, dedup_key, title, body, meta_json
         ) VALUES ($1, $2, $3, 'REPORT_READY', 'INFO', $4, $5, $6, $7::jsonb)
         ON CONFLICT (organisation_id, dedup_key) WHERE dedup_key IS NOT NULL
         DO NOTHING`,
        [
          payload.organisationId,
          payload.storeId ?? null,
          payload.requestedBy,
          `export:${jobId}`.slice(0, 160),
          `${exportType} CSV export ready`,
          `Generated ${csvRows.length} rows for ${exportType} export.`,
          JSON.stringify({
            exportJobId: jobId,
            fileId: finalUploadedFileId,
            exportType,
            rowCount: csvRows.length,
          }),
        ],
      );
    }
  } else if (finalUploadedFileId) {
    await deps.db.query(
      `UPDATE uploaded_files
       SET ocr_status = 'COMPLETED',
           size_bytes = $2,
           sha256 = $3,
           ocr_draft_json = $4::jsonb
       WHERE id = $1 AND organisation_id = $5`,
      [
        finalUploadedFileId,
        csvBuf.length,
        sha256,
        JSON.stringify({
          exportType,
          rowCount: csvRows.length,
          sha256,
        }),
        payload.organisationId,
      ],
    );
  }

  if (deps.onExportGenerated) {
    await deps.onExportGenerated({
      ...(finalUploadedFileId ? { uploadedFileId: finalUploadedFileId } : {}),
      exportType,
      csv,
      sha256,
      rowCount: csvRows.length,
    });
  }

  deps.logger.info(
    {
      organisationId: payload.organisationId,
      exportType,
      rowCount: csvRows.length,
      sha256,
    },
    'Generated CSV export summary',
  );

  return {
    exportType,
    rowCount: csvRows.length,
    sha256,
    csv,
    ...(finalUploadedFileId ? { uploadedFileId: finalUploadedFileId } : {}),
    ...(objectKey ? { objectKey } : {}),
  };
}
