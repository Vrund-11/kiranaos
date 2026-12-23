import { type Env } from '@kiranaos/config';
import {
  CreateCreditPaymentSchema,
  CursorPageQuerySchema,
  ERROR_CODES,
  UuidSchema,
} from '@kiranaos/contracts';
import { and, desc, eq, isNull, lt, or } from 'drizzle-orm';
import { type FastifyInstance } from 'fastify';
import { z } from 'zod';
import { type Database } from '../../db/client.js';
import { creditEntries, customers } from '../../db/schema/index.js';
import { buildCursorPage, decodeCursor } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import {
  extractIdempotencyKey,
  runWithIdempotencyTx,
  sendIdempotentReply,
} from '../../lib/idempotency.js';
import { executeCreditPaymentInTx, withRetryableLockTx } from '../../lib/stock-tx.js';
import { createAuthHelpers, requireStoreAccess } from '../../plugins/auth.js';

export async function registerCreditRoutes(
  app: FastifyInstance,
  deps: { db: Database; env: Env },
): Promise<void> {
  const { db, env } = deps;
  const { authenticate, requireRole } = createAuthHelpers(db, env);

  app.get(
    '/customers/:customerId/ledger',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'ACCOUNTANT', 'CASHIER'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const { customerId } = z.object({ customerId: UuidSchema }).parse(request.params);
      const query = CursorPageQuerySchema.parse(request.query);

      const [customer] = await db
        .select({
          id: customers.id,
          name: customers.name,
          phone: customers.phone,
          creditLimitMinor: customers.creditLimitMinor,
          currentBalanceMinor: customers.currentBalanceMinor,
        })
        .from(customers)
        .where(
          and(
            eq(customers.organisationId, orgId),
            eq(customers.id, customerId),
            isNull(customers.deletedAt),
          ),
        )
        .limit(1);

      if (!customer) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Customer not found.');
      }

      const conditions = [
        eq(creditEntries.organisationId, orgId),
        eq(creditEntries.customerId, customer.id),
      ];

      if (query.cursor) {
        const cur = decodeCursor(query.cursor);
        const curDate = new Date(cur.t);
        conditions.push(
          or(
            lt(creditEntries.createdAt, curDate),
            and(eq(creditEntries.createdAt, curDate), lt(creditEntries.id, cur.id)),
          )!,
        );
      }

      const rows = await db
        .select()
        .from(creditEntries)
        .where(and(...conditions))
        .orderBy(desc(creditEntries.createdAt), desc(creditEntries.id))
        .limit(query.limit + 1);

      const page = buildCursorPage(rows, query.limit, (r) => ({ t: r.createdAt, id: r.id }));
      return reply.status(200).send({
        customer,
        ...page,
      });
    },
  );

  app.post(
    '/customers/:customerId/payments',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'ACCOUNTANT'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const { customerId } = z.object({ customerId: UuidSchema }).parse(request.params);
      const idemKey = extractIdempotencyKey(request, { required: true });
      const body = CreateCreditPaymentSchema.parse(request.body);

      await requireStoreAccess(db, request.auth!, body.storeId, [
        'OWNER',
        'MANAGER',
        'ACCOUNTANT',
      ]);

      const outcome = await withRetryableLockTx(db, (tx) =>
        runWithIdempotencyTx(
          tx,
          {
            organisationId: orgId,
            actorId: request.auth!.userId,
            routeKey: `POST /api/v1/customers/${customerId}/payments`,
            idemKey,
            payload: body,
            statusCode: 201,
          },
          () =>
            executeCreditPaymentInTx(tx, {
              organisationId: orgId,
              storeId: body.storeId,
              customerId,
              actorId: request.auth!.userId,
              amountMinor: body.amountMinor,
              method: body.method,
              referenceNote: body.referenceNote ?? null,
            }),
        ),
      );

      return sendIdempotentReply(reply, outcome);
    },
  );
}
