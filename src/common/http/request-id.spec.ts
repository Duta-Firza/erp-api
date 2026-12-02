import { describe, expect, it } from 'vitest';
import { uuidv7 } from '../ids/uuidv7';
import { resolveRequestId } from './request-id';

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('resolveRequestId', () => {
  it.each([
    'abc',
    'trace-123_ABC.def',
    '01J9ZQ4XKQ3V8M4D2T7N6P5R0S',
    '0192f1b4-7c3e-7a1d-9b2f-3c4d5e6f7a8b',
    'a'.repeat(64),
  ])('accepts the safe incoming ID %s', (header) => {
    expect(resolveRequestId(header)).toBe(header);
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['too long', 'a'.repeat(65)],
    ['with spaces', 'abc def'],
    ['with a newline (log injection)', 'abc\ninjected'],
    ['with markup', '<script>'],
    ['non-ASCII', 'idé'],
    ['duplicated header', ['abc', 'def']],
  ])('replaces an ID that is %s with a new UUIDv7', (_label, header) => {
    expect(resolveRequestId(header)).toMatch(UUID_V7);
  });
});

describe('uuidv7', () => {
  it('produces RFC 9562 version 7 UUIDs', () => {
    expect(uuidv7()).toMatch(UUID_V7);
  });

  it('encodes the timestamp in the first 48 bits', () => {
    const now = Date.UTC(2026, 11, 1, 1, 30);
    const id = uuidv7(now);
    expect(Number.parseInt(id.replaceAll('-', '').slice(0, 12), 16)).toBe(now);
  });

  it('sorts by creation time and does not repeat', () => {
    const earlier = uuidv7(1_000);
    const later = uuidv7(2_000);
    expect(earlier < later).toBe(true);
    expect(new Set(Array.from({ length: 1_000 }, () => uuidv7())).size).toBe(1_000);
  });
});
