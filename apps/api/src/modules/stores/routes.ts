import crypto from 'node:crypto';
import { type Env } from '@kiranaos/config';
import {
  CreateStaffInviteSchema,
  CreateStoreSchema,
  CursorPageQuerySchema,
  ERROR_CODES,
  OUTBOX_EVENT_TYPES,
  ROLE_ENUM,
  UpdateOrganisationSchema,
  UpdateStaffMembershipSchema,
  UpdateStoreSchema,
  UuidSchema,
} from '@kiranaos/contracts';
import { and, desc, eq, inArray, isNull, lt, ne, or } from 'drizzle-orm';
import { type FastifyInstance } from 'fastify';
import { z } from 'zod';
import { type Database } from '../../db/client.js';
import {
  memberships,
  organisations,
  outboxEvents,
  refreshSessions,
  stores,
  users,
} from '../../db/schema/index.js';
import { generateOpaqueToken, hashInviteToken } from '../../lib/crypto.js';
import { buildCursorPage, decodeCursor } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import {
  extractIdempotencyKey,
  runWithIdempotencyTx,
  sendIdempotentReply,
} from '../../lib/idempotency.js';
import { createAuthHelpers, requireStoreAccess } from '../../plugins/auth.js';

const StoreParamSchema = z.object({
  storeId: z.string().uuid(),
});

