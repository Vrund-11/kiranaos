import { type Env } from '@kiranaos/config';
import {
  CreateExportSchema,
  ERROR_CODES,
  NotificationsQuerySchema,
  OUTBOX_EVENT_TYPES,
  ReportDateRangeQuerySchema,
  ROLE_ENUM,
  UuidSchema,
} from '@kiranaos/contracts';
import { and, desc, eq, isNull, lt, or, sql } from 'drizzle-orm';
import { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import { type Database } from '../../db/client.js';
import { notifications, outboxEvents, uploadedFiles } from '../../db/schema/index.js';
import { buildCursorPage, decodeCursor } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import {
  extractIdempotencyKey,
  runWithIdempotencyTx,
  sendIdempotentReply,
} from '../../lib/idempotency.js';
import { createPresignedS3Url } from '../../lib/s3.js';
import { createAuthHelpers, requireStoreAccess } from '../../plugins/auth.js';

export async function registerReportsRoutes(
  app: FastifyInstance,
  deps: { db: Database; env: Env },
): Promise<void> {
  const { db, env } = deps;
  const { authenticate, requireRole } = createAuthHelpers(db, env);

  async function resolveAllowedStoresSql(
    request: FastifyRequest,
    storeId: string | undefined,
    allowedRoles: readonly ('OWNER' | 'MANAGER' | 'CASHIER' | 'INVENTORY_CLERK' | 'ACCOUNTANT')[],
  ) {
    if (storeId) {
      await requireStoreAccess(db, request.auth!, storeId, allowedRoles);
      return [storeId];
    }
    const hasOrgWide = request.auth!.roleScopes.some(
      (s) => s.storeId === null && allowedRoles.includes(s.role),
    );
    if (hasOrgWide) return null;

    return request.auth!.roleScopes
      .filter((s) => allowedRoles.includes(s.role) && s.storeId !== null)
      .map((s) => s.storeId!);
  }

  app.get(
    '/reports/sales',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'ACCOUNTANT'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const query = ReportDateRangeQuerySchema.parse(request.query);
      const scopedStores = await resolveAllowedStoresSql(request, query.storeId, [
        'OWNER',
        'MANAGER',
        'ACCOUNTANT',
      ]);

      if (scopedStores && scopedStores.length === 0) {
        return reply.status(200).send({
          summary: {
            salesCount: 0,
            subtotalMinor: 0,
            discountMinor: 0,
            taxMinor: 0,
            totalAmountMinor: 0,
            amountPaidMinor: 0,
            amountCreditMinor: 0,
          },
          byPaymentMethod: [],
          totalRevenueMinor: 0,
          totalTaxMinor: 0,
          saleCount: 0,
          creditIssuedMinor: 0,
          daily: [],
        });
      }

      const storeCond = scopedStores
        ? sql`AND s.store_id IN (${sql.join(
            scopedStores.map((id) => sql`${id}::uuid`),
            sql`, `,
          )})`
        : sql``;
      const fromCond = query.from ? sql`AND (s.created_at AT TIME ZONE st.timezone)::date >= ${query.from}::date` : sql``;
      const toCond = query.to ? sql`AND (s.created_at AT TIME ZONE st.timezone)::date <= ${query.to}::date` : sql``;

      const summaryRes = await db.execute(sql`
        SELECT
          COUNT(*)::int AS sales_count,
          COALESCE(SUM(s.subtotal_minor), 0)::bigint AS subtotal_minor,
          COALESCE(SUM(s.discount_minor), 0)::bigint AS discount_minor,
          COALESCE(SUM(s.tax_minor), 0)::bigint AS tax_minor,
          COALESCE(SUM(s.total_amount_minor), 0)::bigint AS total_amount_minor,
          COALESCE(SUM(s.amount_paid_minor), 0)::bigint AS amount_paid_minor,
          COALESCE(SUM(s.amount_credit_minor), 0)::bigint AS amount_credit_minor
        FROM sales s
        INNER JOIN stores st ON st.id = s.store_id AND st.organisation_id = s.organisation_id
        WHERE s.organisation_id = ${orgId}::uuid
          AND s.status = 'COMPLETED'
          ${storeCond}
          ${fromCond}
          ${toCond}
      `);

      const methodRes = await db.execute(sql`
        SELECT
          s.payment_method,
          COUNT(*)::int AS sales_count,
          COALESCE(SUM(s.total_amount_minor), 0)::bigint AS total_amount_minor
        FROM sales s
        INNER JOIN stores st ON st.id = s.store_id AND st.organisation_id = s.organisation_id
        WHERE s.organisation_id = ${orgId}::uuid
          AND s.status = 'COMPLETED'
          ${storeCond}
          ${fromCond}
          ${toCond}
        GROUP BY s.payment_method
        ORDER BY s.payment_method ASC
      `);

      const dailyRes = await db.execute(sql`
        SELECT
          (s.created_at AT TIME ZONE st.timezone)::date::text AS date,
          COUNT(*)::int AS count,
          COALESCE(SUM(s.total_amount_minor), 0)::bigint AS revenue_minor
        FROM sales s
        INNER JOIN stores st ON st.id = s.store_id AND st.organisation_id = s.organisation_id
        WHERE s.organisation_id = ${orgId}::uuid
          AND s.status = 'COMPLETED'
          ${storeCond}
          ${fromCond}
          ${toCond}
        GROUP BY (s.created_at AT TIME ZONE st.timezone)::date
        ORDER BY date ASC
      `);

      const row = summaryRes.rows[0] as Record<string, unknown>;
      const summary = {
        salesCount: Number(row.sales_count),
        subtotalMinor: Number(row.subtotal_minor),
        discountMinor: Number(row.discount_minor),
        taxMinor: Number(row.tax_minor),
        totalAmountMinor: Number(row.total_amount_minor),
        amountPaidMinor: Number(row.amount_paid_minor),
        amountCreditMinor: Number(row.amount_credit_minor),
      };
      return reply.status(200).send({
        summary,
        byPaymentMethod: (methodRes.rows as Record<string, unknown>[]).map((r) => ({
          paymentMethod: String(r.payment_method),
          salesCount: Number(r.sales_count),
          totalAmountMinor: Number(r.total_amount_minor),
        })),
        totalRevenueMinor: summary.totalAmountMinor,
        totalTaxMinor: summary.taxMinor,
        saleCount: summary.salesCount,
        creditIssuedMinor: summary.amountCreditMinor,
        daily: (dailyRes.rows as Record<string, unknown>[]).map((r) => ({
          date: String(r.date),
          revenueMinor: Number(r.revenue_minor),
          count: Number(r.count),
        })),
      });
    },
  );

  app.get(
    '/reports/inventory',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'ACCOUNTANT'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const query = z
        .object({
          storeId: UuidSchema.optional(),
          days: z.coerce.number().int().min(1).max(365).default(30),
        })
        .parse(request.query);

      const scopedStores = await resolveAllowedStoresSql(request, query.storeId, [
        'OWNER',
        'MANAGER',
        'ACCOUNTANT',
      ]);

      if (scopedStores && scopedStores.length === 0) {
        return reply.status(200).send({
          totalSkus: 0,
          totalQuantityOnHand: '0.0000',
          totalCostValueMinor: 0,
          totalRetailValueMinor: 0,
          lowStockCount: 0,
          expiringSoonCount: 0,
          expiredCount: 0,
        });
      }

      const sbStoreCond = scopedStores
        ? sql`AND sb.store_id IN (${sql.join(
            scopedStores.map((id) => sql`${id}::uuid`),
            sql`, `,
          )})`
        : sql``;

      const pbStoreCond = scopedStores
        ? sql`AND pb.store_id IN (${sql.join(
            scopedStores.map((id) => sql`${id}::uuid`),
            sql`, `,
          )})`
        : sql``;

      const valRes = await db.execute(sql`
        SELECT
          COUNT(*)::int AS total_skus,
          COALESCE(SUM(sb.quantity_on_hand), 0)::numeric(18,4)::text AS total_qty,
          COALESCE(SUM(ROUND(sb.quantity_on_hand * p.cost_price_minor)), 0)::bigint AS total_cost_minor,
          COALESCE(SUM(ROUND(sb.quantity_on_hand * p.selling_price_minor)), 0)::bigint AS total_retail_minor,
          COUNT(*) FILTER (WHERE sb.quantity_on_hand <= p.reorder_level)::int AS low_stock_count
        FROM stock_balances sb
        INNER JOIN products p ON p.organisation_id = sb.organisation_id AND p.id = sb.product_id
        WHERE sb.organisation_id = ${orgId}::uuid
          AND p.deleted_at IS NULL
          AND p.active = true
          ${sbStoreCond}
      `);

      const expRes = await db.execute(sql`
        SELECT
          COUNT(*) FILTER (
            WHERE pb.expires_at IS NOT NULL
              AND pb.expires_at <= (NOW() AT TIME ZONE st.timezone)::date
          )::int AS expired_count,
          COUNT(*) FILTER (
            WHERE pb.expires_at IS NOT NULL
              AND pb.expires_at > (NOW() AT TIME ZONE st.timezone)::date
              AND pb.expires_at <= ((NOW() AT TIME ZONE st.timezone)::date + ${query.days} * INTERVAL '1 day')::date
          )::int AS expiring_soon_count
        FROM product_batches pb
        INNER JOIN stores st ON st.organisation_id = pb.organisation_id AND st.id = pb.store_id
        WHERE pb.organisation_id = ${orgId}::uuid
          AND pb.quantity > 0
          ${pbStoreCond}
      `);

      const vRow = valRes.rows[0] as Record<string, unknown>;
      const eRow = expRes.rows[0] as Record<string, unknown>;
      return reply.status(200).send({
        totalSkus: Number(vRow.total_skus),
        totalQuantityOnHand: String(vRow.total_qty),
        totalCostValueMinor: Number(vRow.total_cost_minor),
        totalRetailValueMinor: Number(vRow.total_retail_minor),
        lowStockCount: Number(vRow.low_stock_count),
        expiringSoonCount: Number(eRow.expiring_soon_count),
        expiredCount: Number(eRow.expired_count),
      });
    },
  );

  app.get(
    '/reports/movers',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'ACCOUNTANT'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const query = ReportDateRangeQuerySchema.parse(request.query);
      const scopedStores = await resolveAllowedStoresSql(request, query.storeId, [
        'OWNER',
        'MANAGER',
        'ACCOUNTANT',
      ]);

      if (scopedStores && scopedStores.length === 0) {
        return reply.status(200).send({ data: [], fastMovers: [], slowMovers: [] });
      }

      const storeCond = scopedStores
        ? sql`AND s.store_id IN (${sql.join(
            scopedStores.map((id) => sql`${id}::uuid`),
            sql`, `,
          )})`
        : sql``;
      const fromCond = query.from
        ? sql`AND (s.created_at AT TIME ZONE st.timezone)::date >= ${query.from}::date`
        : sql``;
      const toCond = query.to
        ? sql`AND (s.created_at AT TIME ZONE st.timezone)::date <= ${query.to}::date`
        : sql``;

      const [fastRes, slowRes] = await Promise.all([
        db.execute(sql`
          SELECT
            si.product_id,
            p.name,
            p.sku,
            COALESCE(SUM(si.quantity), 0)::numeric(18,4)::text AS qty_sold,
            COALESCE(SUM(si.line_total_minor), 0)::bigint AS revenue_minor
          FROM sale_items si
          INNER JOIN sales s ON s.organisation_id = si.organisation_id AND s.id = si.sale_id
          INNER JOIN stores st ON st.id = s.store_id AND st.organisation_id = s.organisation_id
          INNER JOIN products p ON p.organisation_id = si.organisation_id AND p.id = si.product_id
          WHERE si.organisation_id = ${orgId}::uuid
            AND s.status = 'COMPLETED'
            ${storeCond}
            ${fromCond}
            ${toCond}
          GROUP BY si.product_id, p.name, p.sku
          ORDER BY SUM(si.quantity) DESC
          LIMIT 50
        `),
        db.execute(sql`
          SELECT
            p.id AS product_id,
            p.name,
            p.sku,
            COALESCE(SUM(si.quantity), 0)::numeric(18,4)::text AS qty_sold,
            COALESCE(SUM(si.line_total_minor), 0)::bigint AS revenue_minor
          FROM products p
          LEFT JOIN sale_items si
            ON si.organisation_id = p.organisation_id
           AND si.product_id = p.id
           AND EXISTS (
             SELECT 1
             FROM sales s
             INNER JOIN stores st ON st.id = s.store_id AND st.organisation_id = s.organisation_id
             WHERE s.organisation_id = si.organisation_id
               AND s.id = si.sale_id
               AND s.status = 'COMPLETED'
               ${storeCond}
               ${fromCond}
               ${toCond}
           )
          WHERE p.organisation_id = ${orgId}::uuid
            AND p.deleted_at IS NULL
            AND p.active = true
          GROUP BY p.id, p.name, p.sku
          ORDER BY COALESCE(SUM(si.quantity), 0) ASC, p.name ASC
          LIMIT 50
        `),
      ]);

      const mapMover = (r: Record<string, unknown>) => ({
        productId: String(r.product_id),
        name: String(r.name),
        sku: String(r.sku),
        quantitySold: String(r.qty_sold),
        revenueMinor: Number(r.revenue_minor),
      });
      const fastMovers = (fastRes.rows as Record<string, unknown>[]).map(mapMover);
      const slowMovers = (slowRes.rows as Record<string, unknown>[]).map(mapMover);

      return reply.status(200).send({
        data: fastMovers,
        fastMovers,
        slowMovers,
      });
    },
  );

  app.get(
    '/reports/suppliers',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'ACCOUNTANT'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const query = ReportDateRangeQuerySchema.parse(request.query);
      const scopedStores = await resolveAllowedStoresSql(request, query.storeId, [
        'OWNER',
        'MANAGER',
        'ACCOUNTANT',
      ]);

      if (scopedStores && scopedStores.length === 0) {
        return reply.status(200).send({ data: [] });
      }

      const storeCond = scopedStores
        ? sql`AND pr.store_id IN (${sql.join(
            scopedStores.map((id) => sql`${id}::uuid`),
            sql`, `,
          )})`
        : sql``;

      const res = await db.execute(sql`
        SELECT
          sup.id AS supplier_id,
          sup.name AS supplier_name,
          COUNT(pr.id)::int AS receipt_count,
          COALESCE(SUM(pr.total_amount_minor), 0)::bigint AS total_spend_minor
        FROM suppliers sup
        LEFT JOIN purchase_receipts pr
          ON pr.organisation_id = sup.organisation_id
         AND pr.supplier_id = sup.id
         ${storeCond}
        WHERE sup.organisation_id = ${orgId}::uuid
          AND sup.deleted_at IS NULL
        GROUP BY sup.id, sup.name
        ORDER BY total_spend_minor DESC, sup.name ASC
      `);

      return reply.status(200).send({
        data: (res.rows as Record<string, unknown>[]).map((r) => ({
          supplierId: String(r.supplier_id),
          supplierName: String(r.supplier_name),
          receiptCount: Number(r.receipt_count),
          totalSpendMinor: Number(r.total_spend_minor),
        })),
      });
    },
  );

  app.get(
    '/reports/credit-aging',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'ACCOUNTANT'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const query = z.object({ storeId: UuidSchema.optional() }).parse(request.query);
      const scopedStores = await resolveAllowedStoresSql(request, query.storeId, [
        'OWNER',
        'MANAGER',
        'ACCOUNTANT',
      ]);

      if (scopedStores && scopedStores.length === 0) {
        return reply.status(200).send({
          buckets: { d0_30Minor: 0, d31_60Minor: 0, d61PlusMinor: 0 },
          customers: [],
        });
      }

      const entryStoreCond = scopedStores
        ? sql`AND ce.store_id IN (${sql.join(
            scopedStores.map((id) => sql`${id}::uuid`),
            sql`, `,
          )})`
        : sql``;

      const res = scopedStores
        ? await db.execute(sql`
            WITH store_credit AS (
              SELECT
                ce.customer_id,
                COALESCE(SUM(ce.amount_minor), 0)::bigint AS store_balance_minor,
                MAX(ce.created_at) FILTER (WHERE ce.type = 'SALE_DEBIT') AS last_debit_at
              FROM credit_entries ce
              WHERE ce.organisation_id = ${orgId}::uuid
                ${entryStoreCond}
              GROUP BY ce.customer_id
            )
            SELECT
              c.id AS customer_id,
              c.name,
              c.phone,
              sc.store_balance_minor AS current_balance_minor,
              c.credit_limit_minor,
              COALESCE(EXTRACT(DAY FROM (NOW() - sc.last_debit_at))::int, 0) AS days_since_debit
            FROM customers c
            INNER JOIN store_credit sc ON sc.customer_id = c.id
            WHERE c.organisation_id = ${orgId}::uuid
              AND c.deleted_at IS NULL
              AND sc.store_balance_minor > 0
            ORDER BY sc.store_balance_minor DESC
          `)
        : await db.execute(sql`
            WITH last_debit AS (
              SELECT customer_id, MAX(created_at) AS last_debit_at
              FROM credit_entries
              WHERE organisation_id = ${orgId}::uuid AND type = 'SALE_DEBIT'
              GROUP BY customer_id
            )
            SELECT
              c.id AS customer_id,
              c.name,
              c.phone,
              c.current_balance_minor,
              c.credit_limit_minor,
              COALESCE(EXTRACT(DAY FROM (NOW() - ld.last_debit_at))::int, 0) AS days_since_debit
            FROM customers c
            LEFT JOIN last_debit ld ON ld.customer_id = c.id
            WHERE c.organisation_id = ${orgId}::uuid
              AND c.deleted_at IS NULL
              AND c.current_balance_minor > 0
            ORDER BY c.current_balance_minor DESC
          `);

      const buckets = { d0_30Minor: 0, d31_60Minor: 0, d61PlusMinor: 0 };
      const customersOut = (res.rows as Record<string, unknown>[]).map((r) => {
        const bal = Number(r.current_balance_minor);
        const days = Number(r.days_since_debit);
        if (days <= 30) buckets.d0_30Minor += bal;
        else if (days <= 60) buckets.d31_60Minor += bal;
        else buckets.d61PlusMinor += bal;
        return {
          customerId: String(r.customer_id),
          name: String(r.name),
          phone: r.phone ? String(r.phone) : null,
          currentBalanceMinor: bal,
          creditLimitMinor: Number(r.credit_limit_minor),
          daysOutstanding: days,
        };
      });

      return reply.status(200).send({ buckets, customers: customersOut });
    },
  );

  app.get(
    '/reports/store-comparison',
    { preHandler: [authenticate, requireRole(['OWNER', 'ACCOUNTANT'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const res = await db.execute(sql`
        WITH low_stock_counts AS (
          SELECT
            sb.store_id,
            COUNT(*)::int AS low_stock_count
          FROM stock_balances sb
          INNER JOIN products p ON p.organisation_id = sb.organisation_id AND p.id = sb.product_id
          WHERE sb.organisation_id = ${orgId}::uuid
            AND p.deleted_at IS NULL
            AND p.active = true
            AND sb.quantity_on_hand <= p.reorder_level
          GROUP BY sb.store_id
        )
        SELECT
          st.id AS store_id,
          st.code,
          st.name,
          COUNT(s.id)::int AS sales_count,
          COALESCE(SUM(s.total_amount_minor), 0)::bigint AS revenue_minor,
          COALESCE(lsc.low_stock_count, 0)::int AS low_stock_count
        FROM stores st
        LEFT JOIN sales s
          ON s.organisation_id = st.organisation_id
         AND s.store_id = st.id
         AND s.status = 'COMPLETED'
        LEFT JOIN low_stock_counts lsc ON lsc.store_id = st.id
        WHERE st.organisation_id = ${orgId}::uuid
          AND st.deleted_at IS NULL
        GROUP BY st.id, st.code, st.name, lsc.low_stock_count
        ORDER BY revenue_minor DESC, st.name ASC
      `);

      return reply.status(200).send({
        data: (res.rows as Record<string, unknown>[]).map((r) => ({
          storeId: String(r.store_id),
          code: String(r.code),
          name: String(r.name),
          storeName: String(r.name),
          salesCount: Number(r.sales_count),
          saleCount: Number(r.sales_count),
          lowStockCount: Number(r.low_stock_count),
          revenueMinor: Number(r.revenue_minor),
        })),
      });
    },
  );

  app.get(
    '/reports/reorder-hints',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'INVENTORY_CLERK'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const { storeId } = z.object({ storeId: UuidSchema }).parse(request.query);
      await requireStoreAccess(db, request.auth!, storeId, ['OWNER', 'MANAGER', 'INVENTORY_CLERK']);

      const res = await db.execute(sql`
        WITH sold_14d AS (
          SELECT
            si.product_id,
            COALESCE(SUM(si.quantity), 0) AS qty_14d
          FROM sale_items si
          INNER JOIN sales s ON s.organisation_id = si.organisation_id AND s.id = si.sale_id
          WHERE si.organisation_id = ${orgId}::uuid
            AND s.store_id = ${storeId}::uuid
            AND s.status = 'COMPLETED'
            AND s.created_at >= NOW() - INTERVAL '14 days'
          GROUP BY si.product_id
        )
        SELECT
          p.id AS product_id,
          p.name,
          p.sku,
          p.base_unit,
          p.reorder_level::text AS reorder_level,
          COALESCE(sb.quantity_on_hand, 0)::numeric(18,4)::text AS on_hand,
          COALESCE(s14.qty_14d, 0)::numeric(18,4)::text AS sold_14d,
          ROUND(COALESCE(s14.qty_14d, 0) / 14.0, 4)::text AS daily_avg,
          GREATEST(0, CEIL(COALESCE(s14.qty_14d, 0) / 2.0 + p.reorder_level - COALESCE(sb.quantity_on_hand, 0)))::numeric(18,4)::text AS suggested_reorder_qty
        FROM products p
        LEFT JOIN stock_balances sb
          ON sb.organisation_id = p.organisation_id
         AND sb.store_id = ${storeId}::uuid
         AND sb.product_id = p.id
        LEFT JOIN sold_14d s14 ON s14.product_id = p.id
        WHERE p.organisation_id = ${orgId}::uuid
          AND p.deleted_at IS NULL
          AND p.active = true
          AND COALESCE(sb.quantity_on_hand, 0) <= p.reorder_level
        ORDER BY p.name ASC
      `);

      return reply.status(200).send({
        formula: 'max(0, ceil(avgDaily14d * 7 + reorderLevel - onHand))',
        data: (res.rows as Record<string, unknown>[]).map((r) => ({
          productId: String(r.product_id),
          name: String(r.name),
          sku: String(r.sku),
          baseUnit: String(r.base_unit),
          reorderLevel: String(r.reorder_level),
          onHand: String(r.on_hand),
          sold14d: String(r.sold_14d),
          dailyAvg: String(r.daily_avg),
          suggestedReorderQty: String(r.suggested_reorder_qty),
        })),
      });
    },
  );

  app.post(
    '/reports/exports',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'ACCOUNTANT'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const idemKey = extractIdempotencyKey(request, { required: false });
      const body = CreateExportSchema.parse(request.body);
      const outcome = await db.transaction(async (tx) => {
        if (body.storeId) {
          await requireStoreAccess(tx, request.auth!, body.storeId, [
            'OWNER',
            'MANAGER',
            'ACCOUNTANT',
          ]);
        }
        return runWithIdempotencyTx(
          tx,
          {
            organisationId: orgId,
            storeId: body.storeId ?? null,
            actorId: request.auth!.userId,
            routeKey: 'POST /api/v1/reports/exports',
            idemKey,
            payload: body,
            statusCode: 202,
          },
          async () => {
            const [evt] = await tx
              .insert(outboxEvents)
              .values({
                organisationId: orgId,
                storeId: body.storeId ?? null,
                eventType: OUTBOX_EVENT_TYPES.REPORT_EXPORT_REQUESTED,
                aggregateType: 'REPORT_EXPORT',
                aggregateId: request.auth!.userId,
                payloadJson: {
                  reportType: body.reportType,
                  exportType: body.reportType,
                  storeId: body.storeId ?? null,
                  from: body.from ?? null,
                  to: body.to ?? null,
                  fromIso: body.from ? `${body.from}T00:00:00.000Z` : null,
                  toIso: body.to ? `${body.to}T23:59:59.999Z` : null,
                  requestedBy: request.auth!.userId,
                },
              })
              .returning();

            return {
              exportJobId: evt!.id,
              jobId: evt!.id,
              status: 'QUEUED',
              reportType: body.reportType,
            };
          },
        );
      });

      return sendIdempotentReply(reply, outcome);
    },
  );

  app.get(
    '/reports/exports/:jobId',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'ACCOUNTANT'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const { jobId } = z.object({ jobId: UuidSchema }).parse(request.params);

      const [evt] = await db
        .select()
        .from(outboxEvents)
        .where(
          and(
            eq(outboxEvents.organisationId, orgId),
            eq(outboxEvents.id, jobId),
            eq(outboxEvents.aggregateType, 'REPORT_EXPORT'),
          ),
        )
        .limit(1);

      if (!evt) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Export job not found.');
      }

      if (evt.storeId) {
        await requireStoreAccess(db, request.auth!, evt.storeId, [
          'OWNER',
          'MANAGER',
          'ACCOUNTANT',
        ]);
      } else {
        const hasOrgWide = request.auth!.roleScopes.some(
          (s) =>
            s.storeId === null && ['OWNER', 'MANAGER', 'ACCOUNTANT'].includes(s.role),
        );
        if (!hasOrgWide) {
          throw new AppError(403, ERROR_CODES.FORBIDDEN, 'Org-wide role required.');
        }
      }

      const objectKey = `exports/${orgId}/${jobId}.csv`;
      const [file] = await db
        .select()
        .from(uploadedFiles)
        .where(
          and(
            eq(uploadedFiles.organisationId, orgId),
            eq(uploadedFiles.objectKey, objectKey),
          ),
        )
        .limit(1);

      if (file) {
        const reportType = String(
          (evt.payloadJson as Record<string, unknown>)?.reportType ?? 'REPORT',
        ).toLowerCase();
        const downloadUrl = createPresignedS3Url(env, {
          method: 'GET',
          objectKey: file.objectKey,
          expiresInSec: 300,
          responseContentDisposition: `attachment; filename="${reportType}-${jobId.slice(0, 8)}.csv"`,
          responseContentType: 'text/csv; charset=utf-8',
        });
        return reply.status(200).send({
          exportJobId: jobId,
          jobId,
          status: 'COMPLETED',
          fileId: file.id,
          downloadUrl,
        });
      }

      return reply.status(200).send({
        exportJobId: jobId,
        jobId,
        status: evt.status === 'FAILED' ? 'FAILED' : 'QUEUED',
        fileId: null,
        downloadUrl: null,
      });
    },
  );

  // --- Notifications ---
  function visibleNotificationRoleMatch(role: string) {
    if (role === 'OWNER') {
      return or(
        isNull(notifications.targetRole),
        sql`${notifications.targetRole} IN ('OWNER', 'MANAGER')`,
      )!;
    }
    return or(isNull(notifications.targetRole), eq(notifications.targetRole, role))!;
  }

  function isNotificationAllowedForAuth(
    auth: NonNullable<FastifyRequest['auth']>,
    n: { userId: string | null; storeId: string | null; targetRole: string | null },
  ): boolean {
    if (n.userId !== null && n.userId !== auth.userId) {
      return false;
    }
    return auth.roleScopes.some((scope) => {
      const roleMatches =
        n.targetRole === null ||
        n.targetRole === scope.role ||
        (scope.role === 'OWNER' && n.targetRole === 'MANAGER');
      if (!roleMatches) return false;
      if (n.storeId === null) {
        return scope.storeId === null;
      }
      return scope.storeId === null || scope.storeId === n.storeId;
    });
  }

  app.get(
    '/notifications',
    { preHandler: [authenticate, requireRole(ROLE_ENUM)] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const auth = request.auth!;
      const query = NotificationsQuerySchema.parse(request.query);

      if (auth.roleScopes.length === 0) {
        return reply.status(200).send({ data: [], page: { nextCursor: null, hasMore: false } });
      }

      const conditions = [
        eq(notifications.organisationId, orgId),
        or(isNull(notifications.userId), eq(notifications.userId, auth.userId))!,
      ];
      if (query.unreadOnly === 'true') conditions.push(isNull(notifications.readAt));
      if (query.type) conditions.push(eq(notifications.type, query.type));
      if (query.severity) conditions.push(eq(notifications.severity, query.severity));

      const scopeOrs = auth.roleScopes.map((scope) => {
        const roleCond = visibleNotificationRoleMatch(scope.role);
        if (scope.storeId === null) {
          return roleCond;
        }
        return and(eq(notifications.storeId, scope.storeId), roleCond)!;
      });
      conditions.push(or(...scopeOrs)!);

      if (query.cursor) {
        const cur = decodeCursor(query.cursor);
        const curDate = new Date(cur.t);
        conditions.push(
          or(
            lt(notifications.createdAt, curDate),
            and(eq(notifications.createdAt, curDate), lt(notifications.id, cur.id)),
          )!,
        );
      }

      const rows = await db
        .select()
        .from(notifications)
        .where(and(...conditions))
        .orderBy(desc(notifications.createdAt), desc(notifications.id))
        .limit(query.limit + 1);

      const mapped = rows.map((r) => ({ ...r, message: r.body }));
      return reply.status(200).send(
        buildCursorPage(mapped, query.limit, (r) => ({ t: r.createdAt, id: r.id })),
      );
    },
  );

  const markReadHandler = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ) => {
    const orgId = request.auth!.orgId!;
    const { id } = z.object({ id: UuidSchema }).parse(request.params);

    const [existing] = await db
      .select()
      .from(notifications)
      .where(and(eq(notifications.organisationId, orgId), eq(notifications.id, id)))
      .limit(1);

    if (!existing) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Notification not found.');
    }

    if (!isNotificationAllowedForAuth(request.auth!, existing)) {
      throw new AppError(403, ERROR_CODES.FORBIDDEN, 'Access denied for this notification.');
    }

    const [updated] = await db
      .update(notifications)
      .set({ readAt: existing.readAt ?? new Date() })
      .where(eq(notifications.id, existing.id))
      .returning();

    return reply.status(200).send({ ...updated!, message: updated!.body });
  };

  app.post(
    '/notifications/:id/read',
    { preHandler: [authenticate, requireRole(ROLE_ENUM)] },
    markReadHandler,
  );

  app.patch(
    '/notifications/:id/read',
    { preHandler: [authenticate, requireRole(ROLE_ENUM)] },
    markReadHandler,
  );
}
