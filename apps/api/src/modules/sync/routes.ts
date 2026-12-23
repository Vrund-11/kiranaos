import { type Env } from '@kiranaos/config';
import {
  ContractDomainError,
  CreateCreditPaymentSchema,
  CreateSaleSchema,
  CreateStockAdjustmentSchema,
  ERROR_CODES,
  formatScaled4,
  parseCommandId,
  parseQuantity4,
  ResolveSyncConflictSchema,
  SyncChangesQuerySchema,
  SyncCommandsBatchSchema,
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
  outboxEvents,
  products,
  stockBalances,
  syncCommands,
  unitConversions,
} from '../../db/schema/index.js';
import { buildCursorPage, decodeCursor, encodeCursor } from '../../lib/cursor.js';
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
  StockConflictError,
  withRetryableLockTx,
} from '../../lib/stock-tx.js';
import { createAuthHelpers, requireStoreAccess } from '../../plugins/auth.js';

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

      const syncCursor = encodeCursor(new Date(), '00000000-0000-0000-0000-000000000000');
      return reply.status(200).send({
        results: resultsByIdx,
        syncCursor,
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

      const cur = query.cursor ? decodeCursor(query.cursor) : null;
      const curDate = cur ? new Date(cur.t) : null;

      const productConds = [eq(products.organisationId, orgId)];
      if (curDate && cur) {
        productConds.push(
          or(
            gt(products.updatedAt, curDate),
            and(eq(products.updatedAt, curDate), gt(products.id, cur.id)),
          )!,
        );
      } else {
        productConds.push(isNull(products.deletedAt));
      }

      const unitConds = [eq(unitConversions.organisationId, orgId)];
      if (curDate && cur) {
        unitConds.push(
          or(
            gt(unitConversions.updatedAt, curDate),
            and(eq(unitConversions.updatedAt, curDate), gt(unitConversions.id, cur.id)),
          )!,
        );
      }

      const balanceConds = [
        eq(stockBalances.organisationId, orgId),
        eq(stockBalances.storeId, query.storeId),
      ];
      if (curDate && cur) {
        balanceConds.push(
          or(
            gt(stockBalances.updatedAt, curDate),
            and(eq(stockBalances.updatedAt, curDate), gt(stockBalances.id, cur.id)),
          )!,
        );
      }

      const customerConds = [eq(customers.organisationId, orgId)];
      if (curDate && cur) {
        customerConds.push(
          or(
            gt(customers.updatedAt, curDate),
            and(eq(customers.updatedAt, curDate), gt(customers.id, cur.id)),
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

      let maxT: Date | null = curDate;
      let maxId = cur?.id ?? '00000000-0000-0000-0000-000000000000';
      const trackMax = (rows: ReadonlyArray<{ updatedAt: Date; id: string }>) => {
        for (const r of rows) {
          if (
            !maxT ||
            r.updatedAt > maxT ||
            (r.updatedAt.getTime() === maxT.getTime() && r.id > maxId)
          ) {
            maxT = r.updatedAt;
            maxId = r.id;
          }
        }
      };

      trackMax(slicedProducts);
      trackMax(slicedUnits);
      trackMax(slicedBalances);
      trackMax(slicedCustomers);

      const nextCursor = maxT ? encodeCursor(maxT, maxId) : null;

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

      const outcome = await withRetryableLockTx(db, (tx) =>
        runWithIdempotencyTx(
          tx,
          {
            organisationId: orgId,
            actorId: request.auth!.userId,
            routeKey: `POST /api/v1/sync/conflicts/${commandId}/resolve`,
            idemKey,
            payload: body,
            statusCode: 200,
          },
          async () => {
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

            await requireStoreAccess(db, request.auth!, cmd.storeId, [
              'OWNER',
              'MANAGER',
              'CASHIER',
            ]);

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

            if (body.action === 'OVERRIDE' && !isManagerOrOwner) {
              throw new AppError(
                403,
                ERROR_CODES.FORBIDDEN,
                'Only OWNER or MANAGER can apply OVERRIDE resolution.',
              );
            }

            let resolutionResult: Record<string, unknown> | null = null;

            if (body.action === 'VOID') {
              resolutionResult = { voided: true, reason: body.reason ?? 'Voided by user' };
            } else if (cmd.commandType === 'CREATE_SALE') {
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
                itemsToSell = body.adjustedItems;
              } else if (body.action === 'PARTIAL') {
                // Clamp each item quantity to currently available stock if positive
                const clamped: typeof parsed.items = [];
                for (const item of parsed.items) {
                  const [bal] = await tx
                    .select()
                    .from(stockBalances)
                    .where(
                      and(
                        eq(stockBalances.organisationId, orgId),
                        eq(stockBalances.storeId, cmd.storeId),
                        eq(stockBalances.productId, item.productId),
                      ),
                    )
                    .limit(1);
                  const avail = bal
                    ? parseQuantity4(bal.quantityOnHand, { allowZero: true }) -
                      parseQuantity4(bal.quantityReserved, { allowZero: true })
                    : 0n;
                  const reqScaled = parseQuantity4(item.inputQuantity);
                  const take = avail < reqScaled ? avail : reqScaled;
                  if (take > 0n) {
                    clamped.push({
                      ...item,
                      inputQuantity: formatScaled4(take),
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
              }

              const saleRes = await executeSaleInTx(tx, {
                organisationId: orgId,
                storeId: cmd.storeId,
                actorId: request.auth!.userId,
                customerId: parsed.customerId ?? null,
                paymentMethod: parsed.paymentMethod,
                amountPaidMinor: parsed.amountPaidMinor,
                items: itemsToSell,
                commandId: cmd.commandId,
                overrideBy: body.action === 'OVERRIDE' ? request.auth!.userId : null,
                overrideReason:
                  body.action === 'OVERRIDE'
                    ? (body.reason ?? 'Manager sync override')
                    : (parsed.overrideReason ?? null),
                allowExpiredOverride: body.action === 'OVERRIDE',
                canApplyDiscount: isManagerOrOwner,
              });
              resolutionResult = saleRes as unknown as Record<string, unknown>;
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
              eventType: 'SYNC_CONFLICT_RESOLVED',
              aggregateType: 'SYNC_COMMAND',
              aggregateId: cmd.id,
              payloadJson: {
                commandId: cmd.commandId,
                action: body.action,
                reason: body.reason ?? null,
              },
            });

            return updated!;
          },
        ),
      );

      return sendIdempotentReply(reply, outcome);
    },
  );
}
