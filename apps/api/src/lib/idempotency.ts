import crypto from 'node:crypto';
import { ERROR_CODES } from '@kiranaos/contracts';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { type FastifyReply, type FastifyRequest } from 'fastify';
import { type Database } from '../db/client.js';
import { idempotencyKeys } from '../db/schema/index.js';
import { AppError } from './errors.js';

export type DbTx = Parameters<Parameters<Database['transaction']>[0]>[0];

export function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJsonStringify(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonStringify(obj[k])}`).join(',')}}`;
}

export function hashRequestPayload(payload: unknown): string {
  return crypto.createHash('sha256').update(canonicalJsonStringify(payload)).digest('hex');
}

export function extractIdempotencyKey(
  request: FastifyRequest,
  options: { required?: boolean } = {},
): string | null {
  const raw = request.headers['idempotency-key'];
  if (raw === undefined) {
    if (options.required) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Idempotency-Key header is required.');
    }
    return null;
  }
  if (typeof raw !== 'string') {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Invalid Idempotency-Key header.');
  }
  const trimmed = raw.trim();
  if (trimmed.length < 8 || trimmed.length > 128) {
    throw new AppError(
      400,
      ERROR_CODES.VALIDATION_ERROR,
      'Idempotency-Key must be between 8 and 128 characters.',
    );
  }
  return trimmed;
}

export async function runWithIdempotencyTx<T>(
  tx: DbTx,
  params: {
    organisationId: string;
    storeId?: string | null;
    actorId: string;
    routeKey: string;
    idemKey: string | null;
    payload: unknown;
    statusCode: number;
    ttlDays?: number;
  },
  fn: () => Promise<T>,
): Promise<{ replay: boolean; statusCode: number; body: T }> {
  const {
    organisationId,
    storeId = null,
    actorId,
    routeKey,
    idemKey,
    payload,
    statusCode,
    ttlDays = 7,
  } = params;

  if (!idemKey) {
    const body = await fn();
    return { replay: false, statusCode, body };
  }

  const requestHash = hashRequestPayload(payload);
  const now = new Date();
  const storeScopeCond = storeId
    ? eq(idempotencyKeys.storeId, storeId)
    : isNull(idempotencyKeys.storeId);

  const findExisting = async () => {
    const [existing] = await tx
      .select()
      .from(idempotencyKeys)
      .where(
        and(
          eq(idempotencyKeys.organisationId, organisationId),
          eq(idempotencyKeys.actorId, actorId),
          storeScopeCond,
          eq(idempotencyKeys.routeKey, routeKey),
          eq(idempotencyKeys.idemKey, idemKey),
        ),
      )
      .limit(1);
    return existing;
  };

  const existingBefore = await findExisting();
  if (existingBefore && existingBefore.expiresAt > now) {
    if (existingBefore.requestHash !== requestHash) {
      throw new AppError(
        422,
        ERROR_CODES.IDEMPOTENCY_KEY_REUSED,
        'Idempotency-Key was already used with a different request payload.',
      );
    }
    return {
      replay: true,
      statusCode: existingBefore.statusCode,
      body: existingBefore.responseJson as T,
    };
  }

  const lockNs = `${organisationId}:${actorId}:${storeId ?? 'org'}:${routeKey}`;
  const lockRes = await tx.execute(
    sql`SELECT pg_try_advisory_xact_lock(hashtext(${lockNs}), hashtext(${idemKey})) AS acquired`,
  );
  const acquired = Boolean((lockRes.rows[0] as { acquired?: boolean } | undefined)?.acquired);
  if (!acquired) {
    throw new AppError(
      409,
      ERROR_CODES.IDEMPOTENCY_IN_PROGRESS,
      'A request with this Idempotency-Key is currently in progress.',
    );
  }

  const existingAfterLock = await findExisting();
  if (existingAfterLock && existingAfterLock.expiresAt > now) {
    if (existingAfterLock.requestHash !== requestHash) {
      throw new AppError(
        422,
        ERROR_CODES.IDEMPOTENCY_KEY_REUSED,
        'Idempotency-Key was already used with a different request payload.',
      );
    }
    return {
      replay: true,
      statusCode: existingAfterLock.statusCode,
      body: existingAfterLock.responseJson as T,
    };
  }

  const body = await fn();
  const expiresAt = new Date(Date.now() + ttlDays * 86_400_000);

  if (existingAfterLock) {
    await tx
      .update(idempotencyKeys)
      .set({
        storeId,
        actorId,
        requestHash,
        statusCode,
        responseJson: body as Record<string, unknown>,
        expiresAt,
      })
      .where(eq(idempotencyKeys.id, existingAfterLock.id));
  } else {
    await tx.insert(idempotencyKeys).values({
      organisationId,
      storeId,
      actorId,
      routeKey,
      idemKey,
      requestHash,
      statusCode,
      responseJson: body as Record<string, unknown>,
      expiresAt,
    });
  }

  return { replay: false, statusCode, body };
}

export function sendIdempotentReply<T>(
  reply: FastifyReply,
  outcome: { replay: boolean; statusCode: number; body: T },
) {
  if (outcome.replay) {
    reply.header('X-Idempotent-Replay', 'true');
  }
  return reply.status(outcome.statusCode).send(outcome.body);
}
