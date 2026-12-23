import { type Env } from '@kiranaos/config';
import {
  calculateLineAmounts,
  CreatePurchaseOrderSchema,
  CreateSupplierPaymentSchema,
  CursorPageQuerySchema,
  DirectReceivePurchaseSchema,
  ERROR_CODES,
  formatScaled4,
  OUTBOX_EVENT_TYPES,
  parseQuantity4,
  PurchaseQuerySchema,
  ReceivePurchaseSchema,
  sumInvoiceLines,
  type TaxMode,
  UpdatePurchaseOrderSchema,
  UuidSchema,
} from '@kiranaos/contracts';
import { and, desc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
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
  supplierPayments,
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

      const page = buildCursorPage(rows, query.limit, (r) => ({ t: r.createdAt, id: r.id }));
      if (page.data.length === 0) {
        return reply.status(200).send(page);
      }

      const poIds = page.data.map((p) => p.id);
      const supplierIds = Array.from(new Set(page.data.map((p) => p.supplierId)));

      const [supplierRows, itemRows, receiptRows] = await Promise.all([
        db
          .select({ id: suppliers.id, name: suppliers.name })
          .from(suppliers)
          .where(and(eq(suppliers.organisationId, orgId), inArray(suppliers.id, supplierIds))),
        db
          .select({
            id: purchaseOrderItems.id,
            purchaseOrderId: purchaseOrderItems.purchaseOrderId,
            productId: purchaseOrderItems.productId,
            productName: products.name,
            inputUnit: purchaseOrderItems.inputUnit,
            inputQuantity: purchaseOrderItems.inputQuantity,
            orderedQtyBase: purchaseOrderItems.orderedQtyBase,
            receivedQtyBase: purchaseOrderItems.receivedQtyBase,
            unitCostMinor: purchaseOrderItems.unitCostMinor,
            taxRateBps: purchaseOrderItems.taxRateBps,
          })
          .from(purchaseOrderItems)
          .innerJoin(
            products,
            and(
              eq(products.organisationId, purchaseOrderItems.organisationId),
              eq(products.id, purchaseOrderItems.productId),
            ),
          )
          .where(
            and(
              eq(purchaseOrderItems.organisationId, orgId),
              inArray(purchaseOrderItems.purchaseOrderId, poIds),
            ),
          ),
        db
          .select({
            id: purchaseReceipts.id,
            purchaseOrderId: purchaseReceipts.purchaseOrderId,
            invoiceNumber: purchaseReceipts.invoiceNumber,
            invoiceFileId: purchaseReceipts.invoiceFileId,
            totalAmountMinor: purchaseReceipts.totalAmountMinor,
            receivedAt: purchaseReceipts.receivedAt,
          })
          .from(purchaseReceipts)
          .where(
            and(
              eq(purchaseReceipts.organisationId, orgId),
              inArray(purchaseReceipts.purchaseOrderId, poIds),
            ),
          )
          .orderBy(desc(purchaseReceipts.receivedAt)),
      ]);

      const supMap = new Map(supplierRows.map((s) => [s.id, s.name]));
      const itemsByPo = new Map<string, Array<Record<string, unknown>>>();
      for (const it of itemRows) {
        const orderedBaseNum = Number(it.orderedQtyBase);
        const inputNum = Number(it.inputQuantity);
        const recvBaseNum = Number(it.receivedQtyBase);
        const receivedQuantity =
          orderedBaseNum > 0
            ? ((recvBaseNum * inputNum) / orderedBaseNum).toFixed(4)
            : it.receivedQtyBase;
        const list = itemsByPo.get(it.purchaseOrderId) ?? [];
        list.push({
          ...it,
          receivedQuantity,
        });
        itemsByPo.set(it.purchaseOrderId, list);
      }

      const receiptsByPo = new Map<string, typeof receiptRows>();
      for (const rec of receiptRows) {
        if (!rec.purchaseOrderId) continue;
        const list = receiptsByPo.get(rec.purchaseOrderId) ?? [];
        list.push(rec);
        receiptsByPo.set(rec.purchaseOrderId, list);
      }

      return reply.status(200).send({
        data: page.data.map((po) => ({
          ...po,
          supplierName: supMap.get(po.supplierId) ?? null,
          totalAmountMinor: po.expectedTotalMinor,
          items: itemsByPo.get(po.id) ?? [],
          receipts: receiptsByPo.get(po.id) ?? [],
        })),
        page: page.page,
      });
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

      const [supRow] = await db
        .select({ name: suppliers.name })
        .from(suppliers)
        .where(and(eq(suppliers.organisationId, orgId), eq(suppliers.id, po.supplierId)))
        .limit(1);

      const items = await db
        .select({
          id: purchaseOrderItems.id,
          purchaseOrderId: purchaseOrderItems.purchaseOrderId,
          productId: purchaseOrderItems.productId,
          productName: products.name,
          inputUnit: purchaseOrderItems.inputUnit,
          inputQuantity: purchaseOrderItems.inputQuantity,
          orderedQtyBase: purchaseOrderItems.orderedQtyBase,
          receivedQtyBase: purchaseOrderItems.receivedQtyBase,
          unitCostMinor: purchaseOrderItems.unitCostMinor,
          taxRateBps: purchaseOrderItems.taxRateBps,
        })
        .from(purchaseOrderItems)
        .innerJoin(
          products,
          and(
            eq(products.organisationId, purchaseOrderItems.organisationId),
            eq(products.id, purchaseOrderItems.productId),
          ),
        )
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
        supplierName: supRow?.name ?? null,
        totalAmountMinor: po.expectedTotalMinor,
        items: items.map((it) => ({
          ...it,
          receivedQuantity:
            Number(it.orderedQtyBase) > 0
              ? ((Number(it.receivedQtyBase) * Number(it.inputQuantity)) / Number(it.orderedQtyBase)).toFixed(4)
              : it.receivedQtyBase,
        })),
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
      const outcome = await db.transaction(async (tx) => {
        await requireStoreAccess(tx, request.auth!, body.storeId, ['OWNER', 'MANAGER']);
        return runWithIdempotencyTx(
          tx,
          {
            organisationId: orgId,
            storeId: body.storeId,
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
        );
      });

      return sendIdempotentReply(reply, outcome);
    },
  );

  app.patch(
    '/purchases/:purchaseId',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const { purchaseId } = z.object({ purchaseId: UuidSchema }).parse(request.params);
      const body = UpdatePurchaseOrderSchema.parse(request.body);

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
        await requireStoreAccess(tx, request.auth!, po.storeId, ['OWNER', 'MANAGER']);
        if (po.status !== 'DRAFT') {
          throw new AppError(
            409,
            ERROR_CODES.INVALID_STATE_TRANSITION,
            `Only DRAFT purchase orders can be edited (current status: ${po.status}).`,
          );
        }

        let nextSupplierId = po.supplierId;
        if (body.supplierId) {
          const [sup] = await tx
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
          if (!sup) {
            throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Supplier not found.');
          }
          nextSupplierId = sup.id;
        }

        let nextExpectedTotalMinor = po.expectedTotalMinor;
        let savedItems;

        if (body.items) {
          const [org] = await tx
            .select({ taxMode: organisations.taxMode })
            .from(organisations)
            .where(eq(organisations.id, orgId))
            .limit(1);
          const taxMode = (org?.taxMode as TaxMode) ?? 'EXCLUSIVE';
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
          const itemPayloads = [];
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
              taxMode,
            });
            lineCalcs.push(amounts);
            itemPayloads.push({
              organisationId: orgId,
              purchaseOrderId: po.id,
              productId: item.productId,
              inputUnit: item.inputUnit,
              inputQuantity: formatScaled4(parseQuantity4(item.inputQuantity)),
              orderedQtyBase: converted.baseFormatted,
              unitCostMinor: item.unitCostMinor,
              taxRateBps: item.taxRateBps,
            });
          }
          const totals = sumInvoiceLines(lineCalcs, taxMode);
          nextExpectedTotalMinor = Number(totals.totalAmountMinor);

          await tx
            .delete(purchaseOrderItems)
            .where(
              and(
                eq(purchaseOrderItems.organisationId, orgId),
                eq(purchaseOrderItems.purchaseOrderId, po.id),
              ),
            );
          savedItems = await tx.insert(purchaseOrderItems).values(itemPayloads).returning();
        } else {
          savedItems = await tx
            .select()
            .from(purchaseOrderItems)
            .where(
              and(
                eq(purchaseOrderItems.organisationId, orgId),
                eq(purchaseOrderItems.purchaseOrderId, po.id),
              ),
            );
        }

        const [row] = await tx
          .update(purchaseOrders)
          .set({
            supplierId: nextSupplierId,
            expectedTotalMinor: nextExpectedTotalMinor,
            ...(body.notes !== undefined ? { notes: body.notes } : {}),
          })
          .where(eq(purchaseOrders.id, po.id))
          .returning();

        return {
          ...row!,
          totalAmountMinor: row!.expectedTotalMinor,
          items: savedItems,
        };
      });

      return reply.status(200).send(updated);
    },
  );

  app.post(
    '/purchases/:purchaseId/submit',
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
        await requireStoreAccess(tx, request.auth!, po.storeId, ['OWNER', 'MANAGER']);
        if (po.status !== 'DRAFT') {
          throw new AppError(
            409,
            ERROR_CODES.INVALID_STATE_TRANSITION,
            `Only DRAFT purchase orders can be submitted (current status: ${po.status}).`,
          );
        }
        const [row] = await tx
          .update(purchaseOrders)
          .set({ status: 'ORDERED', orderedAt: new Date() })
          .where(eq(purchaseOrders.id, po.id))
          .returning();
        return row!;
      });

      return reply.status(200).send(updated);
    },
  );

  app.post(
    '/purchases/direct-receive',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'INVENTORY_CLERK'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const idemKey = extractIdempotencyKey(request, { required: true });
      const body = DirectReceivePurchaseSchema.parse(request.body);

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
            routeKey: 'POST /api/v1/purchases/direct-receive',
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

            if (body.invoiceFileId) {
              const [file] = await tx
                .select({ id: uploadedFiles.id, storeId: uploadedFiles.storeId })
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
              if (file.storeId !== body.storeId) {
                throw new AppError(
                  400,
                  ERROR_CODES.VALIDATION_ERROR,
                  'Invoice file storeId does not match receipt store.',
                );
              }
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

            const { balanceMap } = await lockStockAndBatches(
              tx,
              orgId,
              productIds.map((productId) => ({ storeId: body.storeId, productId })),
            );

            const taxMode = (org?.taxMode as TaxMode) ?? 'EXCLUSIVE';
            const convertedLines = [];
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
              const amounts = calculateLineAmounts({
                unitPriceMinor: BigInt(item.unitCostMinor),
                qtyBaseScaled4: converted.baseScaled4,
                taxRateBps: prod.taxRateBps,
                taxMode,
              });
              convertedLines.push({ item, prod, converted, amounts });
            }

            const totals = sumInvoiceLines(
              convertedLines.map((l) => l.amounts),
              taxMode,
            );

            const [receipt] = await tx
              .insert(purchaseReceipts)
              .values({
                organisationId: orgId,
                storeId: body.storeId,
                supplierId: supplier.id,
                purchaseOrderId: null,
                invoiceNumber: body.invoiceNumber ?? null,
                invoiceFileId: body.invoiceFileId ?? null,
                status: 'RECEIVED',
                currency: org?.currency ?? 'INR',
                subtotalMinor: Number(totals.subtotalMinor),
                taxMinor: Number(totals.taxMinor),
                totalAmountMinor: Number(totals.totalAmountMinor),
                receivedBy: request.auth!.userId,
              })
              .returning();

            const batchesCreated = [];
            const balanceDeltaByProduct = new Map<string, bigint>();

            for (const line of convertedLines) {
              const [existingBatch] = await tx
                .select({ id: productBatches.id })
                .from(productBatches)
                .where(
                  and(
                    eq(productBatches.storeId, body.storeId),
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
                  storeId: body.storeId,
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
                  taxRateBps: line.prod.taxRateBps,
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
                storeId: body.storeId,
                productId: line.prod.id,
                batchId: batch!.id,
                eventType: 'PURCHASE_RECEIPT',
                quantityDelta: line.converted.baseFormatted,
                unitCostMinor: line.item.unitCostMinor,
                referenceType: 'PURCHASE_RECEIPT',
                referenceId: receipt!.id,
                actorId: request.auth!.userId,
                reason: body.notes ?? 'Direct Stock Receive',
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
              const bal = balanceMap.get(`${body.storeId}:${productId}`)!;
              const nextOnHand = parseQuantity4(bal.quantityOnHand, { allowZero: true }) + added;
              await tx
                .update(stockBalances)
                .set({
                  quantityOnHand: formatScaled4(nextOnHand),
                  version: bal.version + 1,
                })
                .where(eq(stockBalances.id, bal.id));
            }

            await tx.insert(outboxEvents).values({
              organisationId: orgId,
              storeId: body.storeId,
              eventType: OUTBOX_EVENT_TYPES.PURCHASE_RECEIVED,
              aggregateType: 'PURCHASE_RECEIPT',
              aggregateId: receipt!.id,
              payloadJson: {
                receiptId: receipt!.id,
                purchaseOrderId: null,
                purchaseStatus: 'RECEIVED',
                totalAmountMinor: receipt!.totalAmountMinor,
              },
            });

            return {
              receiptId: receipt!.id,
              purchaseOrderId: null,
              purchaseStatus: 'RECEIVED',
              currency: receipt!.currency,
              subtotalMinor: receipt!.subtotalMinor,
              taxMinor: receipt!.taxMinor,
              totalAmountMinor: receipt!.totalAmountMinor,
              batchesCreated,
            };
          },
        );
      });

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
                .select({ id: uploadedFiles.id, storeId: uploadedFiles.storeId })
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
              if (file.storeId !== po.storeId) {
                throw new AppError(
                  400,
                  ERROR_CODES.VALIDATION_ERROR,
                  'Invoice file storeId does not match purchase order store.',
                );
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
              eventType: OUTBOX_EVENT_TYPES.PURCHASE_RECEIVED,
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
        );
      });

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

        await requireStoreAccess(tx, request.auth!, po.storeId, ['OWNER', 'MANAGER']);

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

  app.get(
    '/suppliers/:supplierId/payments',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'ACCOUNTANT'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const { supplierId } = z.object({ supplierId: UuidSchema }).parse(request.params);
      const query = CursorPageQuerySchema.extend({ storeId: UuidSchema.optional() }).parse(
        request.query,
      );

      const [supplier] = await db
        .select()
        .from(suppliers)
        .where(
          and(
            eq(suppliers.organisationId, orgId),
            eq(suppliers.id, supplierId),
            isNull(suppliers.deletedAt),
          ),
        )
        .limit(1);
      if (!supplier) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Supplier not found.');
      }

      const conditions = [
        eq(supplierPayments.organisationId, orgId),
        eq(supplierPayments.supplierId, supplierId),
      ];
      if (query.storeId) {
        await requireStoreAccess(db, request.auth!, query.storeId, [
          'OWNER',
          'MANAGER',
          'ACCOUNTANT',
        ]);
        conditions.push(eq(supplierPayments.storeId, query.storeId));
      } else {
        const hasOrgWide = request.auth!.roleScopes.some((s) => s.storeId === null);
        if (!hasOrgWide) {
          const allowed = request.auth!.roleScopes
            .map((s) => s.storeId)
            .filter((id): id is string => id !== null);
          if (allowed.length === 0) {
            return reply.status(200).send({
              supplier,
              summary: { totalBilledMinor: 0, totalPaidMinor: 0, balanceMinor: 0 },
              data: [],
              page: { nextCursor: null, hasMore: false },
            });
          }
          conditions.push(inArray(supplierPayments.storeId, allowed));
        }
      }

      if (query.cursor) {
        const cur = decodeCursor(query.cursor);
        const curDate = new Date(cur.t);
        conditions.push(
          or(
            lt(supplierPayments.paidAt, curDate),
            and(eq(supplierPayments.paidAt, curDate), lt(supplierPayments.id, cur.id)),
          )!,
        );
      }

      const [rows, billedRes, paidRes] = await Promise.all([
        db
          .select()
          .from(supplierPayments)
          .where(and(...conditions))
          .orderBy(desc(supplierPayments.paidAt), desc(supplierPayments.id))
          .limit(query.limit + 1),
        db.execute(sql`
          SELECT COALESCE(SUM(total_amount_minor), 0)::bigint AS total_billed
          FROM purchase_receipts
          WHERE organisation_id = ${orgId}::uuid
            AND supplier_id = ${supplierId}::uuid
            ${query.storeId ? sql`AND store_id = ${query.storeId}::uuid` : sql``}
        `),
        db.execute(sql`
          SELECT COALESCE(SUM(amount_minor), 0)::bigint AS total_paid
          FROM supplier_payments
          WHERE organisation_id = ${orgId}::uuid
            AND supplier_id = ${supplierId}::uuid
            ${query.storeId ? sql`AND store_id = ${query.storeId}::uuid` : sql``}
        `),
      ]);

      const totalBilledMinor = Number((billedRes.rows[0] as { total_billed: unknown }).total_billed);
      const totalPaidMinor = Number((paidRes.rows[0] as { total_paid: unknown }).total_paid);

      const page = buildCursorPage(rows, query.limit, (r) => ({ t: r.paidAt, id: r.id }));
      return reply.status(200).send({
        supplier,
        summary: {
          totalBilledMinor,
          totalPaidMinor,
          balanceMinor: totalBilledMinor - totalPaidMinor,
        },
        ...page,
      });
    },
  );

  app.post(
    '/suppliers/:supplierId/payments',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'ACCOUNTANT'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const { supplierId } = z.object({ supplierId: UuidSchema }).parse(request.params);
      const idemKey = extractIdempotencyKey(request, { required: true });
      const body = CreateSupplierPaymentSchema.parse(request.body);

      const outcome = await db.transaction(async (tx) => {
        await requireStoreAccess(tx, request.auth!, body.storeId, [
          'OWNER',
          'MANAGER',
          'ACCOUNTANT',
        ]);
        return runWithIdempotencyTx(
          tx,
          {
            organisationId: orgId,
            storeId: body.storeId,
            actorId: request.auth!.userId,
            routeKey: `POST /api/v1/suppliers/${supplierId}/payments`,
            idemKey,
            payload: body,
            statusCode: 201,
          },
          async () => {
            const [supplier] = await tx
              .select({ id: suppliers.id })
              .from(suppliers)
              .where(
                and(
                  eq(suppliers.organisationId, orgId),
                  eq(suppliers.id, supplierId),
                  isNull(suppliers.deletedAt),
                ),
              )
              .limit(1);
            if (!supplier) {
              throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Supplier not found.');
            }

            if (body.purchaseOrderId) {
              const [po] = await tx
                .select({ id: purchaseOrders.id })
                .from(purchaseOrders)
                .where(
                  and(
                    eq(purchaseOrders.organisationId, orgId),
                    eq(purchaseOrders.id, body.purchaseOrderId),
                    eq(purchaseOrders.supplierId, supplierId),
                  ),
                )
                .limit(1);
              if (!po) {
                throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Purchase order not found.');
              }
            }

            if (body.purchaseReceiptId) {
              const [rec] = await tx
                .select({ id: purchaseReceipts.id })
                .from(purchaseReceipts)
                .where(
                  and(
                    eq(purchaseReceipts.organisationId, orgId),
                    eq(purchaseReceipts.id, body.purchaseReceiptId),
                    eq(purchaseReceipts.supplierId, supplierId),
                  ),
                )
                .limit(1);
              if (!rec) {
                throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Purchase receipt not found.');
              }
            }

            const [payment] = await tx
              .insert(supplierPayments)
              .values({
                organisationId: orgId,
                storeId: body.storeId,
                supplierId: supplier.id,
                purchaseOrderId: body.purchaseOrderId ?? null,
                purchaseReceiptId: body.purchaseReceiptId ?? null,
                amountMinor: body.amountMinor,
                method: body.method,
                referenceNote: body.referenceNote ?? null,
                paidBy: request.auth!.userId,
              })
              .returning();

            await tx.insert(outboxEvents).values({
              organisationId: orgId,
              storeId: body.storeId,
              eventType: OUTBOX_EVENT_TYPES.SUPPLIER_PAYMENT_RECORDED,
              aggregateType: 'SUPPLIER_PAYMENT',
              aggregateId: payment!.id,
              payloadJson: {
                paymentId: payment!.id,
                supplierId: supplier.id,
                storeId: body.storeId,
                amountMinor: body.amountMinor,
                method: body.method,
              },
            });

            return payment!;
          },
        );
      });

      return sendIdempotentReply(reply, outcome);
    },
  );
}
