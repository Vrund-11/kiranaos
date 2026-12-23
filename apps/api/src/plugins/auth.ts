import { type Env } from '@kiranaos/config';
import { ERROR_CODES, type Role } from '@kiranaos/contracts';
import { and, asc, eq, gt, isNull } from 'drizzle-orm';
import { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { type Database } from '../db/client.js';
import { memberships, organisations, refreshSessions, stores, users } from '../db/schema/index.js';
import { type RoleScopeClaim, verifyAccessToken } from '../lib/crypto.js';
import { AppError } from '../lib/errors.js';
import { type DbTx } from '../lib/idempotency.js';

export interface AuthContext {
  userId: string;
  orgId: string | null;
  sessionId: string;
  isPlatformAdmin: boolean;
  roleScopes: RoleScopeClaim[];
}

declare module 'fastify' {
  interface FastifyRequest {
    auth: AuthContext | null;
  }
}

export function getAllowedOrigins(env: Env): string[] {
  const configured = env.WEB_ORIGIN.split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);

  if (env.NODE_ENV === 'production') {
    return configured;
  }

  const expanded = new Set<string>(configured);
  for (const origin of configured) {
    try {
      const u = new URL(origin);
      if (u.hostname === 'localhost') {
        u.hostname = '127.0.0.1';
        expanded.add(u.toString().replace(/\/+$/, ''));
      } else if (u.hostname === '127.0.0.1') {
        u.hostname = 'localhost';
        expanded.add(u.toString().replace(/\/+$/, ''));
      }
    } catch {
      // Ignore malformed origin string
    }
  }
  return Array.from(expanded);
}

export function assertCsrfOrigin(request: FastifyRequest, env: Env): void {
  const originHeader = request.headers.origin;
  const requestedWith = request.headers['x-requested-with'];

  if (typeof originHeader === 'string' && originHeader.length > 0) {
    const allowedOrigins = getAllowedOrigins(env);
    const reqOrigin = originHeader.replace(/\/+$/, '');
    if (!allowedOrigins.includes(reqOrigin)) {
      throw new AppError(403, ERROR_CODES.FORBIDDEN, 'CSRF origin check failed.');
    }
    return;
  }

  if (requestedWith !== 'KiranaOS') {
    throw new AppError(
      403,
      ERROR_CODES.FORBIDDEN,
      'Missing Origin or X-Requested-With: KiranaOS header.',
    );
  }
}

export async function requireStoreAccess(
  db: Database | DbTx,
  auth: AuthContext,
  storeId: string,
  allowedRoles: readonly Role[],
) {
  const [store] = await db
    .select()
    .from(stores)
    .where(and(eq(stores.id, storeId), isNull(stores.deletedAt)))
    .limit(1);

  if (!store || !auth.orgId || store.organisationId !== auth.orgId) {
    throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Store not found.');
  }

  const permitted = auth.roleScopes.some(
    (scope) =>
      allowedRoles.includes(scope.role) &&
      (scope.storeId === null || scope.storeId === storeId),
  );

  if (!permitted) {
    throw new AppError(
      403,
      ERROR_CODES.FORBIDDEN,
      'You do not have permission for this store or action.',
    );
  }

  return store;
}

export function createAuthHelpers(db: Database, env: Env) {
  async function authenticate(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
    const authHeader = request.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new AppError(401, ERROR_CODES.UNAUTHENTICATED, 'Missing bearer access token.');
    }

    const token = authHeader.slice(7).trim();
    const verified = verifyAccessToken(token, env.JWT_ACCESS_SECRET);
    if (!verified.ok) {
      throw new AppError(
        401,
        verified.reason === 'EXPIRED' ? ERROR_CODES.TOKEN_EXPIRED : ERROR_CODES.UNAUTHENTICATED,
        verified.reason === 'EXPIRED' ? 'Access token expired.' : 'Invalid access token.',
      );
    }

    const { claims } = verified;
    const now = new Date();
    const [sessionRow] = await db
      .select({
        sessionId: refreshSessions.id,
        userId: users.id,
        userStatus: users.status,
        isPlatformAdmin: users.isPlatformAdmin,
      })
      .from(refreshSessions)
      .innerJoin(users, eq(users.id, refreshSessions.userId))
      .where(
        and(
          eq(refreshSessions.id, claims.sid),
          eq(refreshSessions.userId, claims.sub),
          isNull(refreshSessions.revokedAt),
          gt(refreshSessions.expiresAt, now),
        ),
      )
      .limit(1);

    if (!sessionRow || sessionRow.userStatus !== 'ACTIVE') {
      throw new AppError(401, ERROR_CODES.UNAUTHENTICATED, 'Session is invalid or revoked.');
    }

    const activeMemberships = await db
      .select({
        organisationId: memberships.organisationId,
        storeId: memberships.storeId,
        role: memberships.role,
      })
      .from(memberships)
      .where(and(eq(memberships.userId, sessionRow.userId), eq(memberships.status, 'ACTIVE')))
      .orderBy(asc(memberships.createdAt), asc(memberships.id));

    const orgId = activeMemberships[0]?.organisationId ?? claims.orgId ?? null;
    if (orgId) {
      const [orgRow] = await db
        .select({ status: organisations.status })
        .from(organisations)
        .where(eq(organisations.id, orgId))
        .limit(1);
      if (!orgRow || orgRow.status !== 'ACTIVE') {
        throw new AppError(403, ERROR_CODES.FORBIDDEN, 'Organisation is suspended.');
      }
    }

    const roleScopes: RoleScopeClaim[] = activeMemberships
      .filter((m) => orgId === null || m.organisationId === orgId)
      .map((m) => ({
        role: m.role as Role,
        storeId: m.storeId,
      }));

    request.auth = {
      userId: sessionRow.userId,
      orgId,
      sessionId: sessionRow.sessionId,
      isPlatformAdmin: sessionRow.isPlatformAdmin,
      roleScopes,
    };
  }

  async function requirePlatformAdmin(
    request: FastifyRequest,
    _reply: FastifyReply,
  ): Promise<void> {
    if (!request.auth?.isPlatformAdmin) {
      throw new AppError(403, ERROR_CODES.FORBIDDEN, 'Platform admin privileges required.');
    }
  }

  function requireRole(allowedRoles: readonly Role[]) {
    return async (request: FastifyRequest, _reply: FastifyReply): Promise<void> => {
      if (!request.auth) {
        throw new AppError(401, ERROR_CODES.UNAUTHENTICATED, 'Authentication required.');
      }
      const hasRole = request.auth.roleScopes.some((scope) => allowedRoles.includes(scope.role));
      if (!hasRole) {
        throw new AppError(403, ERROR_CODES.FORBIDDEN, 'Insufficient role permissions.');
      }
    };
  }

  return { authenticate, requirePlatformAdmin, requireRole };
}

export function registerAuthPlugin(app: FastifyInstance): void {
  app.decorateRequest('auth', null);
}
