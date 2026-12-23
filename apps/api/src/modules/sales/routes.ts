import { type Env } from '@kiranaos/config';
import {
  CreateSaleSchema,
  ERROR_CODES,
  formatScaled4,
  OUTBOX_EVENT_TYPES,
  parseQuantity4,
  SaleQuerySchema,
  UuidSchema,
  VoidSaleSchema,
} from '@kiranaos/contracts';
import { and, desc, eq, gte, inArray, isNull, lt, lte, or } from 'drizzle-orm';
import { type FastifyInstance } from 'fastify';
import { z } from 'zod';
import { type Database } from '../../db/client.js';
import {
  creditEntries,
  customers,
  inventoryLedger,
  outboxEvents,
  productBatches,
  products,
  saleItems,
  sales,
  stockBalances,
} from '../../db/schema/index.js';
import { buildCursorPage, decodeCursor } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import {
  extractIdempotencyKey,
  runWithIdempotencyTx,
  sendIdempotentReply,
} from '../../lib/idempotency.js';
import {
  executeSaleInTx,
  lockStockAndBatches,
  withRetryableLockTx,
} from '../../lib/stock-tx.js';
import { createAuthHelpers, requireStoreAccess } from '../../plugins/auth.js';

export async function registerSalesRoutes(
  app: FastifyInstance,
  deps: { db: Database; env: Env },
): Promise<void> {
  const { db, env } = deps;
  const { authenticate, requireRole } = createAuthHelpers(db, env);

  app.post(
    '/sales',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'CASHIER'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const idemKey = extractIdempotencyKey(request, { required: true });
      const body = CreateSaleSchema.parse(request.body);

      const outcome = await withRetryableLockTx(db, async (tx) => {
        await requireStoreAccess(tx, request.auth!, body.storeId, ['OWNER', 'MANAGER', 'CASHIER']);

        const isManagerOrOwner = request.auth!.roleScopes.some(
          (s) =>
            (s.role === 'OWNER' || s.role === 'MANAGER') &&
            (s.storeId === null || s.storeId === body.storeId),
        );

        if (body.overrideReason && !isManagerOrOwner) {
          throw new AppError(
            403,
            ERROR_CODES.FORBIDDEN,
            'Only OWNER or MANAGER can apply sale overrides.',
          );
        }

        return runWithIdempotencyTx(
          tx,
          {
            organisationId: orgId,
            storeId: body.storeId,
            actorId: request.auth!.userId,
            routeKey: 'POST /api/v1/sales',
            idemKey,
            payload: body,
            statusCode: 201,
          },
          () =>
            executeSaleInTx(tx, {
              organisationId: orgId,
              storeId: body.storeId,
              actorId: request.auth!.userId,
              customerId: body.customerId ?? null,
              paymentMethod: body.paymentMethod,
              amountPaidMinor: body.amountPaidMinor,
              items: body.items,
              overrideBy: body.overrideReason ? request.auth!.userId : null,
              overrideReason: body.overrideReason ?? null,
              allowExpiredOverride: Boolean(body.overrideReason && isManagerOrOwner),
              canApplyDiscount: isManagerOrOwner,
            }),
        );
      });

      return sendIdempotentReply(reply, outcome);
    },
  );

  app.get(
    '/sales',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'CASHIER', 'ACCOUNTANT'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const query = SaleQuerySchema.parse(request.query);
      const conditions = [eq(sales.organisationId, orgId)];

      if (query.storeId) {
        await requireStoreAccess(db, request.auth!, query.storeId, [
          'OWNER',
          'MANAGER',
          'CASHIER',
          'ACCOUNTANT',
        ]);
        conditions.push(eq(sales.storeId, query.storeId));
      } else {
        const hasOrgWide = request.auth!.roleScopes.some((s) => s.storeId === null);
        if (!hasOrgWide) {
          const allowed = request.auth!.roleScopes
            .map((s) => s.storeId)
            .filter((id): id is string => id !== null);
          if (allowed.length === 0) {
            return reply.status(200).send({ data: [], page: { nextCursor: null, hasMore: false } });
          }
          conditions.push(inArray(sales.storeId, allowed));
        }
      }

      if (query.paymentStatus) conditions.push(eq(sales.paymentStatus, query.paymentStatus));
      if (query.from) conditions.push(gte(sales.createdAt, new Date(query.from)));
      if (query.to) conditions.push(lte(sales.createdAt, new Date(query.to)));

      if (query.cursor) {
        const cur = decodeCursor(query.cursor);
        const curDate = new Date(cur.t);
        conditions.push(
          or(
            lt(sales.createdAt, curDate),
            and(eq(sales.createdAt, curDate), lt(sales.id, cur.id)),
          )!,
        );
      }

      const rows = await db
        .select()
        .from(sales)
        .where(and(...conditions))
        .orderBy(desc(sales.createdAt), desc(sales.id))
        .limit(query.limit + 1);

      const page = buildCursorPage(rows, query.limit, (r) => ({ t: r.createdAt, id: r.id }));
      if (page.data.length === 0) {
        return reply.status(200).send(page);
      }

      const saleIds = page.data.map((s) => s.id);
      const itemRows = await db
        .select({
          id: saleItems.id,
          saleId: saleItems.saleId,
          productId: saleItems.productId,
          productName: products.name,
          batchId: saleItems.batchId,
          inputUnit: saleItems.inputUnit,
          inputQuantity: saleItems.inputQuantity,
          quantity: saleItems.quantity,
          unitPriceMinor: saleItems.unitPriceMinor,
          discountMinor: saleItems.discountMinor,
          taxRateBps: saleItems.taxRateBps,
          taxMinor: saleItems.taxMinor,
          lineTotalMinor: saleItems.lineTotalMinor,
        })
        .from(saleItems)
        .innerJoin(
          products,
          and(
            eq(products.organisationId, saleItems.organisationId),
            eq(products.id, saleItems.productId),
          ),
        )
        .where(and(eq(saleItems.organisationId, orgId), inArray(saleItems.saleId, saleIds)));

      const itemsBySale = new Map<string, typeof itemRows>();
      for (const it of itemRows) {
        const list = itemsBySale.get(it.saleId) ?? [];
        list.push(it);
        itemsBySale.set(it.saleId, list);
      }

      return reply.status(200).send({
        data: page.data.map((s) => ({
          ...s,
          saleId: s.id,
          items: itemsBySale.get(s.id) ?? [],
        })),
        page: page.page,
      });
    },
  );

  app.get(
    '/sales/:saleId',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'CASHIER', 'ACCOUNTANT'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const { saleId } = z.object({ saleId: UuidSchema }).parse(request.params);

      const [sale] = await db
        .select()
        .from(sales)
        .where(and(eq(sales.organisationId, orgId), eq(sales.id, saleId)))
        .limit(1);

      if (!sale) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Sale not found.');
      }

      await requireStoreAccess(db, request.auth!, sale.storeId, [
        'OWNER',
        'MANAGER',
        'CASHIER',
        'ACCOUNTANT',
      ]);

      const items = await db
        .select({
          id: saleItems.id,
          productId: saleItems.productId,
          productName: products.name,
          sku: products.sku,
          baseUnit: products.baseUnit,
          batchId: saleItems.batchId,
          inputUnit: saleItems.inputUnit,
          inputQuantity: saleItems.inputQuantity,
          quantity: saleItems.quantity,
          unitPriceMinor: saleItems.unitPriceMinor,
          discountMinor: saleItems.discountMinor,
          taxRateBps: saleItems.taxRateBps,
          taxMinor: saleItems.taxMinor,
          lineTotalMinor: saleItems.lineTotalMinor,
        })
        .from(saleItems)
        .innerJoin(
          products,
          and(
            eq(products.organisationId, saleItems.organisationId),
            eq(products.id, saleItems.productId),
          ),
        )
        .where(and(eq(saleItems.organisationId, orgId), eq(saleItems.saleId, sale.id)));

      return reply.status(200).send({
        ...sale,
        saleId: sale.id,
        items,
      });
    },
  );

  app.post(
    '/sales/:saleId/void',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const { saleId } = z.object({ saleId: UuidSchema }).parse(request.params);
      const idemKey = extractIdempotencyKey(request, { required: true });
      const body = VoidSaleSchema.parse(request.body);

      const outcome = await withRetryableLockTx(db, async (tx) => {
        const [sale] = await tx
          .select()
          .from(sales)
          .where(and(eq(sales.organisationId, orgId), eq(sales.id, saleId)))
          .for('update')
          .limit(1);

        if (!sale) {
          throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Sale not found.');
        }

        await requireStoreAccess(tx, request.auth!, sale.storeId, ['OWNER', 'MANAGER']);

        return runWithIdempotencyTx(
          tx,
          {
            organisationId: orgId,
            storeId: sale.storeId,
            actorId: request.auth!.userId,
            routeKey: `POST /api/v1/sales/${saleId}/void`,
            idemKey,
            payload: body,
            statusCode: 200,
          },
          async () => {
            if (sale.status !== 'COMPLETED') {
              throw new AppError(
                409,
                ERROR_CODES.INVALID_STATE_TRANSITION,
                `Cannot void sale in status ${sale.status}.`,
              );
            }

            const items = await tx
              .select()
              .from(saleItems)
              .where(and(eq(saleItems.organisationId, orgId), eq(saleItems.saleId, sale.id)));

            const productIds = Array.from(new Set(items.map((i) => i.productId)));
            const lockKeys = productIds.map((productId) => ({ storeId: sale.storeId, productId }));
            const { balanceMap } = await lockStockAndBatches(tx, orgId, lockKeys);

            const productRows =
              productIds.length > 0
                ? await tx
                    .select({ id: products.id, costPriceMinor: products.costPriceMinor })
                    .from(products)
                    .where(and(eq(products.organisationId, orgId), inArray(products.id, productIds)))
                : [];
            const costMap = new Map(productRows.map((p) => [p.id, p.costPriceMinor]));

            const addedByProduct = new Map<string, bigint>();

            for (const item of items) {
              const qtyScaled4 = parseQuantity4(item.quantity);
              let batchUnitCost = costMap.get(item.productId) ?? 0;

              if (item.batchId) {
                const [batch] = await tx
                  .select()
                  .from(productBatches)
                  .where(
                    and(
                      eq(productBatches.organisationId, orgId),
                      eq(productBatches.id, item.batchId),
                    ),
                  )
                  .for('update')
                  .limit(1);

                if (batch) {
                  batchUnitCost = batch.unitCostMinor;
                  const nextBatchQty =
                    parseQuantity4(batch.quantity, { allowZero: true }) + qtyScaled4;
                  await tx
                    .update(productBatches)
                    .set({ quantity: formatScaled4(nextBatchQty) })
                    .where(eq(productBatches.id, batch.id));
                }
              }

              await tx.insert(inventoryLedger).values({
                organisationId: orgId,
                storeId: sale.storeId,
                productId: item.productId,
                batchId: item.batchId,
                eventType: 'SALE_VOID',
                quantityDelta: formatScaled4(qtyScaled4),
                unitCostMinor: batchUnitCost,
                referenceType: 'SALE',
                referenceId: sale.id,
                actorId: request.auth!.userId,
                reason: body.reason,
              });

              addedByProduct.set(
                item.productId,
                (addedByProduct.get(item.productId) ?? 0n) + qtyScaled4,
              );
            }

            for (const [productId, added] of addedByProduct) {
              const bal = balanceMap.get(`${sale.storeId}:${productId}`)!;
              const nextOnHand = parseQuantity4(bal.quantityOnHand, { allowZero: true }) + added;
              await tx
                .update(stockBalances)
                .set({
                  quantityOnHand: formatScaled4(nextOnHand),
                  version: bal.version + 1,
                })
                .where(eq(stockBalances.id, bal.id));
            }

            let customerBalanceAfterMinor: number | null = null;
            if (sale.customerId && sale.amountCreditMinor > 0) {
              const [customer] = await tx
                .select()
                .from(customers)
                .where(
                  and(
                    eq(customers.organisationId, orgId),
                    eq(customers.id, sale.customerId),
                    isNull(customers.deletedAt),
                  ),
                )
                .for('update')
                .limit(1);

              if (customer) {
                const nextBal = customer.currentBalanceMinor - sale.amountCreditMinor;
                await tx
                  .update(customers)
                  .set({ currentBalanceMinor: nextBal })
                  .where(eq(customers.id, customer.id));

                await tx.insert(creditEntries).values({
                  organisationId: orgId,
                  customerId: customer.id,
                  storeId: sale.storeId,
                  saleId: sale.id,
                  type: 'VOID_CREDIT',
                  amountMinor: -sale.amountCreditMinor,
                  balanceAfterMinor: nextBal,
                  actorId: request.auth!.userId,
                  notes: body.reason,
                });
                customerBalanceAfterMinor = nextBal;
              }
            }

            const [updatedSale] = await tx
              .update(sales)
              .set({
                status: 'VOIDED',
                paymentStatus: 'REFUNDED',
              })
              .where(eq(sales.id, sale.id))
              .returning();

            await tx.insert(outboxEvents).values({
              organisationId: orgId,
              storeId: sale.storeId,
              eventType: OUTBOX_EVENT_TYPES.SALE_VOIDED,
              aggregateType: 'SALE',
              aggregateId: sale.id,
              payloadJson: {
                saleId: sale.id,
                storeId: sale.storeId,
                receiptNumber: sale.receiptNumber,
                reason: body.reason,
              },
            });

            return {
              ...updatedSale!,
              saleId: updatedSale!.id,
              customerBalanceAfterMinor,
            };
          },
        );
      });

      return sendIdempotentReply(reply, outcome);
    },
  );
}
