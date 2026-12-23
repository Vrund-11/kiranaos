import { type Env } from '@kiranaos/config';
import {
  CreateStockAdjustmentSchema,
  CreateStockTransferSchema,
  CursorPageQuerySchema,
  ERROR_CODES,
  formatScaled4,
  InventoryLedgerQuerySchema,
  OUTBOX_EVENT_TYPES,
  parseQuantity4,
  ReceiveStockTransferSchema,
  ReconciliationRepairSchema,
  ROLE_ENUM,
  TRANSFER_STATUS_ENUM,
  UuidSchema,
} from '@kiranaos/contracts';
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  ilike,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  sql,
} from 'drizzle-orm';
import { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import { type Database } from '../../db/client.js';
import {
  inventoryLedger,
  outboxEvents,
  productBatches,
  products,
  stockAdjustments,
  stockAdjustmentItems,
  stockBalances,
  stockTransferItems,
  stockTransfers,
  stores,
} from '../../db/schema/index.js';
import { buildCursorPage, decodeCursor } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import {
  extractIdempotencyKey,
  runWithIdempotencyTx,
  sendIdempotentReply,
} from '../../lib/idempotency.js';
import {
  executeStockAdjustmentInTx,
  generateDocNumber,
  getStoreLocalDate,
  lockStockAndBatches,
  selectFefoOrFifoBatches,
  StockConflictError,
  withRetryableLockTx,
} from '../../lib/stock-tx.js';
import { createAuthHelpers, requireStoreAccess } from '../../plugins/auth.js';

const ExpiringQuerySchema = CursorPageQuerySchema.extend({
  storeId: UuidSchema,
  days: z.coerce.number().int().min(1).max(365).default(30),
  includeExpired: z.enum(['true', 'false']).default('true'),
});

const TransferQuerySchema = CursorPageQuerySchema.extend({
  storeId: UuidSchema.optional(),
  status: z.enum(TRANSFER_STATUS_ENUM).optional(),
});

export async function registerInventoryRoutes(
  app: FastifyInstance,
  deps: { db: Database; env: Env },
): Promise<void> {
  const { db, env } = deps;
  const { authenticate, requireRole } = createAuthHelpers(db, env);

  // Static inventory endpoints MUST precede /inventory/:productId
  app.get(
    '/inventory/balances',
    { preHandler: [authenticate, requireRole(ROLE_ENUM)] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const query = CursorPageQuerySchema.extend({
        storeId: UuidSchema,
        search: z.string().trim().optional(),
        active: z.enum(['true', 'false', 'all']).default('true'),
      }).parse(request.query);
      await requireStoreAccess(db, request.auth!, query.storeId, ROLE_ENUM);

      const conditions = [
        eq(products.organisationId, orgId),
        isNull(products.deletedAt),
        eq(stockBalances.storeId, query.storeId),
      ];
      if (query.active !== 'all') {
        conditions.push(eq(products.active, query.active === 'true'));
      }
      if (query.search) {
        const pattern = `%${query.search}%`;
        conditions.push(or(ilike(products.name, pattern), ilike(products.sku, pattern))!);
      }
      if (query.cursor) {
        const cur = decodeCursor(query.cursor);
        const curDate = new Date(cur.t);
        conditions.push(
          or(
            lt(stockBalances.updatedAt, curDate),
            and(eq(stockBalances.updatedAt, curDate), lt(stockBalances.id, cur.id)),
          )!,
        );
      }

      const rows = await db
        .select({
          id: stockBalances.id,
          storeId: stockBalances.storeId,
          productId: products.id,
          productName: products.name,
          sku: products.sku,
          baseUnit: products.baseUnit,
          reorderLevel: products.reorderLevel,
          active: products.active,
          quantityOnHand: stockBalances.quantityOnHand,
          quantityReserved: stockBalances.quantityReserved,
          version: stockBalances.version,
          updatedAt: stockBalances.updatedAt,
        })
        .from(stockBalances)
        .innerJoin(
          products,
          and(
            eq(products.organisationId, stockBalances.organisationId),
            eq(products.id, stockBalances.productId),
          ),
        )
        .where(and(...conditions))
        .orderBy(desc(stockBalances.updatedAt), desc(stockBalances.id))
        .limit(query.limit + 1);

      return reply.status(200).send(
        buildCursorPage(rows, query.limit, (r) => ({ t: r.updatedAt, id: r.id })),
      );
    },
  );

  app.get(
    '/inventory/low-stock',
    { preHandler: [authenticate, requireRole(ROLE_ENUM)] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const query = CursorPageQuerySchema.extend({ storeId: UuidSchema }).parse(request.query);
      await requireStoreAccess(db, request.auth!, query.storeId, ROLE_ENUM);

      const conditions = [
        eq(products.organisationId, orgId),
        isNull(products.deletedAt),
        eq(products.active, true),
        eq(stockBalances.storeId, query.storeId),
        sql`${stockBalances.quantityOnHand} <= ${products.reorderLevel}`,
      ];

      if (query.cursor) {
        const cur = decodeCursor(query.cursor);
        const curDate = new Date(cur.t);
        conditions.push(
          or(
            lt(stockBalances.updatedAt, curDate),
            and(eq(stockBalances.updatedAt, curDate), lt(stockBalances.id, cur.id)),
          )!,
        );
      }

      const rows = await db
        .select({
          id: stockBalances.id,
          storeId: stockBalances.storeId,
          productId: products.id,
          productName: products.name,
          name: products.name,
          sku: products.sku,
          baseUnit: products.baseUnit,
          reorderLevel: products.reorderLevel,
          quantityOnHand: stockBalances.quantityOnHand,
          quantityReserved: stockBalances.quantityReserved,
          version: stockBalances.version,
          updatedAt: stockBalances.updatedAt,
        })
        .from(stockBalances)
        .innerJoin(
          products,
          and(
            eq(products.organisationId, stockBalances.organisationId),
            eq(products.id, stockBalances.productId),
          ),
        )
        .where(and(...conditions))
        .orderBy(desc(stockBalances.updatedAt), desc(stockBalances.id))
        .limit(query.limit + 1);

      return reply.status(200).send(
        buildCursorPage(rows, query.limit, (r) => ({ t: r.updatedAt, id: r.id })),
      );
    },
  );

  app.get(
    '/inventory/expiring',
    { preHandler: [authenticate, requireRole(ROLE_ENUM)] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const query = ExpiringQuerySchema.parse(request.query);
      const store = await requireStoreAccess(db, request.auth!, query.storeId, ROLE_ENUM);

      const dateRes = await db.execute(
        sql`SELECT ((NOW() AT TIME ZONE ${store.timezone})::date)::text AS today, (((NOW() AT TIME ZONE ${store.timezone})::date + ${query.days} * INTERVAL '1 day')::date)::text AS cutoff`,
      );
      const { today, cutoff } = dateRes.rows[0] as { today: string; cutoff: string };

      const conditions = [
        eq(productBatches.organisationId, orgId),
        eq(productBatches.storeId, query.storeId),
        gt(productBatches.quantity, '0'),
        isNotNull(productBatches.expiresAt),
        lte(productBatches.expiresAt, cutoff),
        isNull(products.deletedAt),
      ];

      if (query.includeExpired === 'false') {
        conditions.push(gt(productBatches.expiresAt, today));
      }

      if (query.cursor) {
        const cur = decodeCursor(query.cursor);
        const curDate = cur.t.slice(0, 10);
        conditions.push(
          or(
            gt(productBatches.expiresAt, curDate),
            and(eq(productBatches.expiresAt, curDate), gt(productBatches.id, cur.id)),
          )!,
        );
      }

      const rows = await db
        .select({
          id: productBatches.id,
          productId: productBatches.productId,
          productName: products.name,
          sku: products.sku,
          baseUnit: products.baseUnit,
          batchNumber: productBatches.batchNumber,
          quantity: productBatches.quantity,
          unitCostMinor: productBatches.unitCostMinor,
          expiresAt: productBatches.expiresAt,
          receivedAt: productBatches.receivedAt,
        })
        .from(productBatches)
        .innerJoin(
          products,
          and(
            eq(products.organisationId, productBatches.organisationId),
            eq(products.id, productBatches.productId),
          ),
        )
        .where(and(...conditions))
        .orderBy(asc(productBatches.expiresAt), asc(productBatches.id))
        .limit(query.limit + 1);

      return reply.status(200).send(
        buildCursorPage(rows, query.limit, (r) => ({ t: r.expiresAt!, id: r.id })),
      );
    },
  );

  app.get(
    '/inventory/ledger',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'INVENTORY_CLERK', 'ACCOUNTANT'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const query = InventoryLedgerQuerySchema.parse(request.query);
      await requireStoreAccess(db, request.auth!, query.storeId, [
        'OWNER',
        'MANAGER',
        'INVENTORY_CLERK',
        'ACCOUNTANT',
      ]);

      const conditions = [
        eq(inventoryLedger.organisationId, orgId),
        eq(inventoryLedger.storeId, query.storeId),
      ];
      if (query.productId) conditions.push(eq(inventoryLedger.productId, query.productId));
      if (query.eventType) conditions.push(eq(inventoryLedger.eventType, query.eventType));
      if (query.from) conditions.push(gte(inventoryLedger.createdAt, new Date(query.from)));
      if (query.to) conditions.push(lte(inventoryLedger.createdAt, new Date(query.to)));

      if (query.cursor) {
        const cur = decodeCursor(query.cursor);
        const curDate = new Date(cur.t);
        conditions.push(
          or(
            lt(inventoryLedger.createdAt, curDate),
            and(eq(inventoryLedger.createdAt, curDate), lt(inventoryLedger.id, cur.id)),
          )!,
        );
      }

      const rows = await db
        .select({
          id: inventoryLedger.id,
          organisationId: inventoryLedger.organisationId,
          storeId: inventoryLedger.storeId,
          productId: inventoryLedger.productId,
          productName: products.name,
          sku: products.sku,
          batchId: inventoryLedger.batchId,
          batchNumber: productBatches.batchNumber,
          eventType: inventoryLedger.eventType,
          quantityDelta: inventoryLedger.quantityDelta,
          unitCostMinor: inventoryLedger.unitCostMinor,
          referenceType: inventoryLedger.referenceType,
          referenceId: inventoryLedger.referenceId,
          actorId: inventoryLedger.actorId,
          commandId: inventoryLedger.commandId,
          reason: inventoryLedger.reason,
          createdAt: inventoryLedger.createdAt,
        })
        .from(inventoryLedger)
        .innerJoin(
          products,
          and(
            eq(products.organisationId, inventoryLedger.organisationId),
            eq(products.id, inventoryLedger.productId),
          ),
        )
        .leftJoin(
          productBatches,
          and(
            eq(productBatches.organisationId, inventoryLedger.organisationId),
            eq(productBatches.id, inventoryLedger.batchId),
          ),
        )
        .where(and(...conditions))
        .orderBy(desc(inventoryLedger.createdAt), desc(inventoryLedger.id))
        .limit(query.limit + 1);

      return reply.status(200).send(
        buildCursorPage(rows, query.limit, (r) => ({ t: r.createdAt, id: r.id })),
      );
    },
  );

  const reconciliationHandler = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ) => {
    const orgId = request.auth!.orgId!;
    const query = z.object({ storeId: UuidSchema.optional() }).parse(request.query);

    let scopedStoreIds: string[] | null = null;
    if (query.storeId) {
      await requireStoreAccess(db, request.auth!, query.storeId, ['OWNER', 'MANAGER', 'ACCOUNTANT']);
      scopedStoreIds = [query.storeId];
    } else {
      const hasOrgWide = request.auth!.roleScopes.some((s) => s.storeId === null);
      if (!hasOrgWide) {
        const allowed = request.auth!.roleScopes
          .filter((s) => ['OWNER', 'MANAGER', 'ACCOUNTANT'].includes(s.role))
          .map((s) => s.storeId)
          .filter((id): id is string => id !== null);
        if (allowed.length === 0) {
          return reply.status(200).send({ storeId: null, driftCount: 0, drifts: [] });
        }
        scopedStoreIds = allowed;
      }
    }

    const storeFilterSql = scopedStoreIds
      ? sql`AND sb.store_id IN (${sql.join(
          scopedStoreIds.map((id) => sql`${id}::uuid`),
          sql`, `,
        )})`
      : sql``;

    const ledgerStoreFilterSql = scopedStoreIds
      ? sql`AND store_id IN (${sql.join(
          scopedStoreIds.map((id) => sql`${id}::uuid`),
          sql`, `,
        )})`
      : sql``;

    const res = await db.execute(sql`
      WITH ledger_sum AS (
        SELECT store_id, product_id, COALESCE(SUM(quantity_delta), 0) AS ledger_qty
        FROM inventory_ledger
        WHERE organisation_id = ${orgId}::uuid ${ledgerStoreFilterSql}
        GROUP BY store_id, product_id
      ),
      batch_sum AS (
        SELECT store_id, product_id, COALESCE(SUM(quantity), 0) AS batch_qty
        FROM product_batches
        WHERE organisation_id = ${orgId}::uuid ${ledgerStoreFilterSql}
        GROUP BY store_id, product_id
      )
      SELECT
        sb.store_id,
        sb.product_id,
        p.name AS product_name,
        p.sku AS sku,
        sb.quantity_on_hand AS balance_qty,
        COALESCE(l.ledger_qty, 0) AS ledger_qty,
        COALESCE(b.batch_qty, 0) AS batch_qty,
        sb.quantity_on_hand - COALESCE(l.ledger_qty, 0) AS balance_vs_ledger_drift,
        sb.quantity_on_hand - COALESCE(b.batch_qty, 0) AS balance_vs_batch_drift
      FROM stock_balances sb
      INNER JOIN products p ON p.organisation_id = sb.organisation_id AND p.id = sb.product_id
      LEFT JOIN ledger_sum l ON l.store_id = sb.store_id AND l.product_id = sb.product_id
      LEFT JOIN batch_sum b ON b.store_id = sb.store_id AND b.product_id = sb.product_id
      WHERE sb.organisation_id = ${orgId}::uuid
        ${storeFilterSql}
        AND (
          sb.quantity_on_hand <> COALESCE(l.ledger_qty, 0)
          OR (sb.quantity_on_hand >= 0 AND sb.quantity_on_hand <> COALESCE(b.batch_qty, 0))
        )
      ORDER BY sb.store_id ASC, sb.product_id ASC
    `);

    const drifts = (res.rows as Record<string, unknown>[]).map((r) => ({
      storeId: String(r.store_id),
      productId: String(r.product_id),
      productName: String(r.product_name),
      sku: String(r.sku),
      balanceQty: String(r.balance_qty),
      ledgerQty: String(r.ledger_qty),
      batchQty: String(r.batch_qty),
      balanceVsLedgerDrift: String(r.balance_vs_ledger_drift),
      balanceVsBatchDrift: String(r.balance_vs_batch_drift),
    }));

    return reply.status(200).send({
      storeId: query.storeId ?? null,
      driftCount: drifts.length,
      drifts,
    });
  };

  app.get(
    '/inventory/reconciliation',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'ACCOUNTANT'])] },
    reconciliationHandler,
  );

  app.get(
    '/inventory/reconcile',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'ACCOUNTANT'])] },
    reconciliationHandler,
  );

  app.post(
    '/inventory/reconciliation/repair',
    { preHandler: [authenticate, requireRole(['OWNER'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const idemKey = extractIdempotencyKey(request, { required: true });
      const body = ReconciliationRepairSchema.parse(request.body);
      if (body.direction === 'LEDGER_CORRECTION_TO_COUNT' && body.countedQuantity === undefined) {
        throw new AppError(
          400,
          ERROR_CODES.VALIDATION_ERROR,
          'countedQuantity is required when direction is LEDGER_CORRECTION_TO_COUNT.',
        );
      }
      const outcome = await withRetryableLockTx(db, async (tx) => {
        await requireStoreAccess(tx, request.auth!, body.storeId, ['OWNER']);
        return runWithIdempotencyTx(
          tx,
          {
            organisationId: orgId,
            storeId: body.storeId,
            actorId: request.auth!.userId,
            routeKey: 'POST /api/v1/inventory/reconciliation/repair',
            idemKey,
            payload: body,
            statusCode: 200,
          },
          async () => {
            const [prod] = await tx
              .select()
              .from(products)
              .where(
                and(
                  eq(products.organisationId, orgId),
                  eq(products.id, body.productId),
                  isNull(products.deletedAt),
                ),
              )
              .limit(1);
            if (!prod) {
              throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Product not found.');
            }

            const { balanceMap } = await lockStockAndBatches(tx, orgId, [
              { storeId: body.storeId, productId: body.productId },
            ]);
            const bal = balanceMap.get(`${body.storeId}:${body.productId}`)!;

            const ledgerRes = await tx.execute(sql`
              SELECT COALESCE(SUM(quantity_delta), 0)::text AS qty
              FROM inventory_ledger
              WHERE organisation_id = ${orgId}::uuid
                AND store_id = ${body.storeId}::uuid
                AND product_id = ${body.productId}::uuid
            `);
            const ledgerQtyScaled4 = parseQuantity4(
              String((ledgerRes.rows[0] as { qty: string }).qty),
              { allowZero: true },
            );

            if (body.direction === 'ALIGN_BALANCE_TO_LEDGER') {
              const targetFormatted = formatScaled4(ledgerQtyScaled4);
              await tx
                .update(stockBalances)
                .set({
                  quantityOnHand: targetFormatted,
                  version: bal.version + 1,
                })
                .where(eq(stockBalances.id, bal.id));

              await tx.insert(outboxEvents).values({
                organisationId: orgId,
                storeId: body.storeId,
                eventType: OUTBOX_EVENT_TYPES.RECONCILIATION_REPAIRED,
                aggregateType: 'STOCK_BALANCE',
                aggregateId: bal.id,
                payloadJson: {
                  storeId: body.storeId,
                  productId: body.productId,
                  direction: body.direction,
                  previousBalance: bal.quantityOnHand,
                  repairedBalance: targetFormatted,
                  reason: body.reason,
                },
              });

              return {
                storeId: body.storeId,
                productId: body.productId,
                direction: body.direction,
                previousBalance: bal.quantityOnHand,
                repairedBalance: targetFormatted,
              };
            }

            const countedScaled4 = parseQuantity4(body.countedQuantity!, { allowZero: true });
            const ledgerDeltaScaled4 = countedScaled4 - ledgerQtyScaled4;

            if (ledgerDeltaScaled4 !== 0n) {
              const [adj] = await tx
                .insert(stockAdjustments)
                .values({
                  organisationId: orgId,
                  storeId: body.storeId,
                  reasonCode: 'RECONCILIATION_REPAIR',
                  notes: body.reason,
                  status: 'COMMITTED',
                  actorId: request.auth!.userId,
                  approvedBy: request.auth!.userId,
                })
                .returning();

              await tx.insert(stockAdjustmentItems).values({
                organisationId: orgId,
                adjustmentId: adj!.id,
                productId: body.productId,
                batchId: null,
                quantityDelta: formatScaled4(ledgerDeltaScaled4),
                countedQuantity: formatScaled4(countedScaled4),
                unitCostMinor: prod.costPriceMinor,
              });

              await tx.insert(inventoryLedger).values({
                organisationId: orgId,
                storeId: body.storeId,
                productId: body.productId,
                batchId: null,
                eventType: 'RECONCILIATION_REPAIR',
                quantityDelta: formatScaled4(ledgerDeltaScaled4),
                unitCostMinor: prod.costPriceMinor,
                referenceType: 'RECONCILIATION',
                referenceId: adj!.id,
                actorId: request.auth!.userId,
                reason: body.reason,
              });
            }

            const repairedFormatted = formatScaled4(countedScaled4);
            await tx
              .update(stockBalances)
              .set({
                quantityOnHand: repairedFormatted,
                version: bal.version + 1,
              })
              .where(eq(stockBalances.id, bal.id));

            await tx.insert(outboxEvents).values({
              organisationId: orgId,
              storeId: body.storeId,
              eventType: OUTBOX_EVENT_TYPES.RECONCILIATION_REPAIRED,
              aggregateType: 'STOCK_BALANCE',
              aggregateId: bal.id,
              payloadJson: {
                storeId: body.storeId,
                productId: body.productId,
                direction: body.direction,
                previousBalance: bal.quantityOnHand,
                repairedBalance: repairedFormatted,
                ledgerDelta: formatScaled4(ledgerDeltaScaled4),
                reason: body.reason,
              },
            });

            return {
              storeId: body.storeId,
              productId: body.productId,
              direction: body.direction,
              previousBalance: bal.quantityOnHand,
              repairedBalance: repairedFormatted,
              ledgerDelta: formatScaled4(ledgerDeltaScaled4),
            };
          },
        );
      });

      return sendIdempotentReply(reply, outcome);
    },
  );

  app.get(
    '/inventory/:productId',
    { preHandler: [authenticate, requireRole(ROLE_ENUM)] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const { productId } = z.object({ productId: UuidSchema }).parse(request.params);
      const { storeId } = z.object({ storeId: UuidSchema }).parse(request.query);
      await requireStoreAccess(db, request.auth!, storeId, ROLE_ENUM);

      const [product] = await db
        .select()
        .from(products)
        .where(
          and(
            eq(products.organisationId, orgId),
            eq(products.id, productId),
            isNull(products.deletedAt),
          ),
        )
        .limit(1);

      if (!product) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Product not found.');
      }

      const [balance] = await db
        .select()
        .from(stockBalances)
        .where(
          and(
            eq(stockBalances.organisationId, orgId),
            eq(stockBalances.storeId, storeId),
            eq(stockBalances.productId, product.id),
          ),
        )
        .limit(1);

      const batches = await db
        .select()
        .from(productBatches)
        .where(
          and(
            eq(productBatches.organisationId, orgId),
            eq(productBatches.storeId, storeId),
            eq(productBatches.productId, product.id),
            gt(productBatches.quantity, '0'),
          ),
        )
        .orderBy(asc(productBatches.expiresAt), asc(productBatches.receivedAt), asc(productBatches.id));

      const recentLedger = await db
        .select()
        .from(inventoryLedger)
        .where(
          and(
            eq(inventoryLedger.organisationId, orgId),
            eq(inventoryLedger.storeId, storeId),
            eq(inventoryLedger.productId, product.id),
          ),
        )
        .orderBy(desc(inventoryLedger.createdAt), desc(inventoryLedger.id))
        .limit(20);

      return reply.status(200).send({
        product,
        balance: balance ? { ...balance, baseUnit: product.baseUnit } : null,
        batches,
        recentLedger,
      });
    },
  );

  // --- Stock Adjustments ---
  app.post(
    '/stock-adjustments',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'INVENTORY_CLERK'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const idemKey = extractIdempotencyKey(request, { required: true });
      const body = CreateStockAdjustmentSchema.parse(request.body);
      if (body.reasonCode === 'RECONCILIATION_REPAIR') {
        throw new AppError(
          403,
          ERROR_CODES.FORBIDDEN,
          'RECONCILIATION_REPAIR must use the OWNER-only reconciliation repair endpoint.',
        );
      }

      const outcome = await withRetryableLockTx(db, async (tx) => {
        await requireStoreAccess(tx, request.auth!, body.storeId, [
          'OWNER',
          'MANAGER',
          'INVENTORY_CLERK',
        ]);
        return runWithIdempotencyTx(
          tx,
          {
            organisationId: orgId,
            storeId: body.storeId,
            actorId: request.auth!.userId,
            routeKey: 'POST /api/v1/stock-adjustments',
            idemKey,
            payload: body,
            statusCode: 201,
          },
          () =>
            executeStockAdjustmentInTx(tx, {
              organisationId: orgId,
              storeId: body.storeId,
              actorId: request.auth!.userId,
              reasonCode: body.reasonCode,
              notes: body.notes ?? null,
              items: body.items,
            }),
        );
      });

      return sendIdempotentReply(reply, outcome);
    },
  );

  // --- Stock Transfers ---
  app.get(
    '/stock-transfers',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'INVENTORY_CLERK'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const query = TransferQuerySchema.parse(request.query);
      const conditions = [eq(stockTransfers.organisationId, orgId)];

      if (query.storeId) {
        await requireStoreAccess(db, request.auth!, query.storeId, [
          'OWNER',
          'MANAGER',
          'INVENTORY_CLERK',
        ]);
        conditions.push(
          or(
            eq(stockTransfers.fromStoreId, query.storeId),
            eq(stockTransfers.toStoreId, query.storeId),
          )!,
        );
      } else {
        const hasOrgWide = request.auth!.roleScopes.some((s) => s.storeId === null);
        if (!hasOrgWide) {
          const allowed = request.auth!.roleScopes
            .map((s) => s.storeId)
            .filter((id): id is string => id !== null);
          if (allowed.length === 0) {
            return reply.status(200).send({ data: [], page: { nextCursor: null, hasMore: false } });
          }
          conditions.push(
            or(
              inArray(stockTransfers.fromStoreId, allowed),
              inArray(stockTransfers.toStoreId, allowed),
            )!,
          );
        }
      }

      if (query.status) conditions.push(eq(stockTransfers.status, query.status));

      if (query.cursor) {
        const cur = decodeCursor(query.cursor);
        const curDate = new Date(cur.t);
        conditions.push(
          or(
            lt(stockTransfers.createdAt, curDate),
            and(eq(stockTransfers.createdAt, curDate), lt(stockTransfers.id, cur.id)),
          )!,
        );
      }

      const rows = await db
        .select()
        .from(stockTransfers)
        .where(and(...conditions))
        .orderBy(desc(stockTransfers.createdAt), desc(stockTransfers.id))
        .limit(query.limit + 1);

      const page = buildCursorPage(rows, query.limit, (r) => ({ t: r.createdAt, id: r.id }));
      if (page.data.length === 0) {
        return reply.status(200).send(page);
      }

      const transferIds = page.data.map((t) => t.id);
      const storeIds = Array.from(
        new Set(page.data.flatMap((t) => [t.fromStoreId, t.toStoreId])),
      );

      const [storeRows, itemRows] = await Promise.all([
        db
          .select({ id: stores.id, name: stores.name })
          .from(stores)
          .where(and(eq(stores.organisationId, orgId), inArray(stores.id, storeIds))),
        db
          .select({
            id: stockTransferItems.id,
            transferId: stockTransferItems.transferId,
            productId: stockTransferItems.productId,
            productName: products.name,
            quantityRequested: stockTransferItems.quantityRequested,
            quantityDispatched: stockTransferItems.quantityDispatched,
            quantityReceived: stockTransferItems.quantityReceived,
            unitCostMinor: stockTransferItems.unitCostMinor,
          })
          .from(stockTransferItems)
          .innerJoin(
            products,
            and(
              eq(products.organisationId, stockTransferItems.organisationId),
              eq(products.id, stockTransferItems.productId),
            ),
          )
          .where(
            and(
              eq(stockTransferItems.organisationId, orgId),
              inArray(stockTransferItems.transferId, transferIds),
            ),
          ),
      ]);

      const storeNameMap = new Map(storeRows.map((s) => [s.id, s.name]));
      const itemsByTransfer = new Map<string, typeof itemRows>();
      for (const it of itemRows) {
        const list = itemsByTransfer.get(it.transferId) ?? [];
        list.push(it);
        itemsByTransfer.set(it.transferId, list);
      }

      return reply.status(200).send({
        data: page.data.map((t) => ({
          ...t,
          fromStoreName: storeNameMap.get(t.fromStoreId) ?? null,
          toStoreName: storeNameMap.get(t.toStoreId) ?? null,
          items: itemsByTransfer.get(t.id) ?? [],
        })),
        page: page.page,
      });
    },
  );

  app.get(
    '/stock-transfers/:transferId',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'INVENTORY_CLERK'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const { transferId } = z.object({ transferId: UuidSchema }).parse(request.params);

      const [transfer] = await db
        .select()
        .from(stockTransfers)
        .where(and(eq(stockTransfers.organisationId, orgId), eq(stockTransfers.id, transferId)))
        .limit(1);

      if (!transfer) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Stock transfer not found.');
      }

      const hasOrgWide = request.auth!.roleScopes.some((s) => s.storeId === null);
      if (!hasOrgWide) {
        const allowed = new Set(
          request.auth!.roleScopes
            .filter((s) => ['OWNER', 'MANAGER', 'INVENTORY_CLERK'].includes(s.role))
            .map((s) => s.storeId),
        );
        if (!allowed.has(transfer.fromStoreId) && !allowed.has(transfer.toStoreId)) {
          throw new AppError(403, ERROR_CODES.FORBIDDEN, 'Access denied for this transfer.');
        }
      }

      const [storeRows, items] = await Promise.all([
        db
          .select({ id: stores.id, name: stores.name })
          .from(stores)
          .where(
            and(
              eq(stores.organisationId, orgId),
              inArray(stores.id, [transfer.fromStoreId, transfer.toStoreId]),
            ),
          ),
        db
          .select({
            id: stockTransferItems.id,
            transferId: stockTransferItems.transferId,
            productId: stockTransferItems.productId,
            productName: products.name,
            sourceBatchId: stockTransferItems.sourceBatchId,
            destBatchId: stockTransferItems.destBatchId,
            quantityRequested: stockTransferItems.quantityRequested,
            quantityDispatched: stockTransferItems.quantityDispatched,
            quantityReceived: stockTransferItems.quantityReceived,
            unitCostMinor: stockTransferItems.unitCostMinor,
          })
          .from(stockTransferItems)
          .innerJoin(
            products,
            and(
              eq(products.organisationId, stockTransferItems.organisationId),
              eq(products.id, stockTransferItems.productId),
            ),
          )
          .where(
            and(
              eq(stockTransferItems.organisationId, orgId),
              eq(stockTransferItems.transferId, transfer.id),
            ),
          ),
      ]);
      const storeNameMap = new Map(storeRows.map((s) => [s.id, s.name]));

      return reply.status(200).send({
        ...transfer,
        fromStoreName: storeNameMap.get(transfer.fromStoreId) ?? null,
        toStoreName: storeNameMap.get(transfer.toStoreId) ?? null,
        items,
      });
    },
  );

  app.post(
    '/stock-transfers',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const idemKey = extractIdempotencyKey(request, { required: false });
      const body = CreateStockTransferSchema.parse(request.body);
      await requireStoreAccess(db, request.auth!, body.fromStoreId, ['OWNER', 'MANAGER']);

      const [toStore] = await db
        .select({ id: stores.id })
        .from(stores)
        .where(
          and(
            eq(stores.organisationId, orgId),
            eq(stores.id, body.toStoreId),
            isNull(stores.deletedAt),
          ),
        )
        .limit(1);
      if (!toStore) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Destination store not found.');
      }

      const outcome = await db.transaction(async (tx) => {
        await requireStoreAccess(tx, request.auth!, body.fromStoreId, ['OWNER', 'MANAGER']);
        return runWithIdempotencyTx(
          tx,
          {
            organisationId: orgId,
            storeId: body.fromStoreId,
            actorId: request.auth!.userId,
            routeKey: 'POST /api/v1/stock-transfers',
            idemKey,
            payload: body,
            statusCode: 201,
          },
          async () => {
            const productIds = Array.from(new Set(body.items.map((i) => i.productId)));
            const productRows = await tx
              .select()
              .from(products)
              .where(
                and(
                  eq(products.organisationId, orgId),
                  inArray(products.id, productIds),
                  isNull(products.deletedAt),
                ),
              );
            const productMap = new Map(productRows.map((p) => [p.id, p]));
            for (const pid of productIds) {
              if (!productMap.has(pid)) {
                throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, `Product ${pid} not found.`);
              }
            }

            const [transfer] = await tx
              .insert(stockTransfers)
              .values({
                organisationId: orgId,
                transferNumber: generateDocNumber('TR'),
                fromStoreId: body.fromStoreId,
                toStoreId: body.toStoreId,
                status: 'DRAFT',
                notes: body.notes ?? null,
                requestedBy: request.auth!.userId,
              })
              .returning();

            const createdItems = await tx
              .insert(stockTransferItems)
              .values(
                body.items.map((it) => ({
                  organisationId: orgId,
                  transferId: transfer!.id,
                  productId: it.productId,
                  quantityRequested: formatScaled4(parseQuantity4(it.quantityRequested)),
                  unitCostMinor: productMap.get(it.productId)!.costPriceMinor,
                })),
              )
              .returning();

            return {
              transferId: transfer!.id,
              ...transfer!,
              items: createdItems,
            };
          },
        );
      });

      return sendIdempotentReply(reply, outcome);
    },
  );

  app.post(
    '/stock-transfers/:transferId/dispatch',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'INVENTORY_CLERK'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const { transferId } = z.object({ transferId: UuidSchema }).parse(request.params);
      const idemKey = extractIdempotencyKey(request, { required: true });

      const outcome = await withRetryableLockTx(db, async (tx) => {
        const [transfer] = await tx
          .select()
          .from(stockTransfers)
          .where(and(eq(stockTransfers.organisationId, orgId), eq(stockTransfers.id, transferId)))
          .for('update')
          .limit(1);

        if (!transfer) {
          throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Stock transfer not found.');
        }

        const fromStore = await requireStoreAccess(tx, request.auth!, transfer.fromStoreId, [
          'OWNER',
          'MANAGER',
          'INVENTORY_CLERK',
        ]);

        return runWithIdempotencyTx(
          tx,
          {
            organisationId: orgId,
            storeId: transfer.fromStoreId,
            actorId: request.auth!.userId,
            routeKey: `POST /api/v1/stock-transfers/${transferId}/dispatch`,
            idemKey,
            payload: { transferId },
            statusCode: 200,
          },
          async () => {
            if (transfer.status !== 'DRAFT') {
              throw new AppError(
                409,
                ERROR_CODES.INVALID_STATE_TRANSITION,
                `Cannot dispatch transfer in status ${transfer.status}.`,
              );
            }

            const items = await tx
              .select()
              .from(stockTransferItems)
              .where(
                and(
                  eq(stockTransferItems.organisationId, orgId),
                  eq(stockTransferItems.transferId, transfer.id),
                ),
              )
              .for('update');

            const productIds = Array.from(new Set(items.map((i) => i.productId)));
            const productRows = await tx
              .select()
              .from(products)
              .where(and(eq(products.organisationId, orgId), inArray(products.id, productIds)));
            const productMap = new Map(productRows.map((p) => [p.id, p]));

            // Deterministic lock order across (storeId ASC, productId ASC) prevents AB-BA deadlocks
            const lockKeys = [
              ...productIds.map((productId) => ({ storeId: transfer.fromStoreId, productId })),
              ...productIds.map((productId) => ({ storeId: transfer.toStoreId, productId })),
            ];
            const { balanceMap, batchMap } = await lockStockAndBatches(tx, orgId, lockKeys);
            const storeLocalDate = await getStoreLocalDate(tx, fromStore.timezone);

            const batchRemaining = new Map<string, bigint>();
            for (const [, list] of batchMap) {
              for (const b of list) {
                batchRemaining.set(b.id, parseQuantity4(b.quantity, { allowZero: true }));
              }
            }

            const balanceUsedByProduct = new Map<string, bigint>();

            for (const item of items) {
              const prod = productMap.get(item.productId)!;
              const reqScaled4 = parseQuantity4(item.quantityRequested);
              const key = `${transfer.fromStoreId}:${item.productId}`;
              const bal = balanceMap.get(key)!;
              const onHand = parseQuantity4(bal.quantityOnHand, { allowZero: true });
              const reserved = parseQuantity4(bal.quantityReserved, { allowZero: true });
              const alreadyUsed = balanceUsedByProduct.get(item.productId) ?? 0n;
              const netAvailable = onHand - reserved - alreadyUsed;

              const batches = (batchMap.get(key) ?? []).map((b) => ({
                ...b,
                quantity: formatScaled4(batchRemaining.get(b.id) ?? 0n),
              }));
              const selection = selectFefoOrFifoBatches(batches, reqScaled4, {
                trackExpiry: prod.trackExpiry,
                storeLocalDate,
                allowExpiredOverride: false,
              });

              const effectiveAvailable =
                netAvailable < selection.availableSellableScaled4
                  ? netAvailable < 0n
                    ? 0n
                    : netAvailable
                  : selection.availableSellableScaled4;

              if (effectiveAvailable < reqScaled4) {
                throw new StockConflictError({
                  productId: item.productId,
                  requestedFormatted: formatScaled4(reqScaled4),
                  availableFormatted: formatScaled4(effectiveAvailable),
                  expiredExcludedFormatted: formatScaled4(selection.expiredExcludedScaled4),
                  balanceVersion: bal.version,
                });
              }

              const allocs = selection.allocations;
              for (let idx = 0; idx < allocs.length; idx++) {
                const alloc = allocs[idx]!;
                const nextQty = (batchRemaining.get(alloc.batchId) ?? 0n) - alloc.quantityScaled4;
                batchRemaining.set(alloc.batchId, nextQty);
                await tx
                  .update(productBatches)
                  .set({ quantity: formatScaled4(nextQty) })
                  .where(eq(productBatches.id, alloc.batchId));

                if (idx === 0) {
                  await tx
                    .update(stockTransferItems)
                    .set({
                      sourceBatchId: alloc.batchId,
                      quantityRequested: alloc.quantityFormatted,
                      quantityDispatched: alloc.quantityFormatted,
                      unitCostMinor: alloc.unitCostMinor,
                    })
                    .where(eq(stockTransferItems.id, item.id));
                } else {
                  await tx.insert(stockTransferItems).values({
                    organisationId: orgId,
                    transferId: transfer.id,
                    productId: item.productId,
                    sourceBatchId: alloc.batchId,
                    quantityRequested: alloc.quantityFormatted,
                    quantityDispatched: alloc.quantityFormatted,
                    unitCostMinor: alloc.unitCostMinor,
                  });
                }

                await tx.insert(inventoryLedger).values({
                  organisationId: orgId,
                  storeId: transfer.fromStoreId,
                  productId: item.productId,
                  batchId: alloc.batchId,
                  eventType: 'TRANSFER_OUT',
                  quantityDelta: formatScaled4(-alloc.quantityScaled4),
                  unitCostMinor: alloc.unitCostMinor,
                  referenceType: 'STOCK_TRANSFER',
                  referenceId: transfer.id,
                  actorId: request.auth!.userId,
                  reason: `Transfer ${transfer.transferNumber} dispatch`,
                });
              }

              balanceUsedByProduct.set(item.productId, alreadyUsed + reqScaled4);
            }

            for (const [productId, used] of balanceUsedByProduct) {
              const bal = balanceMap.get(`${transfer.fromStoreId}:${productId}`)!;
              const nextOnHand = parseQuantity4(bal.quantityOnHand, { allowZero: true }) - used;
              await tx
                .update(stockBalances)
                .set({
                  quantityOnHand: formatScaled4(nextOnHand),
                  version: bal.version + 1,
                })
                .where(eq(stockBalances.id, bal.id));
            }

            const [updated] = await tx
              .update(stockTransfers)
              .set({
                status: 'DISPATCHED',
                dispatchedBy: request.auth!.userId,
                dispatchedAt: new Date(),
              })
              .where(eq(stockTransfers.id, transfer.id))
              .returning();

            const finalItems = await tx
              .select()
              .from(stockTransferItems)
              .where(
                and(
                  eq(stockTransferItems.organisationId, orgId),
                  eq(stockTransferItems.transferId, transfer.id),
                ),
              );

            await tx.insert(outboxEvents).values({
              organisationId: orgId,
              storeId: transfer.fromStoreId,
              eventType: OUTBOX_EVENT_TYPES.TRANSFER_DISPATCHED,
              aggregateType: 'STOCK_TRANSFER',
              aggregateId: transfer.id,
              payloadJson: {
                transferId: transfer.id,
                transferNumber: transfer.transferNumber,
                fromStoreId: transfer.fromStoreId,
                toStoreId: transfer.toStoreId,
              },
            });

            return {
              ...updated!,
              items: finalItems,
            };
          },
        );
      });

      return sendIdempotentReply(reply, outcome);
    },
  );

  app.post(
    '/stock-transfers/:transferId/receive',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'INVENTORY_CLERK'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const { transferId } = z.object({ transferId: UuidSchema }).parse(request.params);
      const idemKey = extractIdempotencyKey(request, { required: true });
      const body = ReceiveStockTransferSchema.parse(request.body);

      const outcome = await withRetryableLockTx(db, async (tx) => {
        const [transfer] = await tx
          .select()
          .from(stockTransfers)
          .where(and(eq(stockTransfers.organisationId, orgId), eq(stockTransfers.id, transferId)))
          .for('update')
          .limit(1);

        if (!transfer) {
          throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Stock transfer not found.');
        }

        await requireStoreAccess(tx, request.auth!, transfer.toStoreId, [
          'OWNER',
          'MANAGER',
          'INVENTORY_CLERK',
        ]);

        return runWithIdempotencyTx(
          tx,
          {
            organisationId: orgId,
            storeId: transfer.toStoreId,
            actorId: request.auth!.userId,
            routeKey: `POST /api/v1/stock-transfers/${transferId}/receive`,
            idemKey,
            payload: body,
            statusCode: 200,
          },
          async () => {
            if (transfer.status !== 'DISPATCHED' && transfer.status !== 'PARTIALLY_RECEIVED') {
              throw new AppError(
                409,
                ERROR_CODES.INVALID_STATE_TRANSITION,
                `Cannot receive transfer in status ${transfer.status}.`,
              );
            }

            const tItems = await tx
              .select()
              .from(stockTransferItems)
              .where(
                and(
                  eq(stockTransferItems.organisationId, orgId),
                  eq(stockTransferItems.transferId, transfer.id),
                ),
              )
              .for('update');
            const tItemMap = new Map(tItems.map((it) => [it.id, it]));

            const productIds = Array.from(new Set(tItems.map((i) => i.productId)));
            const lockKeys = productIds.map((productId) => ({
              storeId: transfer.toStoreId,
              productId,
            }));
            const { balanceMap } = await lockStockAndBatches(tx, orgId, lockKeys);

            const addedByProduct = new Map<string, bigint>();
            const recvMap = new Map<string, bigint>(
              tItems.map((it) => [it.id, parseQuantity4(it.quantityReceived, { allowZero: true })]),
            );

            for (const reqItem of body.items) {
              const tItem = tItemMap.get(reqItem.transferItemId);
              if (!tItem) {
                throw new AppError(
                  404,
                  ERROR_CODES.NOT_FOUND,
                  `Transfer item ${reqItem.transferItemId} not found.`,
                );
              }
              const addScaled4 = parseQuantity4(reqItem.quantityReceived, { allowZero: true });
              const dispatchedScaled4 = parseQuantity4(tItem.quantityDispatched);
              const nextRecv = recvMap.get(tItem.id)! + addScaled4;
              if (nextRecv > dispatchedScaled4) {
                throw new AppError(
                  409,
                  ERROR_CODES.INVALID_STATE_TRANSITION,
                  'Received quantity exceeds dispatched quantity.',
                );
              }
              recvMap.set(tItem.id, nextRecv);

              if (addScaled4 > 0n) {
                let destBatchId = tItem.destBatchId;
                if (destBatchId) {
                  const [destBatch] = await tx
                    .select()
                    .from(productBatches)
                    .where(eq(productBatches.id, destBatchId))
                    .for('update')
                    .limit(1);
                  const nextQty =
                    parseQuantity4(destBatch!.quantity, { allowZero: true }) + addScaled4;
                  await tx
                    .update(productBatches)
                    .set({ quantity: formatScaled4(nextQty) })
                    .where(eq(productBatches.id, destBatchId));
                } else {
                  let expiresAt: string | null = null;
                  if (tItem.sourceBatchId) {
                    const [srcBatch] = await tx
                      .select({ expiresAt: productBatches.expiresAt })
                      .from(productBatches)
                      .where(eq(productBatches.id, tItem.sourceBatchId))
                      .limit(1);
                    expiresAt = srcBatch?.expiresAt ?? null;
                  }
                  const [createdBatch] = await tx
                    .insert(productBatches)
                    .values({
                      organisationId: orgId,
                      storeId: transfer.toStoreId,
                      productId: tItem.productId,
                      batchNumber: `TR-${transfer.transferNumber}-${tItem.id.slice(0, 6)}`.slice(
                        0,
                        64,
                      ),
                      quantity: formatScaled4(addScaled4),
                      unitCostMinor: tItem.unitCostMinor,
                      expiresAt,
                    })
                    .returning();
                  destBatchId = createdBatch!.id;
                }

                await tx
                  .update(stockTransferItems)
                  .set({
                    destBatchId,
                    quantityReceived: formatScaled4(nextRecv),
                  })
                  .where(eq(stockTransferItems.id, tItem.id));

                await tx.insert(inventoryLedger).values({
                  organisationId: orgId,
                  storeId: transfer.toStoreId,
                  productId: tItem.productId,
                  batchId: destBatchId,
                  eventType: 'TRANSFER_IN',
                  quantityDelta: formatScaled4(addScaled4),
                  unitCostMinor: tItem.unitCostMinor,
                  referenceType: 'STOCK_TRANSFER',
                  referenceId: transfer.id,
                  actorId: request.auth!.userId,
                  reason: `Transfer ${transfer.transferNumber} receive`,
                });

                addedByProduct.set(
                  tItem.productId,
                  (addedByProduct.get(tItem.productId) ?? 0n) + addScaled4,
                );
              }
            }

            for (const [productId, added] of addedByProduct) {
              const bal = balanceMap.get(`${transfer.toStoreId}:${productId}`)!;
              const nextOnHand = parseQuantity4(bal.quantityOnHand, { allowZero: true }) + added;
              await tx
                .update(stockBalances)
                .set({
                  quantityOnHand: formatScaled4(nextOnHand),
                  version: bal.version + 1,
                })
                .where(eq(stockBalances.id, bal.id));
            }

            const allReceived = tItems.every(
              (it) => recvMap.get(it.id)! >= parseQuantity4(it.quantityDispatched),
            );
            const nextStatus = allReceived ? 'RECEIVED' : 'PARTIALLY_RECEIVED';

            const [updated] = await tx
              .update(stockTransfers)
              .set({
                status: nextStatus,
                receivedBy: request.auth!.userId,
                receivedAt: new Date(),
              })
              .where(eq(stockTransfers.id, transfer.id))
              .returning();

            await tx.insert(outboxEvents).values({
              organisationId: orgId,
              storeId: transfer.toStoreId,
              eventType: OUTBOX_EVENT_TYPES.TRANSFER_RECEIVED,
              aggregateType: 'STOCK_TRANSFER',
              aggregateId: transfer.id,
              payloadJson: {
                transferId: transfer.id,
                transferNumber: transfer.transferNumber,
                status: nextStatus,
              },
            });

            return updated!;
          },
        );
      });

      return sendIdempotentReply(reply, outcome);
    },
  );

  app.post(
    '/stock-transfers/:transferId/cancel',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const { transferId } = z.object({ transferId: UuidSchema }).parse(request.params);

      const updated = await db.transaction(async (tx) => {
        const [transfer] = await tx
          .select()
          .from(stockTransfers)
          .where(and(eq(stockTransfers.organisationId, orgId), eq(stockTransfers.id, transferId)))
          .for('update')
          .limit(1);

        if (!transfer) {
          throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Stock transfer not found.');
        }

        await requireStoreAccess(tx, request.auth!, transfer.fromStoreId, ['OWNER', 'MANAGER']);

        if (transfer.status !== 'DRAFT') {
          throw new AppError(
            409,
            ERROR_CODES.INVALID_STATE_TRANSITION,
            `Cannot cancel transfer in status ${transfer.status}.`,
          );
        }

        const [row] = await tx
          .update(stockTransfers)
          .set({ status: 'CANCELLED' })
          .where(eq(stockTransfers.id, transfer.id))
          .returning();
        return row!;
      });

      return reply.status(200).send(updated);
    },
  );
}
