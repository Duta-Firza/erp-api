import { describe, expect, it } from 'vitest';
import { localDate } from './tenant-access-audit';

describe('localDate', () => {
  it('uses the company timezone for the audit day', () => {
    const instant = new Date('2026-12-01T17:30:00Z');
    expect(localDate(instant, 'Asia/Jakarta')).toBe('2026-12-02');
    expect(localDate(instant, 'Asia/Jayapura')).toBe('2026-12-02');
    expect(localDate(new Date('2026-12-01T16:59:00Z'), 'Asia/Jakarta')).toBe('2026-12-01');
  });
});
