import crypto from 'node:crypto';
import { type Env } from '@kiranaos/config';
import {
  AdminCreateOrganisationSchema,
  AdminUpdateOrganisationSchema,
  CursorPageQuerySchema,
  ERROR_CODES,
  OUTBOX_EVENT_TYPES,
  UuidSchema,
} from '@kiranaos/contracts';
import { and, desc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { type FastifyInstance } from 'fastify';
import { z } from 'zod';
import { type Database } from '../../db/client.js';
import {
  deadLetterJobs,
  memberships,
  organisations,
  outboxEvents,
  refreshSessions,
  stores,
  users,
} from '../../db/schema/index.js';
import { generateOpaqueToken, hashInviteToken, hashPassword } from '../../lib/crypto.js';
import { buildCursorPage, decodeCursor } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import { createAuthHelpers } from '../../plugins/auth.js';

function toSlug(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

export async function registerAdminRoutes(
  app: FastifyInstance,
  deps: { db: Database; env: Env },
): Promise<void> {
  const { db, env } = deps;
  const { authenticate, requirePlatformAdmin } = createAuthHelpers(db, env);

  app.get(
    '/organisations',
    { preHandler: [authenticate, requirePlatformAdmin] },
    async (request, reply) => {
      const query = CursorPageQuerySchema.parse(request.query);
      const conditions = [];
      if (query.cursor) {
        const cur = decodeCursor(query.cursor);
        const curDate = new Date(cur.t);
        conditions.push(
          or(
            lt(organisations.createdAt, curDate),
            and(eq(organisations.createdAt, curDate), lt(organisations.id, cur.id)),
          )!,
        );
      }

      const rows = await db
        .select()
        .from(organisations)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(organisations.createdAt), desc(organisations.id))
        .limit(query.limit + 1);

      const page = buildCursorPage(rows, query.limit, (r) => ({ t: r.createdAt, id: r.id }));
      if (page.data.length === 0) {
        return reply.status(200).send(page);
      }

      const orgIds = page.data.map((o) => o.id);
      const [storeCounts, memberCounts] = await Promise.all([
        db
          .select({
            organisationId: stores.organisationId,
            count: sql<number>`count(*)::int`,
          })
          .from(stores)
          .where(and(inArray(stores.organisationId, orgIds), isNull(stores.deletedAt)))
          .groupBy(stores.organisationId),
        db
          .select({
            organisationId: memberships.organisationId,
            count: sql<number>`count(*)::int`,
          })
          .from(memberships)
          .where(
            and(inArray(memberships.organisationId, orgIds), eq(memberships.status, 'ACTIVE')),
          )
          .groupBy(memberships.organisationId),
      ]);

      const storeCountMap = new Map(storeCounts.map((s) => [s.organisationId, s.count]));
      const memberCountMap = new Map(memberCounts.map((m) => [m.organisationId, m.count]));

      return reply.status(200).send({
        data: page.data.map((o) => ({
          ...o,
          storeCount: storeCountMap.get(o.id) ?? 0,
          activeMemberCount: memberCountMap.get(o.id) ?? 0,
        })),
        page: page.page,
      });
    },
  );

  app.post(
    '/organisations',
    { preHandler: [authenticate, requirePlatformAdmin] },
    async (request, reply) => {
      const body = AdminCreateOrganisationSchema.parse(request.body);
      const slug = body.slug ?? toSlug(body.name);
      if (slug.length < 2) {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Invalid organisation slug.');
      }

      const passwordHash = body.ownerPassword
        ? await hashPassword(body.ownerPassword)
        : null;
      const rawInviteToken =
        body.ownerEmail && !body.ownerPassword ? generateOpaqueToken() : null;
      const inviteTokenHash = rawInviteToken
        ? hashInviteToken(env.JWT_REFRESH_PEPPER, rawInviteToken)
        : null;
      const inviteExpiresAt = rawInviteToken ? new Date(Date.now() + 72 * 3600_000) : null;

      const created = await db.transaction(async (tx) => {
        const [existingSlug] = await tx
          .select({ id: organisations.id })
          .from(organisations)
          .where(eq(organisations.slug, slug))
          .limit(1);
        if (existingSlug) {
          throw new AppError(409, ERROR_CODES.DUPLICATE_KEY, 'Organisation slug already exists.');
        }

        const [org] = await tx
          .insert(organisations)
          .values({
            name: body.name,
            slug,
            currency: body.currency,
            taxMode: body.taxMode,
            timezone: body.timezone,
          })
          .returning();

        const [store] = await tx
          .insert(stores)
          .values({
            organisationId: org!.id,
            code: body.storeCode,
            name: body.storeName,
            timezone: body.timezone,
          })
          .returning();

        let ownerResult: {
          userId: string;
          email: string;
          fullName: string;
          status: string;
          inviteToken?: string;
        } | null = null;

        if (body.ownerEmail) {
          let [userRow] = await tx
            .select()
            .from(users)
            .where(eq(users.email, body.ownerEmail))
            .for('update')
            .limit(1);

          const isActiveBootstrap = Boolean(passwordHash);
          if (!userRow) {
            const [insertedUser] = await tx
              .insert(users)
              .values({
                email: body.ownerEmail,
                passwordHash:
                  passwordHash ?? `!INVITED!${crypto.randomBytes(24).toString('hex')}`,
                fullName: body.ownerFullName ?? `${body.name} Owner`,
                status: isActiveBootstrap ? 'ACTIVE' : 'INVITED',
              })
              .returning();
            userRow = insertedUser!;
          }

          const membershipStatus = isActiveBootstrap || userRow.status === 'ACTIVE'
            ? 'ACTIVE'
            : 'INVITED';

          const [membership] = await tx
            .insert(memberships)
            .values({
              organisationId: org!.id,
              userId: userRow.id,
              storeId: null,
              role: 'OWNER',
              status: membershipStatus,
              invitedBy: request.auth!.userId,
              ...(membershipStatus === 'INVITED' && inviteTokenHash
                ? { inviteTokenHash, inviteExpiresAt }
                : {}),
            })
            .returning();

          if (membershipStatus === 'INVITED' && inviteExpiresAt) {
            await tx.insert(outboxEvents).values({
              organisationId: org!.id,
              storeId: null,
              eventType: OUTBOX_EVENT_TYPES.STAFF_INVITED,
              aggregateType: 'MEMBERSHIP',
              aggregateId: membership!.id,
              payloadJson: {
                membershipId: membership!.id,
                userId: userRow.id,
                email: userRow.email,
                fullName: userRow.fullName,
                role: 'OWNER',
                storeId: null,
                inviteExpiresAt: inviteExpiresAt.toISOString(),
              },
            });
          }

          ownerResult = {
            userId: userRow.id,
            email: userRow.email,
            fullName: userRow.fullName,
            status: membershipStatus,
            ...(membershipStatus === 'INVITED' && rawInviteToken
              ? { inviteToken: rawInviteToken }
              : {}),
          };
        }

        return {
          ...org!,
          store: store!,
          owner: ownerResult,
        };
      });

      return reply.status(201).send(created);
    },
  );

  const updateOrgHandler = async (
    orgId: string,
    rawBody: unknown,
  ) => {
    const body = AdminUpdateOrganisationSchema.parse(rawBody);
    const updated = await db.transaction(async (tx) => {
      const [row] = await tx
        .update(organisations)
        .set({
          ...(body.status !== undefined ? { status: body.status } : {}),
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.taxMode !== undefined ? { taxMode: body.taxMode } : {}),
          ...(body.timezone !== undefined ? { timezone: body.timezone } : {}),
        })
        .where(eq(organisations.id, orgId))
        .returning();

      if (!row) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Organisation not found.');
      }

      if (body.status === 'SUSPENDED') {
        const orgUsers = await tx
          .select({ userId: memberships.userId })
          .from(memberships)
          .where(eq(memberships.organisationId, orgId));
        const userIds = Array.from(new Set(orgUsers.map((u) => u.userId)));
        if (userIds.length > 0) {
          await tx
            .update(refreshSessions)
            .set({ revokedAt: new Date() })
            .where(
              and(inArray(refreshSessions.userId, userIds), isNull(refreshSessions.revokedAt)),
            );
        }
      }

      return row;
    });
    return updated;
  };

  app.patch(
    '/organisations/:orgId',
    { preHandler: [authenticate, requirePlatformAdmin] },
    async (request, reply) => {
      const { orgId } = z.object({ orgId: UuidSchema }).parse(request.params);
      const updated = await updateOrgHandler(orgId, request.body);
      return reply.status(200).send(updated);
    },
  );

  app.patch(
    '/organisations/:orgId/status',
    { preHandler: [authenticate, requirePlatformAdmin] },
    async (request, reply) => {
      const { orgId } = z.object({ orgId: UuidSchema }).parse(request.params);
      const updated = await updateOrgHandler(orgId, request.body);
      return reply.status(200).send(updated);
    },
  );

  app.get(
    '/dlq',
    { preHandler: [authenticate, requirePlatformAdmin] },
    async (request, reply) => {
      const query = CursorPageQuerySchema.parse(request.query);
      const conditions = [];
      if (query.cursor) {
        const cur = decodeCursor(query.cursor);
        const curDate = new Date(cur.t);
        conditions.push(
          or(
            lt(deadLetterJobs.createdAt, curDate),
            and(eq(deadLetterJobs.createdAt, curDate), lt(deadLetterJobs.id, cur.id)),
          )!,
        );
      }

      const rows = await db
        .select()
        .from(deadLetterJobs)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(deadLetterJobs.createdAt), desc(deadLetterJobs.id))
        .limit(query.limit + 1);

      return reply.status(200).send(
        buildCursorPage(rows, query.limit, (r) => ({ t: r.createdAt, id: r.id })),
      );
    },
  );

  async function replayDlqRow(row: typeof deadLetterJobs.$inferSelect) {
    return db.transaction(async (tx) => {
      let replayedOutboxId: string | null = null;
      if (row.organisationId && row.eventType) {
        const [evt] = await tx
          .insert(outboxEvents)
          .values({
            organisationId: row.organisationId,
            storeId: row.storeId ?? null,
            eventType: row.eventType,
            aggregateType: 'DLQ_REPLAY',
            aggregateId: row.id,
            payloadJson:
              row.payloadJson && typeof row.payloadJson === 'object'
                ? (row.payloadJson as Record<string, unknown>)
                : {},
            status: 'PENDING',
            attempts: 0,
            nextAttemptAt: new Date(),
          })
          .returning();
        replayedOutboxId = evt!.id;
      }

      await tx.delete(deadLetterJobs).where(eq(deadLetterJobs.id, row.id));
      return {
        ok: true,
        replayedDlqId: row.id,
        replayedOutboxId,
      };
    });
  }

  app.post(
    '/dlq/:dlqId/replay',
    { preHandler: [authenticate, requirePlatformAdmin] },
    async (request, reply) => {
      const { dlqId } = z.object({ dlqId: UuidSchema }).parse(request.params);
      const [row] = await db
        .select()
        .from(deadLetterJobs)
        .where(eq(deadLetterJobs.id, dlqId))
        .limit(1);

      if (!row) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'DLQ entry not found.');
      }

      const result = await replayDlqRow(row);
      return reply.status(200).send(result);
    },
  );

  app.post(
    '/dlq/:queue/:jobId/retry',
    { preHandler: [authenticate, requirePlatformAdmin] },
    async (request, reply) => {
      const { queue, jobId } = z
        .object({ queue: z.string().min(1).max(64), jobId: z.string().min(1).max(128) })
        .parse(request.params);

      const [row] = await db
        .select()
        .from(deadLetterJobs)
        .where(and(eq(deadLetterJobs.queueName, queue), eq(deadLetterJobs.jobId, jobId)))
        .limit(1);

      if (!row) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'DLQ entry not found.');
      }

      const result = await replayDlqRow(row);
      return reply.status(200).send(result);
    },
  );
}
