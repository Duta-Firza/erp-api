import { describe, expect, it } from 'vitest';
import { ProblemException } from '../../common/problem/problem.exception';
import {
  attachmentAcceptable,
  excerptOf,
  feedbackRange,
  firstLineOf,
  purgeCutoff,
  statusChange,
} from './feedback-rules';

const now = new Date('2026-12-08T10:00:00.000Z');
const reporter = '0193a5f0-0000-7000-8000-000000000001';
const screenshot = {
  purpose: 'feedback_attachment' as const,
  ownerUserId: reporter,
  createdAt: new Date(now.getTime() - 30 * 60_000),
  deletedAt: null,
};

describe('excerpts', () => {
  it('keeps the first 140 characters on one line for the inbox', () => {
    expect(excerptOf('Baris satu.\nBaris   dua.')).toBe('Baris satu. Baris dua.');
    const long = excerptOf('a'.repeat(200));
    expect(long).toHaveLength(140);
    expect(long.endsWith('…')).toBe(true);
  });

  it('keeps the first line for "Masukan saya"', () => {
    expect(firstLineOf('  Judul masalah\nDetail panjang')).toBe('Judul masalah');
  });
});

describe('the attachment rule', () => {
  it('accepts a fresh, unused screenshot of the reporter', () => {
    expect(attachmentAcceptable(screenshot, reporter, undefined, now)).toBe(true);
  });

  it.each([
    ['a missing file', undefined, undefined],
    ['another purpose', { ...screenshot, purpose: 'avatar' as const }, undefined],
    [
      'another user',
      { ...screenshot, ownerUserId: '0193a5f0-0000-7000-8000-000000000002' },
      undefined,
    ],
    ['a deleted file', { ...screenshot, deletedAt: now }, undefined],
    [
      'a file older than an hour',
      { ...screenshot, createdAt: new Date(now.getTime() - 61 * 60_000) },
      undefined,
    ],
    ['a file already attached', screenshot, '0193a5f0-0000-7000-8000-0000000000ff'],
  ])('refuses %s', (_case, file, usedBy) => {
    expect(attachmentAcceptable(file, reporter, usedBy, now)).toBe(false);
  });
});

describe('the inbox date range', () => {
  it('accepts open and bounded ranges up to a year', () => {
    expect(feedbackRange({})).toEqual({ from: null, to: null });
    expect(
      feedbackRange({ from: '2026-01-01T00:00:00Z', to: '2026-12-31T00:00:00Z' }).from,
    ).toEqual(new Date('2026-01-01T00:00:00Z'));
  });

  it.each([
    ['reversed', '2026-12-02T00:00:00Z', '2026-12-01T00:00:00Z'],
    ['longer than a year', '2025-01-01T00:00:00Z', '2026-12-01T00:00:00Z'],
  ])('refuses a %s range with a field error', (_case, from, to) => {
    try {
      feedbackRange({ from, to });
      throw new Error('expected a problem');
    } catch (error) {
      expect(error).toBeInstanceOf(ProblemException);
      expect((error as ProblemException).problem).toMatchObject({
        status: 422,
        code: 'VALIDATION_FAILED',
        errors: [{ path: 'from' }],
      });
    }
  });
});

describe('the purge selection', () => {
  it('purges what was resolved more than 12 calendar months ago', () => {
    expect(purgeCutoff(now).toISOString()).toBe('2025-12-08T10:00:00.000Z');
  });
});

describe('status changes', () => {
  const actor = '0193a5f0-0000-7000-8000-00000000000a';

  it('sets resolvedAt when an item becomes done and clears it when it leaves done', () => {
    expect(statusChange({ status: 'new', resolvedAt: null }, 'done', actor, now)).toEqual({
      status: 'done',
      statusChangedAt: now,
      statusChangedBy: actor,
      resolvedAt: now,
    });
    expect(statusChange({ status: 'done', resolvedAt: now }, 'new', actor, now)).toMatchObject({
      status: 'new',
      resolvedAt: null,
    });
  });

  it('changes nothing for the same status or none', () => {
    expect(
      statusChange({ status: 'in_review', resolvedAt: null }, 'in_review', actor, now),
    ).toBeNull();
    expect(
      statusChange({ status: 'in_review', resolvedAt: null }, undefined, actor, now),
    ).toBeNull();
  });
});
