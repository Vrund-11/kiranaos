import { type Env } from '@kiranaos/config';
import { ERROR_CODES, ROLE_ENUM } from '@kiranaos/contracts';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { type FastifyInstance } from 'fastify';
import { z } from 'zod';
import { type Database } from '../../db/client.js';
import { stores } from '../../db/schema/index.js';
import { AppError } from '../../lib/errors.js';
import { createAuthHelpers, requireStoreAccess } from '../../plugins/auth.js';

const StoreParamSchema = z.object({
  storeId: z.string().uuid(),
});

export async function registerStoreRoutes(
  app: FastifyInstance,
  deps: { db: Database; env: Env },
): Promise<void> {
  const { db, env } = deps;
  const { authenticate } = createAuthHelpers(db, env);

  app.get('/', { preHandler: [authenticate] }, async (request, reply) => {
    const auth = request.auth!;
    if (!auth.orgId) {
      return reply.status(200).send({ data: [] });
    }

    const hasOrgWideRole = auth.roleScopes.some((s) => s.storeId === null);
    if (hasOrgWideRole) {
      const rows = await db
        .select()
        .from(stores)
        .where(and(eq(stores.organisationId, auth.orgId), isNull(stores.deletedAt)));
      return reply.status(200).send({ data: rows });
    }

    const allowedStoreIds = auth.roleScopes
      .map((s) => s.storeId)
      .filter((id): id is string => id !== null);
    if (allowedStoreIds.length === 0) {
      return reply.status(200).send({ data: [] });
    }

    const rows = await db
      .select()
      .from(stores)
      .where(
        and(
          eq(stores.organisationId, auth.orgId),
          inArray(stores.id, allowedStoreIds),
          isNull(stores.deletedAt),
        ),
      );
    return reply.status(200).send({ data: rows });
  });

  app.get('/:storeId', { preHandler: [authenticate] }, async (request, reply) => {
    const parsed = StoreParamSchema.safeParse(request.params);
    if (!parsed.success) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Invalid storeId parameter.');
    }
    const store = await requireStoreAccess(db, request.auth!, parsed.data.storeId, ROLE_ENUM);
    return reply.status(200).send(store);
  });
}
