import { type Env } from '@kiranaos/config';
import {
  CreateSaleReturnSchema,
  CreateSaleSchema,
  ERROR_CODES,
  formatScaled4,
  OUTBOX_EVENT_TYPES,
  parseQuantity4,
  SaleQuerySchema,
  UuidSchema,
  VoidSaleSchema,
} from '@kiranaos/contracts';
import { and, desc, eq, gte, ilike, inArray, isNull, lt, lte, or } from 'drizzle-orm';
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
  saleReturnItems,
  saleReturns,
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
  generateDocNumber,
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
      if (query.paymentMethod) conditions.push(eq(sales.paymentMethod, query.paymentMethod));
      if (query.status) conditions.push(eq(sales.status, query.status));
      if (query.search) conditions.push(ilike(sales.receiptNumber, `%${query.search}%`));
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

      const [items, returnRows, returnItemRows] = await Promise.all([
        db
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
          .where(and(eq(saleItems.organisationId, orgId), eq(saleItems.saleId, sale.id))),
        db
          .select()
          .from(saleReturns)
          .where(and(eq(saleReturns.organisationId, orgId), eq(saleReturns.saleId, sale.id)))
          .orderBy(desc(saleReturns.createdAt)),
        db
          .select({
            saleItemId: saleReturnItems.saleItemId,
            quantity: saleReturnItems.quantity,
            refundMinor: saleReturnItems.refundMinor,
          })
          .from(saleReturnItems)
          .innerJoin(
            saleReturns,
            and(
              eq(saleReturns.organisationId, saleReturnItems.organisationId),
              eq(saleReturns.id, saleReturnItems.returnId),
            ),
          )
          .where(and(eq(saleReturns.organisationId, orgId), eq(saleReturns.saleId, sale.id))),
      ]);

      const returnedScaled4ByItem = new Map<string, bigint>();
      for (const rItem of returnItemRows) {
        returnedScaled4ByItem.set(
          rItem.saleItemId,
          (returnedScaled4ByItem.get(rItem.saleItemId) ?? 0n) + parseQuantity4(rItem.quantity),
        );
      }

      return reply.status(200).send({
        ...sale,
        saleId: sale.id,
        items: items.map((it) => ({
          ...it,
          returnedQuantity: formatScaled4(returnedScaled4ByItem.get(it.id) ?? 0n),
        })),
        returns: returnRows,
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

  app.post(
    '/sales/:saleId/returns',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'CASHIER'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const { saleId } = z.object({ saleId: UuidSchema }).parse(request.params);
      const idemKey = extractIdempotencyKey(request, { required: true });
      const body = CreateSaleReturnSchema.parse(request.body);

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

        await requireStoreAccess(tx, request.auth!, sale.storeId, [
          'OWNER',
          'MANAGER',
          'CASHIER',
        ]);

        return runWithIdempotencyTx(
          tx,
          {
            organisationId: orgId,
            storeId: sale.storeId,
            actorId: request.auth!.userId,
            routeKey: `POST /api/v1/sales/${saleId}/returns`,
            idemKey,
            payload: body,
            statusCode: 201,
          },
          async () => {
            if (sale.status !== 'COMPLETED') {
              throw new AppError(
                409,
                ERROR_CODES.INVALID_STATE_TRANSITION,
                `Cannot return items from sale in status ${sale.status}.`,
              );
            }

            const sItems = await tx
              .select()
              .from(saleItems)
              .where(and(eq(saleItems.organisationId, orgId), eq(saleItems.saleId, sale.id)));
            const sItemMap = new Map(sItems.map((it) => [it.id, it]));

            const priorReturnItems = await tx
              .select({
                saleItemId: saleReturnItems.saleItemId,
                quantity: saleReturnItems.quantity,
                refundMinor: saleReturnItems.refundMinor,
              })
              .from(saleReturnItems)
              .innerJoin(
                saleReturns,
                and(
                  eq(saleReturns.organisationId, saleReturnItems.organisationId),
                  eq(saleReturns.id, saleReturnItems.returnId),
                ),
              )
              .where(and(eq(saleReturns.organisationId, orgId), eq(saleReturns.saleId, sale.id)));

            const returnedByItem = new Map<string, bigint>();
            const refundedByItem = new Map<string, number>();
            for (const pr of priorReturnItems) {
              returnedByItem.set(
                pr.saleItemId,
                (returnedByItem.get(pr.saleItemId) ?? 0n) + parseQuantity4(pr.quantity),
              );
              refundedByItem.set(
                pr.saleItemId,
                (refundedByItem.get(pr.saleItemId) ?? 0) + pr.refundMinor,
              );
            }

            const returnCalcs: Array<{
              saleItem: typeof saleItems.$inferSelect;
              qtyScaled4: bigint;
              refundMinor: number;
            }> = [];

            for (const reqItem of body.items) {
              const sItem = sItemMap.get(reqItem.saleItemId);
              if (!sItem) {
                throw new AppError(
                  404,
                  ERROR_CODES.NOT_FOUND,
                  `Sale item ${reqItem.saleItemId} not found on this sale.`,
                );
              }
              const reqScaled4 = parseQuantity4(reqItem.quantity);
              const soldScaled4 = parseQuantity4(sItem.quantity);
              const alreadyScaled4 = returnedByItem.get(sItem.id) ?? 0n;
              if (alreadyScaled4 + reqScaled4 > soldScaled4) {
                throw new AppError(
                  409,
                  ERROR_CODES.INVALID_STATE_TRANSITION,
                  `Return quantity exceeds remaining returnable quantity for item ${sItem.id}.`,
                );
              }
              returnedByItem.set(sItem.id, alreadyScaled4 + reqScaled4);

              const priorRefund = refundedByItem.get(sItem.id) ?? 0;
              const remainingRefundable = Math.max(0, sItem.lineTotalMinor - priorRefund);
              const proportional = Number(
                (BigInt(sItem.lineTotalMinor) * reqScaled4 + soldScaled4 / 2n) / soldScaled4,
              );
              const refundMinor = Math.min(remainingRefundable, proportional);
              refundedByItem.set(sItem.id, priorRefund + refundMinor);

              returnCalcs.push({ saleItem: sItem, qtyScaled4: reqScaled4, refundMinor });
            }

            const totalRefundMinor = returnCalcs.reduce((acc, r) => acc + r.refundMinor, 0);
            const productIds = Array.from(new Set(returnCalcs.map((r) => r.saleItem.productId)));
            const { balanceMap } = await lockStockAndBatches(
              tx,
              orgId,
              productIds.map((productId) => ({ storeId: sale.storeId, productId })),
            );

            const prodRows = await tx
              .select({ id: products.id, costPriceMinor: products.costPriceMinor })
              .from(products)
              .where(and(eq(products.organisationId, orgId), inArray(products.id, productIds)));
            const costMap = new Map(prodRows.map((p) => [p.id, p.costPriceMinor]));

            const effectiveRefundMethod =
              body.refundMethod ??
              (sale.customerId && sale.amountCreditMinor > 0 ? 'CREDIT_REVERSAL' : 'CASH');

            if (effectiveRefundMethod === 'CREDIT_REVERSAL' && !sale.customerId) {
              throw new AppError(
                400,
                ERROR_CODES.VALIDATION_ERROR,
                'CREDIT_REVERSAL requires a sale attached to a customer.',
              );
            }

            const [saleReturn] = await tx
              .insert(saleReturns)
              .values({
                organisationId: orgId,
                storeId: sale.storeId,
                saleId: sale.id,
                returnNumber: generateDocNumber('RET'),
                refundMethod: effectiveRefundMethod,
                refundAmountMinor: totalRefundMinor,
                reason: body.reason,
                processedBy: request.auth!.userId,
              })
              .returning();

            const addedByProduct = new Map<string, bigint>();
            const createdReturnItems = [];

            for (const calc of returnCalcs) {
              let batchUnitCost = costMap.get(calc.saleItem.productId) ?? 0;
              if (calc.saleItem.batchId) {
                const [batch] = await tx
                  .select()
                  .from(productBatches)
                  .where(
                    and(
                      eq(productBatches.organisationId, orgId),
                      eq(productBatches.id, calc.saleItem.batchId),
                    ),
                  )
                  .for('update')
                  .limit(1);
                if (batch) {
                  batchUnitCost = batch.unitCostMinor;
                  const nextQty =
                    parseQuantity4(batch.quantity, { allowZero: true }) + calc.qtyScaled4;
                  await tx
                    .update(productBatches)
                    .set({ quantity: formatScaled4(nextQty) })
                    .where(eq(productBatches.id, batch.id));
                }
              }

              const [retItem] = await tx
                .insert(saleReturnItems)
                .values({
                  organisationId: orgId,
                  returnId: saleReturn!.id,
                  saleItemId: calc.saleItem.id,
                  productId: calc.saleItem.productId,
                  batchId: calc.saleItem.batchId,
                  quantity: formatScaled4(calc.qtyScaled4),
                  refundMinor: calc.refundMinor,
                })
                .returning();
              createdReturnItems.push(retItem!);

              await tx.insert(inventoryLedger).values({
                organisationId: orgId,
                storeId: sale.storeId,
                productId: calc.saleItem.productId,
                batchId: calc.saleItem.batchId,
                eventType: 'RETURN',
                quantityDelta: formatScaled4(calc.qtyScaled4),
                unitCostMinor: batchUnitCost,
                referenceType: 'SALE_RETURN',
                referenceId: saleReturn!.id,
                actorId: request.auth!.userId,
                reason: body.reason,
              });

              addedByProduct.set(
                calc.saleItem.productId,
                (addedByProduct.get(calc.saleItem.productId) ?? 0n) + calc.qtyScaled4,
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
            if (effectiveRefundMethod === 'CREDIT_REVERSAL' && sale.customerId && totalRefundMinor > 0) {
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
                const reversalMinor = Math.min(
                  totalRefundMinor,
                  Math.max(0, customer.currentBalanceMinor),
                );
                if (reversalMinor > 0) {
                  const nextBal = customer.currentBalanceMinor - reversalMinor;
                  await tx
                    .update(customers)
                    .set({ currentBalanceMinor: nextBal })
                    .where(eq(customers.id, customer.id));
                  await tx.insert(creditEntries).values({
                    organisationId: orgId,
                    customerId: customer.id,
                    storeId: sale.storeId,
                    saleId: sale.id,
                    type: 'RETURN_CREDIT',
                    amountMinor: -reversalMinor,
                    balanceAfterMinor: nextBal,
                    actorId: request.auth!.userId,
                    notes: `Return ${saleReturn!.returnNumber}: ${body.reason}`,
                  });
                  customerBalanceAfterMinor = nextBal;
                } else {
                  customerBalanceAfterMinor = customer.currentBalanceMinor;
                }
              }
            }

            await tx.insert(outboxEvents).values({
              organisationId: orgId,
              storeId: sale.storeId,
              eventType: OUTBOX_EVENT_TYPES.SALE_RETURNED,
              aggregateType: 'SALE_RETURN',
              aggregateId: saleReturn!.id,
              payloadJson: {
                returnId: saleReturn!.id,
                returnNumber: saleReturn!.returnNumber,
                saleId: sale.id,
                refundMethod: effectiveRefundMethod,
                refundAmountMinor: totalRefundMinor,
              },
            });

            return {
              ...saleReturn!,
              items: createdReturnItems,
              customerBalanceAfterMinor,
            };
          },
        );
      });

      return sendIdempotentReply(reply, outcome);
    },
  );
}
