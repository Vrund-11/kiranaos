import crypto from 'node:crypto';
import { hash, verify } from '@node-rs/argon2';
import { ROLE_ENUM, type Role } from '@kiranaos/contracts';

const ARGON2ID_OPTIONS = {
  algorithm: 2 as const, // Argon2id
  memoryCost: 65_536,
  timeCost: 3,
  parallelism: 1,
};

export async function hashPassword(plain: string): Promise<string> {
  return hash(plain, ARGON2ID_OPTIONS);
}

export async function verifyPassword(hashStr: string, plain: string): Promise<boolean> {
  try {
    return await verify(hashStr, plain, ARGON2ID_OPTIONS);
  } catch {
    return false;
  }
}

export function generateOpaqueToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function hashRefreshToken(pepper: string, token: string): string {
  return crypto.createHmac('sha256', pepper).update(token).digest('hex');
}

export function hashInviteToken(pepper: string, token: string): string {
  return crypto.createHmac('sha256', `${pepper}:invite`).update(token).digest('hex');
}

export function hashIpAddress(pepper: string, ip: string | undefined): string | null {
  if (!ip) return null;
  return crypto.createHmac('sha256', pepper).update(ip).digest('hex');
}

export interface RoleScopeClaim {
  role: Role;
  storeId: string | null;
}

export interface AccessTokenClaims {
  sub: string;
  orgId: string | null;
  sid: string;
  roleScopes: RoleScopeClaim[];
  isPlatformAdmin: boolean;
  iat: number;
  exp: number;
}

function base64UrlEncodeJson(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

export function signAccessToken(
  payload: Omit<AccessTokenClaims, 'iat' | 'exp'>,
  secret: string,
  ttlSec: number,
): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const fullPayload: AccessTokenClaims = {
    ...payload,
    iat: nowSec,
    exp: nowSec + ttlSec,
  };
  const headerB64 = base64UrlEncodeJson({ alg: 'HS256', typ: 'JWT' });
  const payloadB64 = base64UrlEncodeJson(fullPayload);
  const signingInput = `${headerB64}.${payloadB64}`;
  const sigB64 = crypto.createHmac('sha256', secret).update(signingInput).digest('base64url');
  return `${signingInput}.${sigB64}`;
}

export type VerifyAccessTokenResult =
  | { ok: true; claims: AccessTokenClaims }
  | { ok: false; reason: 'INVALID' | 'EXPIRED' };

export function verifyAccessToken(token: string, secret: string): VerifyAccessTokenResult {
  const parts = token.split('.');
  if (parts.length !== 3) return { ok: false, reason: 'INVALID' };
  const [headerB64, payloadB64, sigB64] = parts;
  if (!headerB64 || !payloadB64 || !sigB64) return { ok: false, reason: 'INVALID' };

  const signingInput = `${headerB64}.${payloadB64}`;
  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(signingInput)
    .digest('base64url');

  const sigBuf = Buffer.from(sigB64, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return { ok: false, reason: 'INVALID' };
  }

  try {
    const header = JSON.parse(
      Buffer.from(headerB64, 'base64url').toString('utf8'),
    ) as { alg?: unknown; typ?: unknown };
    if (header.alg !== 'HS256' || header.typ !== 'JWT') {
      return { ok: false, reason: 'INVALID' };
    }

    const claims = JSON.parse(
      Buffer.from(payloadB64, 'base64url').toString('utf8'),
    ) as AccessTokenClaims;
    if (
      typeof claims.sub !== 'string' ||
      claims.sub.length === 0 ||
      typeof claims.sid !== 'string' ||
      claims.sid.length === 0 ||
      (claims.orgId !== null && typeof claims.orgId !== 'string') ||
      typeof claims.isPlatformAdmin !== 'boolean' ||
      typeof claims.iat !== 'number' ||
      !Number.isFinite(claims.iat) ||
      typeof claims.exp !== 'number' ||
      !Number.isFinite(claims.exp) ||
      !Array.isArray(claims.roleScopes) ||
      claims.roleScopes.some(
        (s) =>
          !s ||
          typeof s !== 'object' ||
          !ROLE_ENUM.includes(s.role) ||
          (s.storeId !== null && typeof s.storeId !== 'string'),
      )
    ) {
      return { ok: false, reason: 'INVALID' };
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (claims.exp <= nowSec) {
      return { ok: false, reason: 'EXPIRED' };
    }
    return { ok: true, claims };
  } catch {
    return { ok: false, reason: 'INVALID' };
  }
}
