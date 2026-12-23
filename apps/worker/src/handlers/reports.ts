import type { Logger } from 'pino';
import type { Queryable } from '../db.js';

export type SaleRollupSourceRow = {
  payment_method: string;
  subtotal_minor: string | number | bigint;
  discount_minor: string | number | bigint;
  tax_minor: string | number | bigint;
  total_amount_minor: string | number | bigint;
  amount_paid_minor: string | number | bigint;
  amount_credit_minor: string | number | bigint;
};

export interface DailySalesRollupAggregate {
  salesCount: number;
  grossMinor: bigint;
  discountMinor: bigint;
  taxMinor: bigint;
  netMinor: bigint;
  cashMinor: bigint;
  creditMinor: bigint;
  digitalMockMinor: bigint;
}

function toBigIntMinor(value: string | number | bigint | null | undefined): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return BigInt(Math.trunc(value));
  if (typeof value === 'string' && value.trim() !== '') return BigInt(value.trim());
  return 0n;
}

export function aggregateDailySalesRows(rows: SaleRollupSourceRow[]): DailySalesRollupAggregate {
  let grossMinor = 0n;
  let discountMinor = 0n;
  let taxMinor = 0n;
  let netMinor = 0n;
  let cashMinor = 0n;
  let creditMinor = 0n;
  let digitalMockMinor = 0n;

  for (const row of rows) {
    grossMinor += toBigIntMinor(row.subtotal_minor);
    discountMinor += toBigIntMinor(row.discount_minor);
    taxMinor += toBigIntMinor(row.tax_minor);
    netMinor += toBigIntMinor(row.total_amount_minor);

    const paid = toBigIntMinor(row.amount_paid_minor);
    const credit = toBigIntMinor(row.amount_credit_minor);
    creditMinor += credit;

    if (row.payment_method === 'DIGITAL_MOCK') {
      digitalMockMinor += paid;
    } else if (row.payment_method === 'CASH' || row.payment_method === 'SPLIT') {
      cashMinor += paid;
    }
  }

  return {
    salesCount: rows.length,
    grossMinor,
    discountMinor,
    taxMinor,
    netMinor,
    cashMinor,
    creditMinor,
    digitalMockMinor,
  };
}

export type ReorderPriorityBand = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';

export interface ReorderCalculationInput {
  productId: string;
  sku: string;
  name: string;
  currentStock: number;
  reorderLevel: number;
  dailySalesQuantities: number[];
  leadTimeDays?: number;
  targetCoverDays?: number;
}

export interface ReorderPriorityHint {
  productId: string;
  sku: string;
  name: string;
  windowDays: number;
  totalSoldInWindow: number;
  avgDailySales: number;
  safetyStock: number;
  daysOfCover: number | null;
  recommendedOrderQty: number;
  priorityBand: ReorderPriorityBand;
  priorityScore: number;
  formulaExplanation: string;
}

export function calculateReorderPriority(input: ReorderCalculationInput): ReorderPriorityHint {
  const windowDays = Math.max(1, input.dailySalesQuantities.length);
  const leadTimeDays = Math.max(1, input.leadTimeDays ?? 3);
  const targetCoverDays = Math.max(1, input.targetCoverDays ?? 7);

  const totalSoldInWindow = input.dailySalesQuantities.reduce(
    (sum, qty) => sum + (Number.isFinite(qty) && qty > 0 ? qty : 0),
    0,
  );
  const avgDailySales = Number((totalSoldInWindow / windowDays).toFixed(4));
  const safetyStock = Number(
    Math.max(input.reorderLevel, avgDailySales * leadTimeDays * 0.5).toFixed(4),
  );
  const daysOfCover =
    avgDailySales > 0 ? Number((Math.max(0, input.currentStock) / avgDailySales).toFixed(2)) : null;

  const targetStock =
    avgDailySales > 0
      ? avgDailySales * (leadTimeDays + targetCoverDays) + safetyStock
      : input.reorderLevel;

  const rawOrderQty = targetStock - input.currentStock;
  const recommendedOrderQty = rawOrderQty > 0 ? Math.ceil(rawOrderQty) : 0;

  let priorityBand: ReorderPriorityBand = 'LOW';
  let priorityScore = 10;

  if (input.currentStock <= 0 && (avgDailySales > 0 || input.reorderLevel > 0)) {
    priorityBand = 'CRITICAL';
    priorityScore = 100;
  } else if (
    (daysOfCover !== null && daysOfCover <= leadTimeDays) ||
    (input.reorderLevel > 0 && input.currentStock <= input.reorderLevel * 0.5)
  ) {
    priorityBand = 'HIGH';
    priorityScore = 80;
  } else if (
    (daysOfCover !== null && daysOfCover <= leadTimeDays + targetCoverDays) ||
    (input.reorderLevel > 0 && input.currentStock <= input.reorderLevel)
  ) {
    priorityBand = 'MEDIUM';
    priorityScore = 50;
  }

  const formulaExplanation =
    avgDailySales > 0
      ? `avgDailySales=${totalSoldInWindow}/${windowDays}=${avgDailySales}; safetyStock=max(${input.reorderLevel}, ${avgDailySales}*${leadTimeDays}*0.5)=${safetyStock}; target=${avgDailySales}*(${leadTimeDays}+${targetCoverDays})+${safetyStock}; currentStock=${input.currentStock}`
      : `zeroSales over ${windowDays}d; fallback to reorderLevel=${input.reorderLevel}; currentStock=${input.currentStock}`;

  return {
    productId: input.productId,
    sku: input.sku,
    name: input.name,
    windowDays,
    totalSoldInWindow,
    avgDailySales,
    safetyStock,
    daysOfCover,
    recommendedOrderQty,
    priorityBand,
    priorityScore,
    formulaExplanation,
  };
}

