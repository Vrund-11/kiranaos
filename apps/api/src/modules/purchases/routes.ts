import { type Env } from '@kiranaos/config';
import {
  calculateLineAmounts,
  CreatePurchaseOrderSchema,
  ERROR_CODES,
  formatScaled4,
  parseQuantity4,
  PurchaseQuerySchema,
  ReceivePurchaseSchema,
  sumInvoiceLines,
  type TaxMode,
  UuidSchema,
} from '@kiranaos/contracts';
import { and, desc, eq, inArray, isNull, lt, or } from 'drizzle-orm';
import { type FastifyInstance } from 'fastify';
import { z } from 'zod';
import { type Database } from '../../db/client.js';
import {
  inventoryLedger,
  organisations,
  outboxEvents,
  productBatches,
  products,
  purchaseItems,
  purchaseOrderItems,
  purchaseOrders,
  purchaseReceipts,
  stockBalances,
  suppliers,
  uploadedFiles,
} from '../../db/schema/index.js';
import { buildCursorPage, decodeCursor } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import {
  extractIdempotencyKey,
  runWithIdempotencyTx,
  sendIdempotentReply,
} from '../../lib/idempotency.js';
import {
  convertInputQuantity,
  generateDocNumber,
  lockStockAndBatches,
  withRetryableLockTx,
} from '../../lib/stock-tx.js';
import { createAuthHelpers, requireStoreAccess } from '../../plugins/auth.js';

