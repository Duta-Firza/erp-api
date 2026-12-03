import { describe, expect, it } from 'vitest';
import { ProblemException } from '../../common/problem/problem.exception';
import { updateAttendancePolicySchema } from './policy.schemas';
import {
  normalizeArrangements,
  POLICY_DEFAULTS,
  requireAvailableLocationMode,
} from './policy-rules';

describe('the attendance policy defaults (ATT-03)', () => {
  it('match the approved defaults', () => {
    expect(POLICY_DEFAULTS).toEqual({
      requireLocation: true,
      locationMode: 'flag',
      flaggedArrangements: ['office'],
      noteRequiredWhenFlagged: false,
      accuracyThresholdM: 100,
      clockInEarlyMinutes: 120,
      maxShiftHours: 16,
      allowOffline: true,
      offlineMaxAgeHours: 72,
      locationRetentionDays: 365,
      clockOutReminderMinutes: 60,
      correctionWindowDays: 7,
      correctionMonthlyLimit: null,
    });
  });
});

describe('policy field validation', () => {
  const parse = (value: unknown) => updateAttendancePolicySchema.safeParse(value);
  const failedPaths = (value: unknown) => {
    const result = parse(value);
    return result.success ? [] : result.error.issues.map((issue) => issue.path.join('.'));
  };

  it('accepts the edges of every range, and null for no early clock-in limit', () => {
    expect(
      parse({
        accuracyThresholdM: 10,
        clockInEarlyMinutes: 720,
        maxShiftHours: 24,
        offlineMaxAgeHours: 1,
        locationRetentionDays: 1825,
        clockOutReminderMinutes: 480,
        correctionWindowDays: 60,
        correctionMonthlyLimit: 31,
      }).success,
    ).toBe(true);
    expect(
      parse({
        accuracyThresholdM: 1000,
        clockInEarlyMinutes: 0,
        maxShiftHours: 4,
        offlineMaxAgeHours: 168,
        locationRetentionDays: 90,
        clockOutReminderMinutes: 15,
        correctionWindowDays: 1,
        correctionMonthlyLimit: 1,
      }).success,
    ).toBe(true);
    expect(parse({ clockInEarlyMinutes: null }).success).toBe(true);
    expect(parse({ clockOutReminderMinutes: null }).success).toBe(true);
    expect(parse({ correctionMonthlyLimit: null }).success).toBe(true);
    expect(parse({}).success).toBe(true);
  });

  it('refuses values outside the ranges and unknown fields', () => {
    expect(
      failedPaths({
        accuracyThresholdM: 9,
        clockInEarlyMinutes: 721,
        maxShiftHours: 3,
        offlineMaxAgeHours: 169,
        locationRetentionDays: 89,
        clockOutReminderMinutes: 14,
        correctionWindowDays: 61,
        correctionMonthlyLimit: 0,
      }).sort(),
    ).toEqual([
      'accuracyThresholdM',
      'clockInEarlyMinutes',
      'clockOutReminderMinutes',
      'correctionMonthlyLimit',
      'correctionWindowDays',
      'locationRetentionDays',
      'maxShiftHours',
      'offlineMaxAgeHours',
    ]);
    expect(failedPaths({ flaggedArrangements: ['office', 'nowhere'] })).toEqual([
      'flaggedArrangements.1',
    ]);
    expect(failedPaths({ retention: 10 })).toEqual(['']);
    expect(failedPaths({ maxShiftHours: 8.5 })).toEqual(['maxShiftHours']);
  });

  it('accepts enforce in the request, and the service refuses it', () => {
    expect(parse({ locationMode: 'enforce' }).success).toBe(true);
    expect(() => requireAvailableLocationMode('enforce')).toThrow(ProblemException);
    expect(() => requireAvailableLocationMode('flag')).not.toThrow();
    expect(() => requireAvailableLocationMode(undefined)).not.toThrow();
  });

  it('keeps arrangements distinct in their canonical order', () => {
    expect(normalizeArrangements(['field', 'office', 'field'])).toEqual(['office', 'field']);
    expect(normalizeArrangements([])).toEqual([]);
  });
});