export async function registerStoreRoutes(
  app: FastifyInstance,
  deps: { db: Database; env: Env },
): Promise<void> {
  const { db, env } = deps;
  const { authenticate, requireRole } = createAuthHelpers(db, env);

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

  app.post(
    '/',
    { preHandler: [authenticate, requireRole(['OWNER'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const idemKey = extractIdempotencyKey(request, { required: false });
      const body = CreateStoreSchema.parse(request.body);

      const outcome = await db.transaction((tx) =>
        runWithIdempotencyTx(
          tx,
          {
            organisationId: orgId,
            storeId: null,
            actorId: request.auth!.userId,
            routeKey: 'POST /api/v1/stores',
            idemKey,
            payload: body,
            statusCode: 201,
          },
          async () => {
            const [created] = await tx
              .insert(stores)
              .values({
                organisationId: orgId,
                code: body.code,
                name: body.name,
                address: body.address ?? null,
                timezone: body.timezone ?? 'Asia/Kolkata',
                allowNegativeStock: body.allowNegativeStock,
              })
              .returning();
            return created!;
          },
        ),
      );

      return sendIdempotentReply(reply, outcome);
    },
  );

  app.get('/:storeId', { preHandler: [authenticate] }, async (request, reply) => {
    const parsed = StoreParamSchema.safeParse(request.params);
    if (!parsed.success) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Invalid storeId parameter.');
    }
    const store = await requireStoreAccess(db, request.auth!, parsed.data.storeId, ROLE_ENUM);
    return reply.status(200).send(store);
  });

  app.patch(
    '/:storeId',
    { preHandler: [authenticate, requireRole(['OWNER'])] },
    async (request, reply) => {
      const parsed = StoreParamSchema.safeParse(request.params);
      if (!parsed.success) {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Invalid storeId parameter.');
      }
      const body = UpdateStoreSchema.parse(request.body);
      const updated = await db.transaction(async (tx) => {
        await requireStoreAccess(tx, request.auth!, parsed.data.storeId, ['OWNER']);
        const [row] = await tx
          .update(stores)
          .set({
            ...(body.name !== undefined ? { name: body.name } : {}),
            ...(body.address !== undefined ? { address: body.address } : {}),
            ...(body.timezone !== undefined ? { timezone: body.timezone } : {}),
            ...(body.allowNegativeStock !== undefined
              ? { allowNegativeStock: body.allowNegativeStock }
              : {}),
            ...(body.active !== undefined ? { active: body.active } : {}),
          })
          .where(
            and(
              eq(stores.organisationId, request.auth!.orgId!),
              eq(stores.id, parsed.data.storeId),
              isNull(stores.deletedAt),
            ),
          )
          .returning();
        if (!row) {
          throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Store not found.');
        }
        return row;
      });
      return reply.status(200).send(updated);
    },
  );
}

export async function registerStaffRoutes(
  app: FastifyInstance,
  deps: { db: Database; env: Env },
): Promise<void> {
  const { db, env } = deps;
  const { authenticate, requireRole } = createAuthHelpers(db, env);

  app.get(
    '/',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const query = CursorPageQuerySchema.parse(request.query);
      const conditions = [eq(memberships.organisationId, orgId)];

      const hasOrgWide = request.auth!.roleScopes.some(
        (s) => s.storeId === null && (s.role === 'OWNER' || s.role === 'MANAGER'),
      );
      if (!hasOrgWide) {
        const allowedStores = request.auth!.roleScopes
          .filter((s) => s.role === 'MANAGER' && s.storeId !== null)
          .map((s) => s.storeId!);
        if (allowedStores.length === 0) {
          return reply.status(200).send({ data: [], page: { nextCursor: null, hasMore: false } });
        }
        conditions.push(inArray(memberships.storeId, allowedStores));
      }

      if (query.cursor) {
        const cur = decodeCursor(query.cursor);
        const curDate = new Date(cur.t);
        conditions.push(
          or(
            lt(memberships.createdAt, curDate),
            and(eq(memberships.createdAt, curDate), lt(memberships.id, cur.id)),
          )!,
        );
      }

      const rows = await db
        .select({
          id: memberships.id,
          userId: memberships.userId,
          email: users.email,
          fullName: users.fullName,
          role: memberships.role,
          storeId: memberships.storeId,
          status: memberships.status,
          inviteExpiresAt: memberships.inviteExpiresAt,
          createdAt: memberships.createdAt,
        })
        .from(memberships)
        .innerJoin(users, eq(users.id, memberships.userId))
        .where(and(...conditions))
        .orderBy(desc(memberships.createdAt), desc(memberships.id))
        .limit(query.limit + 1);

      return reply.status(200).send(
        buildCursorPage(rows, query.limit, (r) => ({ t: r.createdAt, id: r.id })),
      );
    },
  );

  app.post(
    '/invites',
    { preHandler: [authenticate, requireRole(['OWNER'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const idemKey = extractIdempotencyKey(request, { required: false });
      const body = CreateStaffInviteSchema.parse(request.body);

      if (body.storeId !== null) {
        await requireStoreAccess(db, request.auth!, body.storeId, ['OWNER']);
      }

      const rawInviteToken = generateOpaqueToken();
      const inviteTokenHash = hashInviteToken(env.JWT_REFRESH_PEPPER, rawInviteToken);
      const inviteExpiresAt = new Date(Date.now() + 72 * 3600_000);

      const outcome = await db.transaction((tx) =>
        runWithIdempotencyTx(
          tx,
          {
            organisationId: orgId,
            storeId: body.storeId,
            actorId: request.auth!.userId,
            routeKey: 'POST /api/v1/staff/invites',
            idemKey,
            payload: body,
            statusCode: 201,
          },
          async () => {
            let [userRow] = await tx
              .select()
              .from(users)
              .where(eq(users.email, body.email))
              .for('update')
              .limit(1);

            if (!userRow) {
              const placeholderHash = `!INVITED!${crypto.randomBytes(24).toString('hex')}`;
              const [insertedUser] = await tx
                .insert(users)
                .values({
                  email: body.email,
                  passwordHash: placeholderHash,
                  fullName: body.fullName,
                  status: 'INVITED',
                })
                .returning();
              userRow = insertedUser!;
            }

            const storeCond =
              body.storeId === null
                ? isNull(memberships.storeId)
                : eq(memberships.storeId, body.storeId);

            const [existingMembership] = await tx
              .select()
              .from(memberships)
              .where(
                and(
                  eq(memberships.organisationId, orgId),
                  eq(memberships.userId, userRow.id),
                  storeCond,
                ),
              )
              .for('update')
              .limit(1);

            if (existingMembership && existingMembership.status === 'ACTIVE') {
              throw new AppError(
                409,
                ERROR_CODES.DUPLICATE_KEY,
                'User already has an active membership for this scope.',
              );
            }

            let savedMembership;
            if (existingMembership) {
              const [updated] = await tx
                .update(memberships)
                .set({
                  role: body.role,
                  status: 'INVITED',
                  invitedBy: request.auth!.userId,
                  inviteTokenHash,
                  inviteExpiresAt,
                })
                .where(eq(memberships.id, existingMembership.id))
                .returning();
              savedMembership = updated!;
            } else {
              const [inserted] = await tx
                .insert(memberships)
                .values({
                  organisationId: orgId,
                  userId: userRow.id,
                  storeId: body.storeId,
                  role: body.role,
                  status: 'INVITED',
                  invitedBy: request.auth!.userId,
                  inviteTokenHash,
                  inviteExpiresAt,
                })
                .returning();
              savedMembership = inserted!;
            }

            await tx.insert(outboxEvents).values({
              organisationId: orgId,
              storeId: body.storeId,
              eventType: OUTBOX_EVENT_TYPES.STAFF_INVITED,
              aggregateType: 'MEMBERSHIP',
              aggregateId: savedMembership.id,
              payloadJson: {
                membershipId: savedMembership.id,
                userId: userRow.id,
                email: userRow.email,
                fullName: userRow.fullName,
                role: savedMembership.role,
                storeId: savedMembership.storeId,
                inviteExpiresAt: inviteExpiresAt.toISOString(),
              },
            });

            return {
              id: savedMembership.id,
              userId: userRow.id,
              email: userRow.email,
              fullName: userRow.fullName,
              role: savedMembership.role,
              storeId: savedMembership.storeId,
              status: savedMembership.status,
              inviteToken: rawInviteToken,
              inviteExpiresAt: inviteExpiresAt.toISOString(),
            };
          },
        ),
      );

      return sendIdempotentReply(reply, outcome);
    },
  );

  app.patch(
    '/:membershipId',
    { preHandler: [authenticate, requireRole(['OWNER'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const { membershipId } = z.object({ membershipId: UuidSchema }).parse(request.params);
      const body = UpdateStaffMembershipSchema.parse(request.body);

      const updated = await db.transaction(async (tx) => {
        const [existing] = await tx
          .select()
          .from(memberships)
          .where(and(eq(memberships.organisationId, orgId), eq(memberships.id, membershipId)))
          .for('update')
          .limit(1);

        if (!existing) {
          throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Staff membership not found.');
        }

        const nextRole = body.role ?? (existing.role as (typeof ROLE_ENUM)[number]);
        const isOrgWideRole = nextRole === 'OWNER' || nextRole === 'ACCOUNTANT';

        let nextStoreId = existing.storeId;
        if (body.storeId !== undefined) {
          nextStoreId = body.storeId;
        } else if (body.storeIds !== undefined) {
          nextStoreId = body.storeIds[0] ?? null;
        } else if (body.role !== undefined && isOrgWideRole) {
          nextStoreId = null;
        }

        if (isOrgWideRole && nextStoreId !== null) {
          throw new AppError(
            400,
            ERROR_CODES.VALIDATION_ERROR,
            `${nextRole} membership must have storeId = null.`,
          );
        }
        if (!isOrgWideRole && nextStoreId === null) {
          throw new AppError(
            400,
            ERROR_CODES.VALIDATION_ERROR,
            `${nextRole} membership requires a storeId.`,
          );
        }
        if (nextStoreId !== null) {
          await requireStoreAccess(tx, request.auth!, nextStoreId, ['OWNER']);
        }

        const nextStatus = body.status ?? existing.status;
        if (
          existing.role === 'OWNER' &&
          existing.status === 'ACTIVE' &&
          (nextStatus === 'REVOKED' || nextRole !== 'OWNER')
        ) {
          const otherActiveOwners = await tx
            .select({ id: memberships.id })
            .from(memberships)
            .where(
              and(
                eq(memberships.organisationId, orgId),
                eq(memberships.role, 'OWNER'),
                eq(memberships.status, 'ACTIVE'),
                ne(memberships.id, existing.id),
              ),
            )
            .limit(1);
          if (otherActiveOwners.length === 0) {
            throw new AppError(
              409,
              ERROR_CODES.INVALID_STATE_TRANSITION,
              'Cannot revoke or demote the last active OWNER of the organisation.',
            );
          }
        }

        const [saved] = await tx
          .update(memberships)
          .set({
            role: nextRole,
            storeId: nextStoreId,
            status: nextStatus,
            ...(nextStatus === 'REVOKED'
              ? { inviteTokenHash: null, inviteExpiresAt: null }
              : {}),
          })
          .where(eq(memberships.id, existing.id))
          .returning();

        if (nextStatus === 'REVOKED') {
          await tx
            .update(refreshSessions)
            .set({ revokedAt: new Date() })
            .where(
              and(eq(refreshSessions.userId, existing.userId), isNull(refreshSessions.revokedAt)),
            );
        }

        const [userRow] = await tx
          .select({ email: users.email, fullName: users.fullName })
          .from(users)
          .where(eq(users.id, existing.userId))
          .limit(1);

        return {
          id: saved!.id,
          userId: saved!.userId,
          email: userRow?.email ?? '',
          fullName: userRow?.fullName ?? '',
          role: saved!.role,
          storeId: saved!.storeId,
          status: saved!.status,
        };
      });

      return reply.status(200).send(updated);
    },
  );
}

export async function registerOrganisationRoutes(
  app: FastifyInstance,
  deps: { db: Database; env: Env },
): Promise<void> {
  const { db, env } = deps;
  const { authenticate, requireRole } = createAuthHelpers(db, env);

  app.get(
    '/',
    { preHandler: [authenticate, requireRole(ROLE_ENUM)] },
    async (request, reply) => {
      const orgId = request.auth!.orgId;
      if (!orgId) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Organisation not found.');
      }
      const [org] = await db
        .select()
        .from(organisations)
        .where(eq(organisations.id, orgId))
        .limit(1);
      if (!org) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Organisation not found.');
      }
      return reply.status(200).send(org);
    },
  );

  app.patch(
    '/',
    { preHandler: [authenticate, requireRole(['OWNER'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const body = UpdateOrganisationSchema.parse(request.body);
      const [updated] = await db
        .update(organisations)
        .set({
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.taxMode !== undefined ? { taxMode: body.taxMode } : {}),
          ...(body.timezone !== undefined ? { timezone: body.timezone } : {}),
          ...(body.businessHoursJson !== undefined
            ? { businessHoursJson: body.businessHoursJson }
            : {}),
        })
        .where(eq(organisations.id, orgId))
        .returning();

      if (!updated) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Organisation not found.');
      }
      return reply.status(200).send(updated);
    },
  );
}