export async function registerPurchaseRoutes(
  app: FastifyInstance,
  deps: { db: Database; env: Env },
): Promise<void> {
  const { db, env } = deps;
  const { authenticate, requireRole } = createAuthHelpers(db, env);

  app.get(
    '/purchases',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'INVENTORY_CLERK', 'ACCOUNTANT'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const query = PurchaseQuerySchema.parse(request.query);
      const conditions = [eq(purchaseOrders.organisationId, orgId)];

      if (query.storeId) {
        await requireStoreAccess(db, request.auth!, query.storeId, [
          'OWNER',
          'MANAGER',
          'INVENTORY_CLERK',
          'ACCOUNTANT',
        ]);
        conditions.push(eq(purchaseOrders.storeId, query.storeId));
      } else {
        const hasOrgWide = request.auth!.roleScopes.some((s) => s.storeId === null);
        if (!hasOrgWide) {
          const allowed = request.auth!.roleScopes
            .map((s) => s.storeId)
            .filter((id): id is string => id !== null);
          if (allowed.length === 0) {
            return reply.status(200).send({ data: [], page: { nextCursor: null, hasMore: false } });
          }
          conditions.push(inArray(purchaseOrders.storeId, allowed));
        }
      }

      if (query.supplierId) conditions.push(eq(purchaseOrders.supplierId, query.supplierId));
      if (query.status) conditions.push(eq(purchaseOrders.status, query.status));

      if (query.cursor) {
        const cur = decodeCursor(query.cursor);
        const curDate = new Date(cur.t);
        conditions.push(
          or(
            lt(purchaseOrders.createdAt, curDate),
            and(eq(purchaseOrders.createdAt, curDate), lt(purchaseOrders.id, cur.id)),
          )!,
        );
      }

      const rows = await db
        .select()
        .from(purchaseOrders)
        .where(and(...conditions))
        .orderBy(desc(purchaseOrders.createdAt), desc(purchaseOrders.id))
        .limit(query.limit + 1);

      return reply.status(200).send(
        buildCursorPage(rows, query.limit, (r) => ({ t: r.createdAt, id: r.id })),
      );
    },
  );

  app.get(
    '/purchases/:purchaseId',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'INVENTORY_CLERK', 'ACCOUNTANT'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const { purchaseId } = z.object({ purchaseId: UuidSchema }).parse(request.params);

      const [po] = await db
        .select()
        .from(purchaseOrders)
        .where(and(eq(purchaseOrders.organisationId, orgId), eq(purchaseOrders.id, purchaseId)))
        .limit(1);

      if (!po) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Purchase order not found.');
      }

      await requireStoreAccess(db, request.auth!, po.storeId, [
        'OWNER',
        'MANAGER',
        'INVENTORY_CLERK',
        'ACCOUNTANT',
      ]);

      const items = await db
        .select()
        .from(purchaseOrderItems)
        .where(
          and(
            eq(purchaseOrderItems.organisationId, orgId),
            eq(purchaseOrderItems.purchaseOrderId, po.id),
          ),
        );

      const receipts = await db
        .select()
        .from(purchaseReceipts)
        .where(
          and(
            eq(purchaseReceipts.organisationId, orgId),
            eq(purchaseReceipts.purchaseOrderId, po.id),
          ),
        )
        .orderBy(desc(purchaseReceipts.receivedAt));

      return reply.status(200).send({
        ...po,
        items,
        receipts,
      });
    },
  );

  app.post(
    '/purchases',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const idemKey = extractIdempotencyKey(request, { required: false });
      const body = CreatePurchaseOrderSchema.parse(request.body);
      await requireStoreAccess(db, request.auth!, body.storeId, ['OWNER', 'MANAGER']);

      const outcome = await db.transaction((tx) =>
        runWithIdempotencyTx(
          tx,
          {
            organisationId: orgId,
            actorId: request.auth!.userId,
            routeKey: 'POST /api/v1/purchases',
            idemKey,
            payload: body,
            statusCode: 201,
          },
          async () => {
            const [org] = await tx
              .select({ currency: organisations.currency, taxMode: organisations.taxMode })
              .from(organisations)
              .where(eq(organisations.id, orgId))
              .limit(1);

            const [supplier] = await tx
              .select({ id: suppliers.id })
              .from(suppliers)
              .where(
                and(
                  eq(suppliers.organisationId, orgId),
                  eq(suppliers.id, body.supplierId),
                  isNull(suppliers.deletedAt),
                ),
              )
              .limit(1);
            if (!supplier) {
              throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Supplier not found.');
            }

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

            const lineCalcs = [];
            const itemPayloads: Array<{
              productId: string;
              inputUnit: string;
              inputQuantity: string;
              orderedQtyBase: string;
              unitCostMinor: number;
              taxRateBps: number;
            }> = [];

            for (const item of body.items) {
              const prod = productMap.get(item.productId)!;
              const converted = await convertInputQuantity(
                tx,
                orgId,
                prod,
                item.inputUnit,
                item.inputQuantity,
              );
              const amounts = calculateLineAmounts({
                unitPriceMinor: BigInt(item.unitCostMinor),
                qtyBaseScaled4: converted.baseScaled4,
                taxRateBps: item.taxRateBps,
                taxMode: (org?.taxMode as TaxMode) ?? 'EXCLUSIVE',
              });
              lineCalcs.push(amounts);
              itemPayloads.push({
                productId: item.productId,
                inputUnit: item.inputUnit,
                inputQuantity: formatScaled4(parseQuantity4(item.inputQuantity)),
                orderedQtyBase: converted.baseFormatted,
                unitCostMinor: item.unitCostMinor,
                taxRateBps: item.taxRateBps,
              });
            }

            const totals = sumInvoiceLines(lineCalcs, (org?.taxMode as TaxMode) ?? 'EXCLUSIVE');

            const [po] = await tx
              .insert(purchaseOrders)
              .values({
                organisationId: orgId,
                storeId: body.storeId,
                supplierId: supplier.id,
                poNumber: generateDocNumber('PO'),
                status: body.status,
                currency: org?.currency ?? 'INR',
                expectedTotalMinor: Number(totals.totalAmountMinor),
                notes: body.notes ?? null,
                createdBy: request.auth!.userId,
                orderedAt: body.status === 'ORDERED' ? new Date() : null,
              })
              .returning();

            const createdItems = await tx
              .insert(purchaseOrderItems)
              .values(
                itemPayloads.map((it) => ({
                  organisationId: orgId,
                  purchaseOrderId: po!.id,
                  ...it,
                })),
              )
              .returning();

            return {
              ...po!,
              items: createdItems,
            };
          },
        ),
      );

      return sendIdempotentReply(reply, outcome);
    },
  );

  app.post(
    '/purchases/:purchaseId/receive',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'INVENTORY_CLERK'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const { purchaseId } = z.object({ purchaseId: UuidSchema }).parse(request.params);
      const idemKey = extractIdempotencyKey(request, { required: true });
      const body = ReceivePurchaseSchema.parse(request.body);
      await requireStoreAccess(db, request.auth!, body.storeId, [
        'OWNER',
        'MANAGER',
        'INVENTORY_CLERK',
      ]);

      const outcome = await withRetryableLockTx(db, (tx) =>
        runWithIdempotencyTx(
          tx,
          {
            organisationId: orgId,
            actorId: request.auth!.userId,
            routeKey: `POST /api/v1/purchases/${purchaseId}/receive`,
            idemKey,
            payload: body,
            statusCode: 201,
          },
          async () => {
            const [org] = await tx
              .select({ currency: organisations.currency, taxMode: organisations.taxMode })
              .from(organisations)
              .where(eq(organisations.id, orgId))
              .limit(1);

            const [po] = await tx
              .select()
              .from(purchaseOrders)
              .where(and(eq(purchaseOrders.organisationId, orgId), eq(purchaseOrders.id, purchaseId)))
              .for('update')
              .limit(1);

            if (!po) {
              throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Purchase order not found.');
            }
            if (po.storeId !== body.storeId) {
              throw new AppError(
                400,
                ERROR_CODES.VALIDATION_ERROR,
                'storeId does not match purchase order store.',
              );
            }
            if (po.status !== 'ORDERED' && po.status !== 'PARTIALLY_RECEIVED') {
              throw new AppError(
                409,
                ERROR_CODES.INVALID_STATE_TRANSITION,
                `Cannot receive purchase order in status ${po.status}.`,
              );
            }

            if (body.invoiceFileId) {
              const [file] = await tx
                .select({ id: uploadedFiles.id })
                .from(uploadedFiles)
                .where(
                  and(
                    eq(uploadedFiles.organisationId, orgId),
                    eq(uploadedFiles.id, body.invoiceFileId),
                  ),
                )
                .limit(1);
              if (!file) {
                throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Invoice file not found.');
              }
            }

            const poItems = await tx
              .select()
              .from(purchaseOrderItems)
              .where(
                and(
                  eq(purchaseOrderItems.organisationId, orgId),
                  eq(purchaseOrderItems.purchaseOrderId, po.id),
                ),
              )
              .for('update');
            const poItemByProduct = new Map(poItems.map((it) => [it.productId, it]));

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
              if (!poItemByProduct.has(pid)) {
                throw new AppError(
                  400,
                  ERROR_CODES.VALIDATION_ERROR,
                  `Product ${pid} is not on purchase order ${po.poNumber}.`,
                );
              }
            }

            const lockKeys = productIds.map((productId) => ({ storeId: po.storeId, productId }));
            const { balanceMap } = await lockStockAndBatches(tx, orgId, lockKeys);

            const taxMode = (org?.taxMode as TaxMode) ?? 'EXCLUSIVE';
            const convertedLines = [];
            const poReceivedAccum = new Map<string, bigint>();
            for (const poIt of poItems) {
              poReceivedAccum.set(
                poIt.id,
                parseQuantity4(poIt.receivedQtyBase, { allowZero: true }),
              );
            }

            for (const item of body.items) {
              const prod = productMap.get(item.productId)!;
              if (prod.trackExpiry && !item.expiresAt) {
                throw new AppError(
                  400,
                  ERROR_CODES.VALIDATION_ERROR,
                  `expiresAt is required for expiry-tracked product ${prod.sku}.`,
                );
              }

              const converted = await convertInputQuantity(
                tx,
                orgId,
                prod,
                item.inputUnit,
                item.inputQuantity,
              );

              const poIt = poItemByProduct.get(prod.id)!;
              const orderedScaled4 = parseQuantity4(poIt.orderedQtyBase);
              const nextRecv = poReceivedAccum.get(poIt.id)! + converted.baseScaled4;
              if (nextRecv > orderedScaled4) {
                throw new AppError(
                  409,
                  ERROR_CODES.INVALID_STATE_TRANSITION,
                  `Received quantity exceeds ordered quantity for product ${prod.sku}.`,
                );
              }
              poReceivedAccum.set(poIt.id, nextRecv);

              const amounts = calculateLineAmounts({
                unitPriceMinor: BigInt(item.unitCostMinor),
                qtyBaseScaled4: converted.baseScaled4,
                taxRateBps: poIt.taxRateBps,
                taxMode,
              });

              convertedLines.push({
                item,
                prod,
                poIt,
                converted,
                amounts,
              });
            }

            const totals = sumInvoiceLines(
              convertedLines.map((l) => l.amounts),
              taxMode,
            );

            const [receipt] = await tx
              .insert(purchaseReceipts)
              .values({
                organisationId: orgId,
                storeId: po.storeId,
                supplierId: po.supplierId,
                purchaseOrderId: po.id,
                invoiceNumber: body.invoiceNumber ?? null,
                invoiceFileId: body.invoiceFileId ?? null,
                status: 'RECEIVED',
                currency: po.currency,
                subtotalMinor: Number(totals.subtotalMinor),
                taxMinor: Number(totals.taxMinor),
                totalAmountMinor: Number(totals.totalAmountMinor),
                receivedBy: request.auth!.userId,
              })
              .returning();

            const batchesCreated: Array<{
              batchId: string;
              productId: string;
              quantity: string;
              expiresAt: string | null;
            }> = [];

            const balanceDeltaByProduct = new Map<string, bigint>();

            for (const line of convertedLines) {
              const [existingBatch] = await tx
                .select({ id: productBatches.id })
                .from(productBatches)
                .where(
                  and(
                    eq(productBatches.storeId, po.storeId),
                    eq(productBatches.productId, line.prod.id),
                    eq(productBatches.batchNumber, line.item.batchNumber),
                  ),
                )
                .limit(1);

              if (existingBatch) {
                throw new AppError(
                  409,
                  ERROR_CODES.DUPLICATE_KEY,
                  `Batch number "${line.item.batchNumber}" already exists for product ${line.prod.sku} in this store.`,
                );
              }

              const [batch] = await tx
                .insert(productBatches)
                .values({
                  organisationId: orgId,
                  storeId: po.storeId,
                  productId: line.prod.id,
                  batchNumber: line.item.batchNumber,
                  quantity: line.converted.baseFormatted,
                  unitCostMinor: line.item.unitCostMinor,
                  expiresAt: line.item.expiresAt ?? null,
                })
                .returning();

              const [pItem] = await tx
                .insert(purchaseItems)
                .values({
                  organisationId: orgId,
                  receiptId: receipt!.id,
                  productId: line.prod.id,
                  batchId: batch!.id,
                  inputUnit: line.item.inputUnit,
                  inputQuantity: formatScaled4(parseQuantity4(line.item.inputQuantity)),
                  quantity: line.converted.baseFormatted,
                  unitCostMinor: line.item.unitCostMinor,
                  taxRateBps: line.poIt.taxRateBps,
                  taxMinor: Number(line.amounts.taxMinor),
                  lineTotalMinor: Number(line.amounts.lineTotalMinor),
                })
                .returning();

              await tx
                .update(productBatches)
                .set({ sourceReceiptItemId: pItem!.id })
                .where(eq(productBatches.id, batch!.id));

              await tx.insert(inventoryLedger).values({
                organisationId: orgId,
                storeId: po.storeId,
                productId: line.prod.id,
                batchId: batch!.id,
                eventType: 'PURCHASE_RECEIPT',
                quantityDelta: line.converted.baseFormatted,
                unitCostMinor: line.item.unitCostMinor,
                referenceType: 'PURCHASE_RECEIPT',
                referenceId: receipt!.id,
                actorId: request.auth!.userId,
                reason: `PO ${po.poNumber}`,
              });

              balanceDeltaByProduct.set(
                line.prod.id,
                (balanceDeltaByProduct.get(line.prod.id) ?? 0n) + line.converted.baseScaled4,
              );

              batchesCreated.push({
                batchId: batch!.id,
                productId: line.prod.id,
                quantity: batch!.quantity,
                expiresAt: batch!.expiresAt,
              });
            }

            for (const [productId, added] of balanceDeltaByProduct) {
              const bal = balanceMap.get(`${po.storeId}:${productId}`)!;
              const nextOnHand = parseQuantity4(bal.quantityOnHand, { allowZero: true }) + added;
              await tx
                .update(stockBalances)
                .set({
                  quantityOnHand: formatScaled4(nextOnHand),
                  version: bal.version + 1,
                })
                .where(eq(stockBalances.id, bal.id));
            }

            let allFullyReceived = true;
            for (const poIt of poItems) {
              const newRecv = poReceivedAccum.get(poIt.id)!;
              const ordered = parseQuantity4(poIt.orderedQtyBase);
              if (newRecv < ordered) {
                allFullyReceived = false;
              }
              await tx
                .update(purchaseOrderItems)
                .set({ receivedQtyBase: formatScaled4(newRecv) })
                .where(eq(purchaseOrderItems.id, poIt.id));
            }

            const nextPoStatus = allFullyReceived ? 'RECEIVED' : 'PARTIALLY_RECEIVED';
            await tx
              .update(purchaseOrders)
              .set({ status: nextPoStatus })
              .where(eq(purchaseOrders.id, po.id));

            await tx.insert(outboxEvents).values({
              organisationId: orgId,
              storeId: po.storeId,
              eventType: 'PURCHASE_RECEIVED',
              aggregateType: 'PURCHASE_RECEIPT',
              aggregateId: receipt!.id,
              payloadJson: {
                receiptId: receipt!.id,
                purchaseOrderId: po.id,
                purchaseStatus: nextPoStatus,
                totalAmountMinor: receipt!.totalAmountMinor,
              },
            });

            return {
              receiptId: receipt!.id,
              purchaseOrderId: po.id,
              purchaseStatus: nextPoStatus,
              currency: receipt!.currency,
              subtotalMinor: receipt!.subtotalMinor,
              taxMinor: receipt!.taxMinor,
              totalAmountMinor: receipt!.totalAmountMinor,
              batchesCreated,
            };
          },
        ),
      );

      return sendIdempotentReply(reply, outcome);
    },
  );

  app.post(
    '/purchases/:purchaseId/cancel',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const { purchaseId } = z.object({ purchaseId: UuidSchema }).parse(request.params);

      const updated = await db.transaction(async (tx) => {
        const [po] = await tx
          .select()
          .from(purchaseOrders)
          .where(and(eq(purchaseOrders.organisationId, orgId), eq(purchaseOrders.id, purchaseId)))
          .for('update')
          .limit(1);

        if (!po) {
          throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Purchase order not found.');
        }

        await requireStoreAccess(db, request.auth!, po.storeId, ['OWNER', 'MANAGER']);

        if (po.status !== 'DRAFT' && po.status !== 'ORDERED') {
          throw new AppError(
            409,
            ERROR_CODES.INVALID_STATE_TRANSITION,
            `Cannot cancel purchase order in status ${po.status}.`,
          );
        }

        const [row] = await tx
          .update(purchaseOrders)
          .set({ status: 'CANCELLED' })
          .where(eq(purchaseOrders.id, po.id))
          .returning();

        return row!;
      });

      return reply.status(200).send(updated);
    },
  );
}
