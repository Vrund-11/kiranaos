import { ERROR_CODES } from '@kiranaos/contracts';
import { AppError } from './errors.js';

export interface TimeIdCursor {
  t: string;
  id: string;
}

export function encodeCursor(t: Date | string, id: string): string {
  const iso = t instanceof Date ? t.toISOString() : t;
  return Buffer.from(JSON.stringify({ t: iso, id }), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string): TimeIdCursor {
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8');
    const parsed = JSON.parse(raw) as Partial<TimeIdCursor>;
    if (
      typeof parsed.t !== 'string' ||
      typeof parsed.id !== 'string' ||
      Number.isNaN(Date.parse(parsed.t)) ||
      !/^[0-9a-f-]{36}$/i.test(parsed.id)
    ) {
      throw new Error('Malformed cursor');
    }
    return { t: parsed.t, id: parsed.id };
  } catch {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Invalid pagination cursor.');
  }
}

export function buildCursorPage<T>(
  rows: readonly T[],
  limit: number,
  getCursorParts: (row: T) => { t: Date | string; id: string },
): { data: T[]; page: { nextCursor: string | null; hasMore: boolean } } {
  const hasMore = rows.length > limit;
  const data = hasMore ? rows.slice(0, limit) : [...rows];
  const last = data.at(-1);
  const nextCursor = hasMore && last ? encodeCursor(getCursorParts(last).t, getCursorParts(last).id) : null;
  return {
    data,
    page: {
      nextCursor,
      hasMore,
    },
  };
}
