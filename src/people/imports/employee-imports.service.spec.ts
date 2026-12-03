import { describe, expect, it } from 'vitest';
import { isStalled, STALLED_AFTER_MS } from './employee-imports.service';

describe('isStalled (PPL-04)', () => {
  const now = new Date('2026-12-03T08:00:00Z');
  const ago = (ms: number) => new Date(now.getTime() - ms);

  it('is true for a running import without progress for more than 30 minutes', () => {
    expect(isStalled({ status: 'validating', updatedAt: ago(STALLED_AFTER_MS + 1) }, now)).toBe(
      true,
    );
    expect(isStalled({ status: 'importing', updatedAt: ago(STALLED_AFTER_MS + 1) }, now)).toBe(
      true,
    );
  });

  it('is false with recent progress, or for an import that is not running', () => {
    expect(isStalled({ status: 'importing', updatedAt: ago(STALLED_AFTER_MS) }, now)).toBe(false);
    for (const status of ['validated', 'completed', 'failed', 'cancelled'] as const) {
      expect(isStalled({ status, updatedAt: ago(24 * 3600_000) }, now)).toBe(false);
    }
  });
});
