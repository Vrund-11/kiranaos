import { type Env } from '@kiranaos/config';
import {
  calculateLineAmounts,
  ContractDomainError,
  convertToBaseUnit,
  CreateCreditPaymentSchema,
  CreateSaleSchema,
  CreateStockAdjustmentSchema,
  ERROR_CODES,
  formatScaled4,
  OUTBOX_EVENT_TYPES,
  parseCommandId,
  parseQuantity4,
  ResolveSyncConflictSchema,
  sumInvoiceLines,
  SyncChangesQuerySchema,
  SyncCommandsBatchSchema,
  type TaxMode,
  UuidSchema,
} from '@kiranaos/contracts';
import { and, asc, desc, eq, gt, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { type FastifyInstance } from 'fastify';
import { z, ZodError } from 'zod';
import { type Database } from '../../db/client.js';
import {
  customers,
  deviceRegistrations,
  notifications,
  organisations,
  outboxEvents,
  products,
  stockBalances,
  stores,
  syncCommands,
  unitConversions,
} from '../../db/schema/index.js';
import { buildCursorPage, decodeCursor } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import {
  extractIdempotencyKey,
  hashRequestPayload,
  runWithIdempotencyTx,
  sendIdempotentReply,
} from '../../lib/idempotency.js';
import {
  CreditLimitConflictError,
  executeCreditPaymentInTx,
  executeSaleInTx,
  executeStockAdjustmentInTx,
  extractPgCode,
  getStoreLocalDate,
  lockStockAndBatches,
  selectFefoOrFifoBatches,
  StockConflictError,
  withRetryableLockTx,
} from '../../lib/stock-tx.js';
import { createAuthHelpers, requireStoreAccess } from '../../plugins/auth.js';

interface TableCursor {
  t: string;
  id: string;
}

interface CompoundSyncCursor {
  v: 2;
  p: TableCursor | null;
  u: TableCursor | null;
  b: TableCursor | null;
  c: TableCursor | null;
}

function encodeCompoundSyncCursor(c: Omit<CompoundSyncCursor, 'v'>): string | null {
  if (!c.p && !c.u && !c.b && !c.c) return null;
  return Buffer.from(JSON.stringify({ v: 2, ...c }), 'utf8').toString('base64url');
}

function decodeCompoundSyncCursor(raw: string): Omit<CompoundSyncCursor, 'v'> {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<CompoundSyncCursor>;
    if (parsed && parsed.v === 2) {
      return {
        p: parsed.p ?? null,
        u: parsed.u ?? null,
        b: parsed.b ?? null,
        c: parsed.c ?? null,
      };
    }
  } catch {
    // Fall back to legacy single-table cursor format
  }
  const legacy = decodeCursor(raw);
  return { p: legacy, u: legacy, b: legacy, c: legacy };
}

function parseFactorScaled6(factor: string): bigint {
  const trimmed = factor.trim();
  const [whole = '0', frac = ''] = trimmed.split('.');
  return BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, '0').slice(0, 6));
}

const SyncCreateSalePayloadSchema = CreateSaleSchema.omit({ storeId: true });
const SyncCreateCreditPaymentPayloadSchema = CreateCreditPaymentSchema.omit({ storeId: true }).extend({
  customerId: UuidSchema,
});
const SyncCreateStockAdjustmentPayloadSchema = CreateStockAdjustmentSchema.omit({ storeId: true });

