import { describe, expect, it } from 'vitest';
import { ProblemException } from '../problem/problem.exception';
import { decodeCursor, encodeCursor, toPage } from './cursor';

describe('cursor pagination', () => {
  it('round-trips a cursor', () => {
    const cursor = encodeCursor(['Ayu Lestari', '0190a6f0-0000-7000-8000-000000000001']);
    expect(decodeCursor(cursor, 2)).toEqual([
      'Ayu Lestari',
      '0190a6f0-0000-7000-8000-000000000001',
    ]);
  });

  it.each(['not-base64-json', encodeCursor(['a']), Buffer.from('{"a":1}').toString('base64url')])(
    'refuses the invalid cursor %s with 422 INVALID_CURSOR',
    (cursor) => {
      expect(() => decodeCursor(cursor, 2)).toThrow(ProblemException);
      try {
        decodeCursor(cursor, 2);
      } catch (error) {
        expect((error as ProblemException).problem).toMatchObject({
          status: 422,
          code: 'INVALID_CURSOR',
        });
      }
    },
  );

  it('cuts a page and points at the last row when there is more', () => {
    const rows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    const page = toPage(rows, 2, (row) => [row.id]);
    expect(page.data).toEqual([{ id: 'a' }, { id: 'b' }]);
    expect(page.nextCursor).not.toBeNull();
    expect(decodeCursor(page.nextCursor ?? '', 1)).toEqual(['b']);
    expect(toPage(rows, 3, (row) => [row.id]).nextCursor).toBeNull();
  });
});