export interface ReportsJobPayload {
  organisationId?: string;
  storeId?: string;
  businessDate?: string;
  windowDays?: number;
}

export interface ReportsResult {
  storesRolledUp: number;
  reorderHintsComputed: number;
}

export async function handleReports(
  deps: { db: Queryable; logger: Logger },
  payload: ReportsJobPayload,
): Promise<ReportsResult> {
  const storesRes = await deps.db.query<{
    organisation_id: string;
    store_id: string;
    business_date: string;
  }>(
    `SELECT
       s.organisation_id,
       s.id AS store_id,
       COALESCE($3::date, (NOW() AT TIME ZONE s.timezone)::date)::text AS business_date
     FROM stores s
     WHERE s.deleted_at IS NULL
       AND s.active = true
       AND ($1::uuid IS NULL OR s.organisation_id = $1)
       AND ($2::uuid IS NULL OR s.id = $2)`,
    [payload.organisationId ?? null, payload.storeId ?? null, payload.businessDate ?? null],
  );

  let storesRolledUp = 0;

  for (const store of storesRes.rows) {
    const salesRes = await deps.db.query<SaleRollupSourceRow>(
      `SELECT
         sa.payment_method,
         sa.subtotal_minor,
         sa.discount_minor,
         sa.tax_minor,
         sa.total_amount_minor,
         sa.amount_paid_minor,
         sa.amount_credit_minor
       FROM sales sa
       JOIN stores st ON st.id = sa.store_id AND st.organisation_id = sa.organisation_id
       WHERE sa.organisation_id = $1
         AND sa.store_id = $2
         AND sa.status = 'COMPLETED'
         AND (sa.created_at AT TIME ZONE st.timezone)::date = $3::date`,
      [store.organisation_id, store.store_id, store.business_date],
    );

    const agg = aggregateDailySalesRows(salesRes.rows);

    await deps.db.query(
      `INSERT INTO daily_sales_rollups (
         organisation_id, store_id, business_date,
         sales_count, gross_minor, discount_minor, tax_minor, net_minor,
         cash_minor, credit_minor, digital_mock_minor, computed_at
       ) VALUES ($1, $2, $3::date, $4, $5::bigint, $6::bigint, $7::bigint, $8::bigint, $9::bigint, $10::bigint, $11::bigint, now())
       ON CONFLICT (store_id, business_date)
       DO UPDATE SET
         sales_count = EXCLUDED.sales_count,
         gross_minor = EXCLUDED.gross_minor,
         discount_minor = EXCLUDED.discount_minor,
         tax_minor = EXCLUDED.tax_minor,
         net_minor = EXCLUDED.net_minor,
         cash_minor = EXCLUDED.cash_minor,
         credit_minor = EXCLUDED.credit_minor,
         digital_mock_minor = EXCLUDED.digital_mock_minor,
         computed_at = now()`,
      [
        store.organisation_id,
        store.store_id,
        store.business_date,
        agg.salesCount,
        agg.grossMinor.toString(),
        agg.discountMinor.toString(),
        agg.taxMinor.toString(),
        agg.netMinor.toString(),
        agg.cashMinor.toString(),
        agg.creditMinor.toString(),
        agg.digitalMockMinor.toString(),
      ],
    );

    storesRolledUp++;
  }

  const windowDays = Math.max(1, payload.windowDays ?? 14);
  const reorderSourceRes = await deps.db.query<{
    product_id: string;
    sku: string;
    name: string;
    current_stock: string;
    reorder_level: string;
    sold_in_window: string;
  }>(
    `SELECT
       sb.product_id,
       p.sku,
       p.name,
       sb.quantity_on_hand::text AS current_stock,
       p.reorder_level::text AS reorder_level,
       COALESCE((
         SELECT SUM(si.quantity)
         FROM sale_items si
         JOIN sales sa ON sa.id = si.sale_id AND sa.organisation_id = si.organisation_id
         WHERE si.organisation_id = sb.organisation_id
           AND sa.store_id = sb.store_id
           AND si.product_id = sb.product_id
           AND sa.status = 'COMPLETED'
           AND sa.created_at >= now() - make_interval(days => $3)
       ), 0)::text AS sold_in_window
     FROM stock_balances sb
     JOIN products p ON p.id = sb.product_id AND p.organisation_id = sb.organisation_id
     WHERE p.deleted_at IS NULL
       AND p.active = true
       AND ($1::uuid IS NULL OR sb.organisation_id = $1)
       AND ($2::uuid IS NULL OR sb.store_id = $2)`,
    [payload.organisationId ?? null, payload.storeId ?? null, windowDays],
  );

  const reorderHints = reorderSourceRes.rows.map((row) => {
    const totalSold = Number(row.sold_in_window);
    const dailySlice = totalSold / windowDays;
    return calculateReorderPriority({
      productId: row.product_id,
      sku: row.sku,
      name: row.name,
      currentStock: Number(row.current_stock),
      reorderLevel: Number(row.reorder_level),
      dailySalesQuantities: Array.from({ length: windowDays }, () => dailySlice),
    });
  });

  deps.logger.info(
    { storesRolledUp, reorderHintsComputed: reorderHints.length },
    'Completed daily sales rollups and moving-average reorder priority computation',
  );

  return {
    storesRolledUp,
    reorderHintsComputed: reorderHints.length,
  };
}
