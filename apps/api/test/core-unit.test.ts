import crypto from 'node:crypto';
import {
  calculateLineAmounts,
  convertToBaseUnit,
  formatCommandId,
  parseCommandId,
  sumInvoiceLines,
} from '@kiranaos/contracts';
import { describe, expect, it } from 'vitest';
import { loadEnv } from '@kiranaos/config';
import { buildCursorPage, decodeCursor, encodeCursor } from '../src/lib/cursor.js';
import { canonicalJsonStringify, hashRequestPayload } from '../src/lib/idempotency.js';
import { createPresignedS3Url, detectAllowedInvoiceMime } from '../src/lib/s3.js';
import { selectFefoOrFifoBatches, sortStockLockKeys } from '../src/lib/stock-tx.js';
import { verifyAccessToken } from '../src/lib/crypto.js';
import { getAllowedOrigins } from '../src/plugins/auth.js';

describe('core domain & lib unit tests', () => {
  it('selects batches in FEFO order and excludes expired or same-day expiring batches', () => {
    const batches = [
      { id: 'b-expired', quantity: '5.0000', unitCostMinor: 1000, expiresAt: '2026-12-20', receivedAt: '2026-12-01T00:00:00Z' },
      { id: 'b-today', quantity: '5.0000', unitCostMinor: 1000, expiresAt: '2026-12-22', receivedAt: '2026-12-02T00:00:00Z' },
      { id: 'b-later', quantity: '10.0000', unitCostMinor: 1200, expiresAt: '2027-02-01', receivedAt: '2026-12-03T00:00:00Z' },
      { id: 'b-sooner', quantity: '2.0000', unitCostMinor: 1100, expiresAt: '2027-01-10', receivedAt: '2026-12-04T00:00:00Z' },
    ];

    const res = selectFefoOrFifoBatches(batches, 50_000n, {
      trackExpiry: true,
      storeLocalDate: '2026-12-22',
    });

    expect(res.expiredExcludedScaled4).toBe(100_000n);
    expect(res.availableSellableScaled4).toBe(120_000n);
    expect(res.deficitScaled4).toBe(0n);
    expect(res.allocations).toEqual([
      {
        batchId: 'b-sooner',
        quantityScaled4: 20_000n,
        quantityFormatted: '2.0000',
        unitCostMinor: 1100,
        expiresAt: '2027-01-10',
      },
      {
        batchId: 'b-later',
        quantityScaled4: 30_000n,
        quantityFormatted: '3.0000',
        unitCostMinor: 1200,
        expiresAt: '2027-02-01',
      },
    ]);

    const overrideRes = selectFefoOrFifoBatches(batches, 50_000n, {
      trackExpiry: true,
      storeLocalDate: '2026-12-22',
      allowExpiredOverride: true,
    });
    expect(overrideRes.expiredExcludedScaled4).toBe(0n);
    expect(overrideRes.allocations[0]?.batchId).toBe('b-expired');
  });

  it('selects batches in FIFO order (receivedAt ASC, id ASC) when trackExpiry=false', () => {
    const batches = [
      { id: 'b-2', quantity: '4.0000', unitCostMinor: 500, expiresAt: '2027-01-01', receivedAt: '2026-12-05T10:00:00Z' },
      { id: 'b-1b', quantity: '3.0000', unitCostMinor: 500, expiresAt: '2028-01-01', receivedAt: '2026-12-01T10:00:00Z' },
      { id: 'b-1a', quantity: '2.0000', unitCostMinor: 500, expiresAt: null, receivedAt: '2026-12-01T10:00:00Z' },
    ];

    const res = selectFefoOrFifoBatches(batches, 60_000n, {
      trackExpiry: false,
      storeLocalDate: '2026-12-22',
    });

    expect(res.allocations.map((a) => [a.batchId, a.quantityFormatted])).toEqual([
      ['b-1a', '2.0000'],
      ['b-1b', '3.0000'],
      ['b-2', '1.0000'],
    ]);
  });

  it('deduplicates and deterministically sorts (storeId ASC, productId ASC) lock keys', () => {
    const sorted = sortStockLockKeys([
      { storeId: 'store-b', productId: 'prod-2' },
      { storeId: 'store-a', productId: 'prod-9' },
      { storeId: 'store-b', productId: 'prod-1' },
      { storeId: 'store-a', productId: 'prod-9' },
      { storeId: 'store-a', productId: 'prod-1' },
    ]);

    expect(sorted).toEqual([
      { storeId: 'store-a', productId: 'prod-1' },
      { storeId: 'store-a', productId: 'prod-9' },
      { storeId: 'store-b', productId: 'prod-1' },
      { storeId: 'store-b', productId: 'prod-2' },
    ]);
  });

  it('computes exact BigInt EXCLUSIVE & INCLUSIVE line/invoice totals and unit conversions', () => {
    const excl = calculateLineAmounts({
      unitPriceMinor: 6400n,
      qtyBaseScaled4: 5_000n, // 0.5 kg
      discountMinor: 200n,
      taxRateBps: 500,
      taxMode: 'EXCLUSIVE',
    });
    expect(excl.grossMinor).toBe(3200n);
    expect(excl.netMinor).toBe(3000n);
    expect(excl.taxMinor).toBe(150n);
    expect(excl.lineTotalMinor).toBe(3150n);

    const incl = calculateLineAmounts({
      unitPriceMinor: 10_000n,
      qtyBaseScaled4: 10_000n,
      taxRateBps: 1800,
      taxMode: 'INCLUSIVE',
    });
    expect(incl.netMinor + incl.taxMinor).toBe(incl.lineTotalMinor);
    expect(incl.taxMinor).toBe(1525n);

    const totals = sumInvoiceLines([incl], 'INCLUSIVE');
    expect(totals.totalAmountMinor).toBe(10_000n);

    expect(
      convertToBaseUnit({ inputQuantity: '500', factorToBase: '0.001000', allowFractional: true })
        .baseFormatted,
    ).toBe('0.5000');

    expect(formatCommandId('dev_1', 42)).toBe('dev_1-0000000042');
    expect(parseCommandId('dev_1-0000000042', 42)).toEqual({ deviceId: 'dev_1', deviceSeq: 42 });
  });

  it('encodes/decodes cursor pages and canonical payload hashes deterministically', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const cur = encodeCursor('2026-12-22T10:00:00.000Z', id);
    expect(decodeCursor(cur)).toEqual({ t: '2026-12-22T10:00:00.000Z', id });

    const page = buildCursorPage(
      [
        { id, updatedAt: new Date('2026-12-22T10:00:00.000Z') },
        { id: '22222222-2222-4222-8222-222222222222', updatedAt: new Date('2026-12-22T09:00:00.000Z') },
      ],
      1,
      (r) => ({ t: r.updatedAt, id: r.id }),
    );
    expect(page.data).toHaveLength(1);
    expect(page.page.hasMore).toBe(true);
    expect(page.page.nextCursor).toBeTypeOf('string');

    const h1 = hashRequestPayload({ b: 2, a: 1, nested: { y: true, x: undefined } });
    const h2 = hashRequestPayload({ a: 1, b: 2, nested: { y: true } });
    expect(h1).toBe(h2);
    expect(canonicalJsonStringify({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
  });

  it('validates invoice magic bytes and builds AWS4 presigned S3 URLs', () => {
    expect(detectAllowedInvoiceMime(Buffer.from('%PDF-1.7\n'))).toBe('application/pdf');
    expect(
      detectAllowedInvoiceMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    ).toBe('image/png');
    expect(detectAllowedInvoiceMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(detectAllowedInvoiceMime(Buffer.from('<svg></svg>'), 'image/png')).toBeNull();
    expect(detectAllowedInvoiceMime(Buffer.from('MZ\x90\x00'), 'application/pdf')).toBeNull();

    const env = loadEnv({ NODE_ENV: 'test' });
    const url = createPresignedS3Url(env, {
      method: 'PUT',
      objectKey: 'invoices/org1/store1/sample.pdf',
      expiresInSec: 900,
    });
    expect(url).toContain('X-Amz-Algorithm=AWS4-HMAC-SHA256');
    expect(url).toContain('X-Amz-Signature=');
    expect(url).toContain('invoices/org1/store1/sample.pdf');

    const getUrl = createPresignedS3Url(env, {
      method: 'GET',
      objectKey: 'invoices/org1/store1/sample.pdf',
      expiresInSec: 300,
      responseContentDisposition: 'attachment; filename="invoice.pdf"',
      responseContentType: 'application/pdf',
    });
    expect(getUrl).toContain('response-content-disposition=attachment');
    expect(getUrl).toContain('response-content-type=application%2Fpdf');

    expect(() =>
      createPresignedS3Url(env, { method: 'GET', objectKey: 'invoices/../secret.pdf' }),
    ).toThrow();
    expect(() =>
      createPresignedS3Url(env, { method: 'GET', objectKey: 'invoices\\secret.pdf' }),
    ).toThrow();
  });

  it('rejects JWTs with non-HS256 alg/typ or malformed claims and expands dev localhost origins', () => {
    const secret = 'test_secret_with_at_least_32_characters_here';
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v), 'utf8').toString('base64url');
    const badHeader = b64({ alg: 'none', typ: 'JWT' });
    const goodPayload = b64({
      sub: 'u1',
      orgId: 'o1',
      sid: 's1',
      roleScopes: [],
      isPlatformAdmin: false,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 60,
    });
    const sig = crypto
      .createHmac('sha256', secret)
      .update(`${badHeader}.${goodPayload}`)
      .digest('base64url');
    expect(verifyAccessToken(`${badHeader}.${goodPayload}.${sig}`, secret)).toEqual({
      ok: false,
      reason: 'INVALID',
    });

    const devEnv = loadEnv({ NODE_ENV: 'development', WEB_ORIGIN: 'http://localhost:5173' });
    expect(getAllowedOrigins(devEnv)).toEqual([
      'http://localhost:5173',
      'http://127.0.0.1:5173',
    ]);
  });
});