export async function registerSyncRoutes(
  app: FastifyInstance,
  deps: { db: Database; env: Env },
): Promise<void> {
  const { db, env } = deps;
  const { authenticate, requireRole } = createAuthHelpers(db, env);

  app.post(
    '/sync/commands',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'CASHIER', 'INVENTORY_CLERK'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const body = SyncCommandsBatchSchema.parse(request.body);

      if (body.commands.length > env.DEFAULT_SYNC_BATCH_MAX) {
        throw new AppError(
          400,
          ERROR_CODES.VALIDATION_ERROR,
          `Batch size exceeds limit of ${env.DEFAULT_SYNC_BATCH_MAX} commands.`,
        );
      }

      await requireStoreAccess(db, request.auth!, body.storeId, [
        'OWNER',
        'MANAGER',
        'CASHIER',
        'INVENTORY_CLERK',
      ]);

      const [registeredDevice] = await db
        .select()
        .from(deviceRegistrations)
        .where(
          and(
            eq(deviceRegistrations.organisationId, orgId),
            eq(deviceRegistrations.deviceId, body.deviceId),
          ),
        )
        .limit(1);

      if (registeredDevice && registeredDevice.storeId !== body.storeId) {
        throw new AppError(
          403,
          ERROR_CODES.FORBIDDEN,
          'Device is registered to a different store.',
        );
      }

      const roleSet = new Set(
        request.auth!.roleScopes
          .filter((s) => s.storeId === null || s.storeId === body.storeId)
          .map((s) => s.role),
      );
      const isManagerOrOwner = roleSet.has('OWNER') || roleSet.has('MANAGER');

      const indexedCommands = body.commands.map((cmd, idx) => ({ cmd, idx }));
      indexedCommands.sort((a, b) => a.cmd.deviceSeq - b.cmd.deviceSeq);

      const resultsByIdx = new Array<Record<string, unknown>>(body.commands.length);
      let maxSeqProcessed = 0;

      for (const { cmd, idx } of indexedCommands) {
        if (cmd.deviceSeq > maxSeqProcessed) {
          maxSeqProcessed = cmd.deviceSeq;
        }

        const outcome = await withRetryableLockTx(db, async (tx) => {
          try {
            const parsedId = parseCommandId(cmd.commandId, cmd.deviceSeq);
            if (parsedId.deviceId !== body.deviceId) {
              throw new AppError(
                400,
                ERROR_CODES.VALIDATION_ERROR,
                `commandId device prefix "${parsedId.deviceId}" does not match batch deviceId "${body.deviceId}".`,
              );
            }
          } catch (err) {
            const code = err instanceof AppError ? err.code : ERROR_CODES.VALIDATION_ERROR;
            const message = err instanceof Error ? err.message : 'Invalid commandId.';
            return {
              commandId: cmd.commandId,
              status: 'REJECTED' as const,
              error: { code, message },
            };
          }

          const payloadHash = hashRequestPayload({ type: cmd.type, payload: cmd.payload });

          await tx.execute(
            sql`SELECT pg_advisory_xact_lock(hashtext(${`sync:${orgId}`}), hashtext(${cmd.commandId}))`,
          );

          const [existingById] = await tx
            .select()
            .from(syncCommands)
            .where(
              and(
                eq(syncCommands.organisationId, orgId),
                eq(syncCommands.commandId, cmd.commandId),
              ),
            )
            .limit(1);

          if (existingById) {
            if (existingById.payloadHash !== payloadHash) {
              return {
                commandId: cmd.commandId,
                status: 'REJECTED' as const,
                error: {
                  code: ERROR_CODES.COMMAND_ID_PAYLOAD_MISMATCH,
                  message: 'commandId was already submitted with a different payload.',
                },
              };
            }
            if (existingById.status === 'CONFLICT') {
              return {
                commandId: cmd.commandId,
                status: 'DUPLICATE' as const,
                conflict: existingById.conflictJson as Record<string, unknown>,
              };
            }
            if (existingById.status === 'REJECTED') {
              return {
                commandId: cmd.commandId,
                status: 'DUPLICATE' as const,
                error: existingById.resultJson as { code: string; message: string },
              };
            }
            return {
              commandId: cmd.commandId,
              status: 'DUPLICATE' as const,
              result: existingById.resultJson as Record<string, unknown>,
            };
          }

          const [existingBySeq] = await tx
            .select({ commandId: syncCommands.commandId })
            .from(syncCommands)
            .where(
              and(
                eq(syncCommands.organisationId, orgId),
                eq(syncCommands.deviceId, body.deviceId),
                eq(syncCommands.deviceSeq, cmd.deviceSeq),
              ),
            )
            .limit(1);

          if (existingBySeq) {
            return {
              commandId: cmd.commandId,
              status: 'REJECTED' as const,
              error: {
                code: ERROR_CODES.DUPLICATE_KEY,
                message: `deviceSeq ${cmd.deviceSeq} was already used by command ${existingBySeq.commandId}.`,
              },
            };
          }

          try {
            const appliedResult = await tx.transaction(async (subTx) => {
              if (cmd.type === 'CREATE_SALE') {
                if (!roleSet.has('OWNER') && !roleSet.has('MANAGER') && !roleSet.has('CASHIER')) {
                  throw new AppError(403, ERROR_CODES.FORBIDDEN, 'Insufficient role for CREATE_SALE.');
                }
                const parsed = SyncCreateSalePayloadSchema.parse(cmd.payload);
                if (parsed.overrideReason && !isManagerOrOwner) {
                  throw new AppError(
                    403,
                    ERROR_CODES.FORBIDDEN,
                    'Only OWNER or MANAGER can apply overrides.',
                  );
                }
                return executeSaleInTx(subTx, {
                  organisationId: orgId,
                  storeId: body.storeId,
                  actorId: request.auth!.userId,
                  customerId: parsed.customerId ?? null,
                  paymentMethod: parsed.paymentMethod,
                  amountPaidMinor: parsed.amountPaidMinor,
                  items: parsed.items,
                  commandId: cmd.commandId,
                  offlineCreatedAt: new Date(cmd.clientCreatedAt),
                  overrideBy: parsed.overrideReason ? request.auth!.userId : null,
                  overrideReason: parsed.overrideReason ?? null,
                  allowExpiredOverride: Boolean(parsed.overrideReason && isManagerOrOwner),
                  canApplyDiscount: isManagerOrOwner,
                });
              }

              if (cmd.type === 'CREATE_CREDIT_PAYMENT') {
                if (!roleSet.has('OWNER') && !roleSet.has('MANAGER') && !roleSet.has('ACCOUNTANT')) {
                  throw new AppError(
                    403,
                    ERROR_CODES.FORBIDDEN,
                    'Insufficient role for CREATE_CREDIT_PAYMENT.',
                  );
                }
                const parsed = SyncCreateCreditPaymentPayloadSchema.parse(cmd.payload);
                return executeCreditPaymentInTx(subTx, {
                  organisationId: orgId,
                  storeId: body.storeId,
                  customerId: parsed.customerId,
                  actorId: request.auth!.userId,
                  amountMinor: parsed.amountMinor,
                  method: parsed.method,
                  referenceNote: parsed.referenceNote ?? null,
                  commandId: cmd.commandId,
                });
              }

              if (
                !roleSet.has('OWNER') &&
                !roleSet.has('MANAGER') &&
                !roleSet.has('INVENTORY_CLERK')
              ) {
                throw new AppError(
                  403,
                  ERROR_CODES.FORBIDDEN,
                  'Insufficient role for CREATE_STOCK_ADJUSTMENT.',
                );
              }
              const parsed = SyncCreateStockAdjustmentPayloadSchema.parse(cmd.payload);
              if (parsed.reasonCode === 'RECONCILIATION_REPAIR') {
                throw new AppError(
                  403,
                  ERROR_CODES.FORBIDDEN,
                  'RECONCILIATION_REPAIR must use the OWNER-only reconciliation repair endpoint.',
                );
              }
              return executeStockAdjustmentInTx(subTx, {
                organisationId: orgId,
                storeId: body.storeId,
                actorId: request.auth!.userId,
                reasonCode: parsed.reasonCode,
                notes: parsed.notes ?? null,
                items: parsed.items,
                commandId: cmd.commandId,
              });
            });

            await tx.insert(syncCommands).values({
              organisationId: orgId,
              storeId: body.storeId,
              deviceId: body.deviceId,
              deviceSeq: cmd.deviceSeq,
              commandId: cmd.commandId,
              commandType: cmd.type,
              actorUserId: request.auth!.userId,
              payloadHash,
              payloadJson: cmd.payload,
              status: 'APPLIED',
              resultJson: appliedResult as unknown as Record<string, unknown>,
              appliedAt: new Date(),
            });

            return {
              commandId: cmd.commandId,
              status: 'APPLIED' as const,
              result: appliedResult as unknown as Record<string, unknown>,
            };
          } catch (err) {
            const pgCode = extractPgCode(err);
            if (pgCode === '55P03' || pgCode === '40P01') {
              throw err;
            }

            if (err instanceof StockConflictError || err instanceof CreditLimitConflictError) {
              await tx.insert(syncCommands).values({
                organisationId: orgId,
                storeId: body.storeId,
                deviceId: body.deviceId,
                deviceSeq: cmd.deviceSeq,
                commandId: cmd.commandId,
                commandType: cmd.type,
                actorUserId: request.auth!.userId,
                payloadHash,
                payloadJson: cmd.payload,
                status: 'CONFLICT',
                conflictJson: err.conflict as unknown as Record<string, unknown>,
              });

              await tx
                .insert(notifications)
                .values({
                  organisationId: orgId,
                  storeId: body.storeId,
                  targetRole: 'MANAGER',
                  type: 'SYNC_CONFLICT',
                  severity: 'WARN',
                  dedupKey: `sync_conflict:${cmd.commandId}`,
                  title: 'Offline sync conflict requires review',
                  body: err.conflict.message,
                  metaJson: {
                    commandId: cmd.commandId,
                    deviceId: body.deviceId,
                    code: err.conflict.code,
                  },
                })
                .onConflictDoNothing();

              return {
                commandId: cmd.commandId,
                status: 'CONFLICT' as const,
                conflict: err.conflict as unknown as Record<string, unknown>,
              };
            }

            let errorCode: string = ERROR_CODES.VALIDATION_ERROR;
            let errorMessage = 'Command rejected.';

            if (err instanceof AppError) {
              errorCode = err.code;
              errorMessage = err.message;
            } else if (err instanceof ZodError) {
              errorCode = ERROR_CODES.VALIDATION_ERROR;
              errorMessage = err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
            } else if (err instanceof ContractDomainError) {
              errorCode = err.code;
              errorMessage = err.message;
            } else {
              throw err;
            }

            const errorPayload = { code: errorCode, message: errorMessage };
            await tx.insert(syncCommands).values({
              organisationId: orgId,
              storeId: body.storeId,
              deviceId: body.deviceId,
              deviceSeq: cmd.deviceSeq,
              commandId: cmd.commandId,
              commandType: cmd.type,
              actorUserId: request.auth!.userId,
              payloadHash,
              payloadJson: cmd.payload,
              status: 'REJECTED',
              resultJson: errorPayload,
            });

            return {
              commandId: cmd.commandId,
              status: 'REJECTED' as const,
              error: errorPayload,
            };
          }
        });

        resultsByIdx[idx] = outcome;
      }

      if (registeredDevice && maxSeqProcessed > 0) {
        await db
          .update(deviceRegistrations)
          .set({
            lastSeqSeen: sql`GREATEST(${deviceRegistrations.lastSeqSeen}, ${maxSeqProcessed})`,
            lastSyncAt: new Date(),
          })
          .where(eq(deviceRegistrations.id, registeredDevice.id));
      }

      return reply.status(200).send({
        results: resultsByIdx,
      });
    },
  );

  app.get(
    '/sync/changes',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'CASHIER', 'INVENTORY_CLERK'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const query = SyncChangesQuerySchema.parse(request.query);
      await requireStoreAccess(db, request.auth!, query.storeId, [
        'OWNER',
        'MANAGER',
        'CASHIER',
        'INVENTORY_CLERK',
      ]);

      const cur = query.cursor ? decodeCompoundSyncCursor(query.cursor) : null;

      const productConds = [eq(products.organisationId, orgId)];
      if (cur?.p) {
        const curDate = new Date(cur.p.t);
        productConds.push(
          or(
            gt(products.updatedAt, curDate),
            and(eq(products.updatedAt, curDate), gt(products.id, cur.p.id)),
          )!,
        );
      } else {
        productConds.push(isNull(products.deletedAt));
      }

      const unitConds = [eq(unitConversions.organisationId, orgId)];
      if (cur?.u) {
        const curDate = new Date(cur.u.t);
        unitConds.push(
          or(
            gt(unitConversions.updatedAt, curDate),
            and(eq(unitConversions.updatedAt, curDate), gt(unitConversions.id, cur.u.id)),
          )!,
        );
      }

      const balanceConds = [
        eq(stockBalances.organisationId, orgId),
        eq(stockBalances.storeId, query.storeId),
      ];
      if (cur?.b) {
        const curDate = new Date(cur.b.t);
        balanceConds.push(
          or(
            gt(stockBalances.updatedAt, curDate),
            and(eq(stockBalances.updatedAt, curDate), gt(stockBalances.id, cur.b.id)),
          )!,
        );
      }

      const customerConds = [eq(customers.organisationId, orgId)];
      if (cur?.c) {
        const curDate = new Date(cur.c.t);
        customerConds.push(
          or(
            gt(customers.updatedAt, curDate),
            and(eq(customers.updatedAt, curDate), gt(customers.id, cur.c.id)),
          )!,
        );
      } else {
        customerConds.push(isNull(customers.deletedAt));
      }

      const [productRows, unitRows, balanceRows, customerRows] = await Promise.all([
        db
          .select()
          .from(products)
          .where(and(...productConds))
          .orderBy(asc(products.updatedAt), asc(products.id))
          .limit(query.limit + 1),
        db
          .select()
          .from(unitConversions)
          .where(and(...unitConds))
          .orderBy(asc(unitConversions.updatedAt), asc(unitConversions.id))
          .limit(query.limit + 1),
        db
          .select()
          .from(stockBalances)
          .where(and(...balanceConds))
          .orderBy(asc(stockBalances.updatedAt), asc(stockBalances.id))
          .limit(query.limit + 1),
        db
          .select()
          .from(customers)
          .where(and(...customerConds))
          .orderBy(asc(customers.updatedAt), asc(customers.id))
          .limit(query.limit + 1),
      ]);

      const hasMore =
        productRows.length > query.limit ||
        unitRows.length > query.limit ||
        balanceRows.length > query.limit ||
        customerRows.length > query.limit;

      const slicedProducts = productRows.slice(0, query.limit);
      const slicedUnits = unitRows.slice(0, query.limit);
      const slicedBalances = balanceRows.slice(0, query.limit);
      const slicedCustomers = customerRows.slice(0, query.limit);

      const nextTableCursor = (
        rows: ReadonlyArray<{ updatedAt: Date; id: string }>,
        prev: TableCursor | null,
      ): TableCursor | null => {
        if (rows.length === 0) return prev;
        const last = rows[rows.length - 1]!;
        return { t: last.updatedAt.toISOString(), id: last.id };
      };

      const nextCursor = encodeCompoundSyncCursor({
        p: nextTableCursor(slicedProducts, cur?.p ?? null),
        u: nextTableCursor(slicedUnits, cur?.u ?? null),
        b: nextTableCursor(slicedBalances, cur?.b ?? null),
        c: nextTableCursor(slicedCustomers, cur?.c ?? null),
      });

      return reply.status(200).send({
        products: slicedProducts,
        unitConversions: slicedUnits,
        stockBalances: slicedBalances,
        customers: slicedCustomers,
        page: {
          nextCursor,
          hasMore,
        },
        serverTime: new Date().toISOString(),
      });
    },
  );

  app.get(
    '/sync/conflicts',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'CASHIER'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const query = z
        .object({
          storeId: UuidSchema.optional(),
          status: z.enum(['CONFLICT', 'RESOLVED']).default('CONFLICT'),
          cursor: z.string().optional(),
          limit: z.coerce.number().int().min(1).max(200).default(50),
        })
        .parse(request.query);

      const conditions = [
        eq(syncCommands.organisationId, orgId),
        eq(syncCommands.status, query.status),
      ];

      if (query.storeId) {
        await requireStoreAccess(db, request.auth!, query.storeId, ['OWNER', 'MANAGER', 'CASHIER']);
        conditions.push(eq(syncCommands.storeId, query.storeId));
      } else {
        const hasOrgWide = request.auth!.roleScopes.some((s) => s.storeId === null);
        if (!hasOrgWide) {
          const allowed = request.auth!.roleScopes
            .map((s) => s.storeId)
            .filter((id): id is string => id !== null);
          if (allowed.length === 0) {
            return reply.status(200).send({ data: [], page: { nextCursor: null, hasMore: false } });
          }
          conditions.push(inArray(syncCommands.storeId, allowed));
        }
      }

      const isMgrOrOwnerInScope = request.auth!.roleScopes.some(
        (s) =>
          (s.role === 'OWNER' || s.role === 'MANAGER') &&
          (!query.storeId || s.storeId === null || s.storeId === query.storeId),
      );
      if (!isMgrOrOwnerInScope) {
        conditions.push(eq(syncCommands.actorUserId, request.auth!.userId));
      }

      if (query.cursor) {
        const cur = decodeCursor(query.cursor);
        const curDate = new Date(cur.t);
        conditions.push(
          or(
            lt(syncCommands.receivedAt, curDate),
            and(eq(syncCommands.receivedAt, curDate), lt(syncCommands.id, cur.id)),
          )!,
        );
      }

      const rows = await db
        .select()
        .from(syncCommands)
        .where(and(...conditions))
        .orderBy(desc(syncCommands.receivedAt), desc(syncCommands.id))
        .limit(query.limit + 1);

      return reply.status(200).send(
        buildCursorPage(rows, query.limit, (r) => ({ t: r.receivedAt, id: r.id })),
      );
    },
  );

  app.post(
    '/sync/conflicts/:commandId/resolve',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'CASHIER'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const { commandId } = z.object({ commandId: z.string().min(1).max(64) }).parse(request.params);
      const idemKey = extractIdempotencyKey(request, { required: true });
      const body = ResolveSyncConflictSchema.parse(request.body);

      const outcome = await withRetryableLockTx(db, async (tx) => {
        const [cmd] = await tx
          .select()
          .from(syncCommands)
          .where(
            and(
              eq(syncCommands.organisationId, orgId),
              eq(syncCommands.commandId, commandId),
            ),
          )
          .for('update')
          .limit(1);

        if (!cmd) {
          throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Sync command not found.');
        }

        await requireStoreAccess(tx, request.auth!, cmd.storeId, ['OWNER', 'MANAGER', 'CASHIER']);

        return runWithIdempotencyTx(
          tx,
          {
            organisationId: orgId,
            storeId: cmd.storeId,
            actorId: request.auth!.userId,
            routeKey: `POST /api/v1/sync/conflicts/${commandId}/resolve`,
            idemKey,
            payload: body,
            statusCode: 200,
          },
          async () => {
            if (cmd.status !== 'CONFLICT') {
              throw new AppError(
                409,
                ERROR_CODES.INVALID_STATE_TRANSITION,
                `Sync command is in status ${cmd.status}, not CONFLICT.`,
              );
            }

            const isManagerOrOwner = request.auth!.roleScopes.some(
              (s) =>
                (s.role === 'OWNER' || s.role === 'MANAGER') &&
                (s.storeId === null || s.storeId === cmd.storeId),
            );

            if (!isManagerOrOwner) {
              if (cmd.actorUserId !== request.auth!.userId) {
                throw new AppError(
                  403,
                  ERROR_CODES.FORBIDDEN,
                  'Cashiers can only resolve sync conflicts they authored.',
                );
              }
              if (body.action === 'OVERRIDE') {
                throw new AppError(
                  403,
                  ERROR_CODES.FORBIDDEN,
                  'Only OWNER or MANAGER can apply OVERRIDE resolution.',
                );
              }
            }

            let resolutionResult: Record<string, unknown> | null = null;

            if (cmd.commandType === 'CREATE_SALE') {
              if (body.action === 'VOID') {
                resolutionResult = { voided: true, reason: body.reason ?? 'Voided by user' };
              } else {
                const parsed = SyncCreateSalePayloadSchema.parse(cmd.payloadJson);
                let itemsToSell = parsed.items;

                if (body.action === 'ADJUST_QTY') {
                  if (!body.adjustedItems || body.adjustedItems.length === 0) {
                    throw new AppError(
                      400,
                      ERROR_CODES.VALIDATION_ERROR,
                      'adjustedItems is required for ADJUST_QTY.',
                    );
                  }
                  const origQtyByKey = new Map<string, bigint>();
                  const origDiscountByKey = new Map<string, number>();
                  for (const orig of parsed.items) {
                    const key = `${orig.productId}:${orig.inputUnit}`;
                    origQtyByKey.set(
                      key,
                      (origQtyByKey.get(key) ?? 0n) + parseQuantity4(orig.inputQuantity),
                    );
                    origDiscountByKey.set(
                      key,
                      (origDiscountByKey.get(key) ?? 0) + (orig.discountMinor ?? 0),
                    );
                  }

                  const adjQtyByKey = new Map<string, bigint>();
                  const adjDiscountByKey = new Map<string, number>();
                  for (const adj of body.adjustedItems) {
                    const key = `${adj.productId}:${adj.inputUnit}`;
                    if (!origQtyByKey.has(key)) {
                      throw new AppError(
                        400,
                        ERROR_CODES.VALIDATION_ERROR,
                        `adjustedItems contains product/unit (${adj.productId}, ${adj.inputUnit}) not in original command.`,
                      );
                    }
                    adjQtyByKey.set(
                      key,
                      (adjQtyByKey.get(key) ?? 0n) + parseQuantity4(adj.inputQuantity),
                    );
                    adjDiscountByKey.set(
                      key,
                      (adjDiscountByKey.get(key) ?? 0) + (adj.discountMinor ?? 0),
                    );
                  }

                  for (const [key, qty] of adjQtyByKey) {
                    if (qty > (origQtyByKey.get(key) ?? 0n)) {
                      throw new AppError(
                        400,
                        ERROR_CODES.VALIDATION_ERROR,
                        'adjustedItems quantity cannot exceed original command quantity.',
                      );
                    }
                    if ((adjDiscountByKey.get(key) ?? 0) > (origDiscountByKey.get(key) ?? 0)) {
                      throw new AppError(
                        400,
                        ERROR_CODES.VALIDATION_ERROR,
                        'adjustedItems discount cannot exceed original command discount.',
                      );
                    }
                  }
                  itemsToSell = body.adjustedItems;
                } else if (body.action === 'PARTIAL') {
                  const [storeRow] = await tx
                    .select()
                    .from(stores)
                    .where(and(eq(stores.organisationId, orgId), eq(stores.id, cmd.storeId)))
                    .limit(1);
                  if (!storeRow) {
                    throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Store not found.');
                  }

                  const storeLocalDate = await getStoreLocalDate(tx, storeRow.timezone);
                  const itemProductIds = Array.from(new Set(parsed.items.map((i) => i.productId)));
                  const prodRows = await tx
                    .select()
                    .from(products)
                    .where(
                      and(
                        eq(products.organisationId, orgId),
                        inArray(products.id, itemProductIds),
                        isNull(products.deletedAt),
                      ),
                    );
                  const prodMap = new Map(prodRows.map((p) => [p.id, p]));

                  const convRows = await tx
                    .select()
                    .from(unitConversions)
                    .where(
                      and(
                        eq(unitConversions.organisationId, orgId),
                        inArray(unitConversions.productId, itemProductIds),
                      ),
                    );
                  const convMap = new Map(
                    convRows.map((c) => [`${c.productId}:${c.unitCode}`, c.factorToBase]),
                  );

                  const { balanceMap, batchMap } = await lockStockAndBatches(
                    tx,
                    orgId,
                    itemProductIds.map((productId) => ({ storeId: cmd.storeId, productId })),
                  );

                  const remainingBaseByProd = new Map<string, bigint>();
                  for (const pid of itemProductIds) {
                    const bal = balanceMap.get(`${cmd.storeId}:${pid}`);
                    const prod = prodMap.get(pid);
                    const netBal = bal
                      ? parseQuantity4(bal.quantityOnHand, { allowZero: true }) -
                        parseQuantity4(bal.quantityReserved, { allowZero: true })
                      : 0n;
                    const batches = (batchMap.get(`${cmd.storeId}:${pid}`) ?? []).map((b) => ({
                      ...b,
                      quantity: b.quantity,
                    }));
                    const sel = selectFefoOrFifoBatches(batches, 10n ** 15n, {
                      trackExpiry: prod?.trackExpiry ?? false,
                      storeLocalDate,
                      allowExpiredOverride: false,
                    });
                    const sellable =
                      netBal < sel.availableSellableScaled4
                        ? netBal < 0n
                          ? 0n
                          : netBal
                        : sel.availableSellableScaled4;
                    remainingBaseByProd.set(pid, sellable);
                  }

                  const clamped: typeof parsed.items = [];
                  for (const item of parsed.items) {
                    const prod = prodMap.get(item.productId);
                    if (!prod || !prod.active) continue;
                    const factorStr =
                      item.inputUnit === prod.baseUnit
                        ? '1.000000'
                        : convMap.get(`${prod.id}:${item.inputUnit}`);
                    if (!factorStr) continue;

                    const factorScaled6 = parseFactorScaled6(factorStr);
                    const availBase = remainingBaseByProd.get(prod.id) ?? 0n;
                    let maxInputScaled4 = (availBase * 1_000_000n) / factorScaled6;
                    if (!prod.allowFractional) {
                      maxInputScaled4 = (maxInputScaled4 / 10_000n) * 10_000n;
                    }
                    const reqInputScaled4 = parseQuantity4(item.inputQuantity);
                    const takeInputScaled4 =
                      maxInputScaled4 < reqInputScaled4 ? maxInputScaled4 : reqInputScaled4;

                    if (takeInputScaled4 > 0n) {
                      const takeBaseScaled4 = (takeInputScaled4 * factorScaled6) / 1_000_000n;
                      remainingBaseByProd.set(prod.id, availBase - takeBaseScaled4);
                      const scaledDiscount = Math.floor(
                        ((item.discountMinor ?? 0) * Number(takeInputScaled4)) /
                          Number(reqInputScaled4),
                      );
                      clamped.push({
                        ...item,
                        inputQuantity: formatScaled4(takeInputScaled4),
                        discountMinor: scaledDiscount,
                      });
                    }
                  }

                  if (clamped.length === 0) {
                    throw new AppError(
                      409,
                      ERROR_CODES.INSUFFICIENT_STOCK,
                      'Zero sellable stock available for partial fulfillment.',
                    );
                  }
                  itemsToSell = clamped;

                  if (
                    (parsed.paymentMethod === 'CREDIT' || parsed.paymentMethod === 'SPLIT') &&
                    parsed.customerId
                  ) {
                    const [custRow] = await tx
                      .select()
                      .from(customers)
                      .where(
                        and(
                          eq(customers.organisationId, orgId),
                          eq(customers.id, parsed.customerId),
                          isNull(customers.deletedAt),
                        ),
                      )
                      .for('update')
                      .limit(1);
                    if (custRow) {
                      const availCredit = Math.max(
                        0,
                        custRow.creditLimitMinor - custRow.currentBalanceMinor,
                      );
                      const [orgRow] = await tx
                        .select({ taxMode: organisations.taxMode })
                        .from(organisations)
                        .where(eq(organisations.id, orgId))
                        .limit(1);
                      const taxMode = (orgRow?.taxMode as TaxMode) ?? 'EXCLUSIVE';
                      const maxTotalAllowed =
                        availCredit +
                        (parsed.paymentMethod === 'SPLIT' ? parsed.amountPaidMinor : 0);

                      const creditClamped: typeof itemsToSell = [];
                      let runningTotal = 0;
                      for (const it of itemsToSell) {
                        const p = prodMap.get(it.productId)!;
                        const factor =
                          it.inputUnit === p.baseUnit
                            ? '1.000000'
                            : (convMap.get(`${p.id}:${it.inputUnit}`) ?? '1.000000');
                        const factorScaled6 = parseFactorScaled6(factor);
                        const stepScaled4 = p.allowFractional ? 1_000n : 10_000n;
                        let candidateQtyScaled4 = parseQuantity4(it.inputQuantity);
                        while (candidateQtyScaled4 > 0n) {
                          const converted = convertToBaseUnit({
                            inputQuantity: formatScaled4(candidateQtyScaled4),
                            factorToBase: factor,
                            allowFractional: p.allowFractional,
                          });
                          const line = calculateLineAmounts({
                            unitPriceMinor: BigInt(p.sellingPriceMinor),
                            qtyBaseScaled4: converted.baseScaled4,
                            discountMinor: BigInt(it.discountMinor ?? 0),
                            taxRateBps: p.taxRateBps,
                            taxMode,
                          });
                          if (runningTotal + Number(line.lineTotalMinor) <= maxTotalAllowed) {
                            runningTotal += Number(line.lineTotalMinor);
                            creditClamped.push({
                              ...it,
                              inputQuantity: formatScaled4(candidateQtyScaled4),
                            });
                            break;
                          }
                          if (candidateQtyScaled4 <= stepScaled4 || factorScaled6 <= 0n) {
                            candidateQtyScaled4 = 0n;
                          } else {
                            candidateQtyScaled4 -= stepScaled4;
                          }
                        }
                      }
                      if (creditClamped.length === 0) {
                        throw new CreditLimitConflictError({
                          customerId: custRow.id,
                          creditRequestedMinor: maxTotalAllowed + 1,
                          creditLimitMinor: custRow.creditLimitMinor,
                          currentBalanceMinor: custRow.currentBalanceMinor,
                        });
                      }
                      itemsToSell = creditClamped;
                    }
                  }
                }

                // Re-clamp split payment amountPaidMinor if items were reduced
                let effectiveAmountPaidMinor = parsed.amountPaidMinor;
                if (
                  parsed.paymentMethod === 'SPLIT' &&
                  (body.action === 'ADJUST_QTY' || body.action === 'PARTIAL')
                ) {
                  const [orgRow] = await tx
                    .select({ taxMode: organisations.taxMode })
                    .from(organisations)
                    .where(eq(organisations.id, orgId))
                    .limit(1);
                  const taxMode = (orgRow?.taxMode as TaxMode) ?? 'EXCLUSIVE';
                  const prodIds = Array.from(new Set(itemsToSell.map((i) => i.productId)));
                  const prodRows = await tx
                    .select()
                    .from(products)
                    .where(and(eq(products.organisationId, orgId), inArray(products.id, prodIds)));
                  const prodMap = new Map(prodRows.map((p) => [p.id, p]));
                  const convRows = await tx
                    .select()
                    .from(unitConversions)
                    .where(
                      and(
                        eq(unitConversions.organisationId, orgId),
                        inArray(unitConversions.productId, prodIds),
                      ),
                    );
                  const convMap = new Map(
                    convRows.map((c) => [`${c.productId}:${c.unitCode}`, c.factorToBase]),
                  );
                  const lines = itemsToSell.map((it) => {
                    const p = prodMap.get(it.productId)!;
                    const factor =
                      it.inputUnit === p.baseUnit
                        ? '1.000000'
                        : (convMap.get(`${p.id}:${it.inputUnit}`) ?? '1.000000');
                    const converted = convertToBaseUnit({
                      inputQuantity: it.inputQuantity,
                      factorToBase: factor,
                      allowFractional: p.allowFractional,
                    });
                    return calculateLineAmounts({
                      unitPriceMinor: BigInt(p.sellingPriceMinor),
                      qtyBaseScaled4: converted.baseScaled4,
                      discountMinor: BigInt(it.discountMinor ?? 0),
                      taxRateBps: p.taxRateBps,
                      taxMode,
                    });
                  });
                  const totals = sumInvoiceLines(lines, taxMode);
                  effectiveAmountPaidMinor = Math.min(
                    parsed.amountPaidMinor,
                    Number(totals.totalAmountMinor),
                  );
                }

                const saleRes = await executeSaleInTx(tx, {
                  organisationId: orgId,
                  storeId: cmd.storeId,
                  actorId: request.auth!.userId,
                  customerId: parsed.customerId ?? null,
                  paymentMethod: parsed.paymentMethod,
                  amountPaidMinor: effectiveAmountPaidMinor,
                  items: itemsToSell,
                  commandId: cmd.commandId,
                  overrideBy: body.action === 'OVERRIDE' ? request.auth!.userId : null,
                  overrideReason:
                    body.action === 'OVERRIDE'
                      ? (body.reason ?? 'Manager sync override')
                      : null,
                  allowExpiredOverride: body.action === 'OVERRIDE',
                  canApplyDiscount: isManagerOrOwner,
                });
                resolutionResult = saleRes as unknown as Record<string, unknown>;
              }
            } else if (cmd.commandType === 'CREATE_STOCK_ADJUSTMENT') {
              if (body.action === 'VOID') {
                resolutionResult = { voided: true, reason: body.reason ?? 'Voided by manager' };
              } else if (body.action === 'PARTIAL') {
                const parsed = SyncCreateStockAdjustmentPayloadSchema.parse(cmd.payloadJson);
                if (parsed.reasonCode === 'RECONCILIATION_REPAIR') {
                  throw new AppError(
                    403,
                    ERROR_CODES.FORBIDDEN,
                    'RECONCILIATION_REPAIR must use the OWNER-only reconciliation repair endpoint.',
                  );
                }
                const prodIds = Array.from(new Set(parsed.items.map((i) => i.productId)));
                const { balanceMap } = await lockStockAndBatches(
                  tx,
                  orgId,
                  prodIds.map((productId) => ({ storeId: cmd.storeId, productId })),
                );
                const availByProd = new Map<string, bigint>();
                for (const pid of prodIds) {
                  const bal = balanceMap.get(`${cmd.storeId}:${pid}`);
                  const net = bal
                    ? parseQuantity4(bal.quantityOnHand, { allowZero: true }) -
                      parseQuantity4(bal.quantityReserved, { allowZero: true })
                    : 0n;
                  availByProd.set(pid, net < 0n ? 0n : net);
                }

                const clampedItems: Array<{
                  productId: string;
                  batchId?: string | null;
                  quantityDelta: string;
                  countedQuantity?: string;
                }> = [];
                for (const it of parsed.items) {
                  const trimmed = (it.quantityDelta ?? '0').trim();
                  if (!trimmed.startsWith('-')) {
                    if (it.quantityDelta !== undefined) {
                      clampedItems.push({ ...it, quantityDelta: it.quantityDelta });
                    }
                    continue;
                  }
                  const deductReq = parseQuantity4(trimmed.slice(1));
                  const avail = availByProd.get(it.productId) ?? 0n;
                  const take = avail < deductReq ? avail : deductReq;
                  if (take > 0n) {
                    availByProd.set(it.productId, avail - take);
                    clampedItems.push({
                      ...it,
                      quantityDelta: `-${formatScaled4(take)}`,
                    });
                  }
                }
                if (clampedItems.length === 0) {
                  throw new AppError(
                    409,
                    ERROR_CODES.INSUFFICIENT_STOCK,
                    'Zero sellable stock available for partial stock adjustment.',
                  );
                }
                const adjRes = await executeStockAdjustmentInTx(tx, {
                  organisationId: orgId,
                  storeId: cmd.storeId,
                  actorId: request.auth!.userId,
                  reasonCode: parsed.reasonCode,
                  notes: parsed.notes ?? null,
                  items: clampedItems,
                  commandId: cmd.commandId,
                });
                resolutionResult = adjRes as unknown as Record<string, unknown>;
              } else {
                throw new AppError(
                  400,
                  ERROR_CODES.VALIDATION_ERROR,
                  `Action ${body.action} is not supported for CREATE_STOCK_ADJUSTMENT; use PARTIAL or VOID.`,
                );
              }
            } else if (body.action === 'VOID') {
              resolutionResult = { voided: true, reason: body.reason ?? 'Voided by manager' };
            } else {
              throw new AppError(
                409,
                ERROR_CODES.INVALID_STATE_TRANSITION,
                `Conflict resolution action ${body.action} is not supported for ${cmd.commandType}.`,
              );
            }

            const [updated] = await tx
              .update(syncCommands)
              .set({
                status: 'RESOLVED',
                resolvedBy: request.auth!.userId,
                resolutionAction: body.action,
                resolvedAt: new Date(),
                resultJson: resolutionResult,
              })
              .where(eq(syncCommands.id, cmd.id))
              .returning();

            await tx.insert(outboxEvents).values({
              organisationId: orgId,
              storeId: cmd.storeId,
              eventType: OUTBOX_EVENT_TYPES.SYNC_CONFLICT_RESOLVED,
              aggregateType: 'SYNC_COMMAND',
              aggregateId: cmd.id,
              payloadJson: {
                commandId: cmd.commandId,
                action: body.action,
                reason: body.reason ?? null,
              },
            });

            return {
              ...updated!,
              result: resolutionResult,
            };
          },
        );
      });

      return sendIdempotentReply(reply, outcome);
    },
  );
}
