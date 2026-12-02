import { z } from 'zod';
import { ProblemException } from '../problem/problem.exception';

/** Cursor pagination query parameters (api-conventions.md): default 20, maximum 100. */
export const paginationQueryShape = {
  limit: z.coerce.number().int().min(1).max(100).default(20).meta({
    description: 'Page size, 1 to 100.',
  }),
  cursor: z.string().min(1).max(512).optional().meta({
    description: 'Opaque cursor from the previous page’s `nextCursor`.',
  }),
};

/** `{ data: [...], nextCursor }` for a list of `item`. */
export function paginatedSchema<T extends z.ZodType>(item: T, id: string) {
  return z
    .object({
      data: z.array(item),
      nextCursor: z.string().nullable().meta({ description: 'Null on the last page.' }),
    })
    .meta({ id });
}

/** An opaque cursor: the sort key of the last row, base64url-encoded JSON. */
export function encodeCursor(key: readonly string[]): string {
  return Buffer.from(JSON.stringify(key), 'utf8').toString('base64url');
}

/** Decodes a cursor with `size` string parts, or answers `422 INVALID_CURSOR`. */
export function decodeCursor(cursor: string, size: number): string[] {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (
      Array.isArray(parsed) &&
      parsed.length === size &&
      parsed.every((part) => typeof part === 'string' && part.length <= 200)
    ) {
      return parsed;
    }
  } catch {
    // Falls through to the problem below.
  }
  throw new ProblemException({
    status: 422,
    code: 'INVALID_CURSOR',
    detail: 'The cursor is not valid. Start again from the first page.',
    errors: [{ path: 'cursor', code: 'INVALID_CURSOR', message: 'Invalid cursor' }],
  });
}

/**
 * Cuts a page from rows fetched with `limit + 1`: the extra row only tells whether there is a next
 * page.
 */
export function toPage<T>(
  rows: readonly T[],
  limit: number,
  keyOf: (row: T) => readonly string[],
): { data: T[]; nextCursor: string | null } {
  const data = rows.slice(0, limit);
  const last = data.at(-1);
  return {
    data,
    nextCursor: rows.length > limit && last !== undefined ? encodeCursor(keyOf(last)) : null,
  };
}
