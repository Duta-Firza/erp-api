import { describe, expect, it } from 'vitest';
import { POLICY_DEFAULTS } from '../policy/policy-rules';
import { defaultWeek, normalizeWeek } from '../schedules/schedule-rules';
import {
  type ClockEventFact,
  clockState,
  earliestClockIn,
  employedOn,
  eventFlags,
  haversineMeters,
  nearestLocation,
  offlineOccurredAt,
  offlineTimeProblem,
  offlineTransitionProblem,
  openClockIn,
  requestHash,
  roundCoordinate,
  transitionProblem,
} from './clock-rules';

const MONAS = { latitude: -6.175392, longitude: 106.827153 };
const BUNDARAN_HI = { latitude: -6.194982, longitude: 106.823085 };

describe('haversine and the nearest location', () => {
  it('measures distances in metres', () => {
    expect(haversineMeters(MONAS, MONAS)).toBe(0);
    // Monas to Bundaran HI is about 2.2 km.
    expect(Math.round(haversineMeters(MONAS, BUNDARAN_HI) / 100)).toBe(22);
    // One degree of latitude is about 111.2 km.
    expect(
      Math.round(haversineMeters({ latitude: 0, longitude: 0 }, { latitude: 1, longitude: 0 })),
    ).toBe(111_195);
  });

  it('picks the nearest active location and says whether the point is within its radius', () => {
    const locations = [
      { id: 'hi', ...BUNDARAN_HI, radiusM: 100 },
      { id: 'monas', ...MONAS, radiusM: 50 },
    ];
    const near = nearestLocation({ latitude: -6.175492, longitude: 106.827153 }, locations);
    expect(near?.location.id).toBe('monas');
    expect(near?.distanceM).toBe(11);
    expect(near?.within).toBe(true);
    const outside = nearestLocation({ latitude: -6.18, longitude: 106.827153 }, locations);
    expect(outside?.location.id).toBe('monas');
    expect(outside?.within).toBe(false);
    expect(nearestLocation(MONAS, [])).toBeNull();
  });

  it('rounds coordinates to 6 decimals', () => {
    expect(roundCoordinate(-6.17539249)).toBe(-6.175392);
    expect(roundCoordinate(106.8271536)).toBe(106.827154);
  });
});

describe('flags', () => {
  const outside = { location: { id: 'x', ...MONAS, radiusM: 50 }, distanceM: 2300, within: false };
  const inside = { ...outside, distanceM: 10, within: true };
  const policy = POLICY_DEFAULTS;

  it('flags office staff outside every location in flag mode only', () => {
    const base = { policy, location: { accuracyM: 20 }, nearest: outside };
    expect(eventFlags({ ...base, arrangement: 'office' })).toEqual(['outside_location']);
    for (const arrangement of ['remote', 'field', 'hybrid'] as const) {
      expect(eventFlags({ ...base, arrangement })).toEqual([]);
    }
    expect(
      eventFlags({
        ...base,
        arrangement: 'field',
        policy: { ...policy, flaggedArrangements: ['field'] },
      }),
    ).toEqual(['outside_location']);
    expect(
      eventFlags({ ...base, arrangement: 'office', policy: { ...policy, locationMode: 'record' } }),
    ).toEqual([]);
    expect(eventFlags({ ...base, arrangement: 'office', nearest: inside })).toEqual([]);
    expect(eventFlags({ ...base, arrangement: 'office', nearest: null })).toEqual([]);
  });

  it('flags low accuracy and missing coordinates', () => {
    expect(
      eventFlags({ policy, arrangement: 'field', location: { accuracyM: 101 }, nearest: inside }),
    ).toEqual(['low_accuracy']);
    expect(
      eventFlags({ policy, arrangement: 'office', location: { accuracyM: 250 }, nearest: outside }),
    ).toEqual(['outside_location', 'low_accuracy']);
    expect(eventFlags({ policy, arrangement: 'office', location: null, nearest: null })).toEqual([
      'no_location',
    ]);
  });
});

describe('the open clock-in state machine', () => {
  const at = (iso: string, kind: 'in' | 'out', localDate = iso.slice(0, 10)): ClockEventFact => ({
    kind,
    occurredAt: new Date(iso),
    localDate,
    timezone: 'Asia/Jakarta',
  });

  it('keeps a clock-in open for maxShiftHours', () => {
    const clockIn = at('2026-12-07T01:00:00Z', 'in');
    expect(openClockIn(clockIn, new Date('2026-12-07T16:59:59Z'), 16)).toBe(clockIn);
    expect(openClockIn(clockIn, new Date('2026-12-07T17:00:00Z'), 16)).toBeNull();
    expect(
      openClockIn(at('2026-12-07T10:00:00Z', 'out'), new Date('2026-12-07T11:00:00Z'), 16),
    ).toBeNull();
    expect(openClockIn(undefined, new Date(), 16)).toBeNull();
  });

  it('alternates in and out', () => {
    const open = at('2026-12-07T01:00:00Z', 'in');
    expect(transitionProblem('in', open)).toBe('ALREADY_CLOCKED_IN');
    expect(transitionProblem('out', null)).toBe('NOT_CLOCKED_IN');
    expect(transitionProblem('in', null)).toBeNull();
    expect(transitionProblem('out', open)).toBeNull();
  });

  it('keeps an after-midnight clock-out on the clock-in day', () => {
    // 22:00 Jakarta on the 7th, still open at 01:30 on the 8th: the out belongs to the 7th.
    const lateIn = at('2026-12-07T15:00:00Z', 'in', '2026-12-07');
    const open = openClockIn(lateIn, new Date('2026-12-07T18:30:00Z'), 16);
    expect(open?.localDate).toBe('2026-12-07');
  });

  it('derives the Today state', () => {
    const clockIn = at('2026-12-07T01:00:00Z', 'in');
    const clockOut = at('2026-12-07T10:00:00Z', 'out');
    expect(clockState(clockIn, [clockIn])).toBe('clocked_in');
    expect(clockState(null, [clockIn, clockOut])).toBe('clocked_out');
    expect(clockState(null, [])).toBe('not_clocked_in');
    // A clock-in that expired without a clock-out lets the employee clock in again.
    expect(clockState(null, [clockIn])).toBe('not_clocked_in');
  });
});

describe('the attendance day and the early clock-in window', () => {
  const reguler = defaultWeek([1, 2, 3, 4, 5]);
  const base = {
    scheduleType: 'fixed' as const,
    day: reguler['1'],
    expectedToWork: true,
    date: '2026-12-07',
    timeZone: 'Asia/Jakarta',
    clockInEarlyMinutes: 120,
  };

  it('opens a fixed working day the allowed minutes before its start, in the local timezone', () => {
    expect(earliestClockIn(base)?.toISOString()).toBe('2026-12-06T23:00:00.000Z');
    expect(earliestClockIn({ ...base, timeZone: 'Asia/Jayapura' })?.toISOString()).toBe(
      '2026-12-06T21:00:00.000Z',
    );
    expect(earliestClockIn({ ...base, clockInEarlyMinutes: 0 })?.toISOString()).toBe(
      '2026-12-07T01:00:00.000Z',
    );
  });

  it('has no limit when switched off, on days off and holidays, and for flexible schedules', () => {
    expect(earliestClockIn({ ...base, clockInEarlyMinutes: null })).toBeNull();
    expect(earliestClockIn({ ...base, expectedToWork: false })).toBeNull();
    expect(earliestClockIn({ ...base, day: reguler['7'] })).toBeNull();
    const flexible = normalizeWeek('flexible', {
      ...Object.fromEntries(['2', '3', '4', '5', '6', '7'].map((key) => [key, { working: false }])),
      '1': { working: true, requiredMinutes: 480, latestStart: '10:00' },
    } as Parameters<typeof normalizeWeek>[1]);
    expect(earliestClockIn({ ...base, scheduleType: 'flexible', day: flexible['1'] })).toBeNull();
  });

  it('knows whether the employment covers a date', () => {
    expect(employedOn({ joinDate: '2026-12-08', endDate: null }, '2026-12-07')).toBe(false);
    expect(employedOn({ joinDate: '2026-12-07', endDate: null }, '2026-12-07')).toBe(true);
    expect(employedOn({ joinDate: '2026-01-01', endDate: '2026-12-06' }, '2026-12-07')).toBe(false);
  });
});

describe('the request hash', () => {
  it('is stable across key order and differs for another payload', () => {
    const a = requestHash({ kind: 'in', location: { latitude: 1, longitude: 2, accuracyM: 3 } });
    const b = requestHash({ location: { accuracyM: 3, longitude: 2, latitude: 1 }, kind: 'in' });
    expect(a.equals(b)).toBe(true);
    expect(a.equals(requestHash({ kind: 'out', location: null }))).toBe(false);
    expect(a).toHaveLength(32);
  });
});

describe('offline events (ATT-06)', () => {
  const fact = (iso: string, kind: 'in' | 'out'): ClockEventFact => ({
    kind,
    occurredAt: new Date(iso),
    localDate: iso.slice(0, 10),
    timezone: 'Asia/Jakarta',
  });

  it('corrects the device time with the clock offset', () => {
    expect(offlineOccurredAt('2026-12-07T01:00:00.000Z', 90_000).toISOString()).toBe(
      '2026-12-07T01:01:30.000Z',
    );
    expect(offlineOccurredAt('2026-12-07T08:00:00+07:00', -60_000).toISOString()).toBe(
      '2026-12-07T00:59:00.000Z',
    );
  });

  it('refuses a time more than 5 minutes ahead, or older than the policy allows', () => {
    const now = new Date('2026-12-07T10:00:00Z');
    expect(offlineTimeProblem(new Date('2026-12-07T10:05:00Z'), now, 72)).toBeNull();
    expect(offlineTimeProblem(new Date('2026-12-07T10:05:01Z'), now, 72)).toBe(
      'DEVICE_TIME_INVALID',
    );
    expect(offlineTimeProblem(new Date('2026-12-04T10:00:00Z'), now, 72)).toBeNull();
    expect(offlineTimeProblem(new Date('2026-12-04T09:59:59Z'), now, 72)).toBe(
      'OFFLINE_EVENT_TOO_OLD',
    );
    expect(offlineTimeProblem(new Date(Number.NaN), now, 72)).toBe('DEVICE_TIME_INVALID');
  });

  it('checks the alternation against the events around the corrected time', () => {
    const open = fact('2026-12-07T01:00:00Z', 'in');
    const laterOut = fact('2026-12-07T10:00:00Z', 'out');
    const laterIn = fact('2026-12-07T12:00:00Z', 'in');
    expect(offlineTransitionProblem('in', null, undefined)).toBeNull();
    expect(offlineTransitionProblem('in', open, undefined)).toBe('OFFLINE_EVENT_CONFLICT');
    expect(offlineTransitionProblem('in', null, laterOut)).toBe('OFFLINE_EVENT_CONFLICT');
    // Its clock-out may still be queued behind it.
    expect(offlineTransitionProblem('in', null, laterIn)).toBeNull();
    expect(offlineTransitionProblem('out', open, undefined)).toBeNull();
    expect(offlineTransitionProblem('out', open, laterIn)).toBeNull();
    expect(offlineTransitionProblem('out', open, laterOut)).toBe('OFFLINE_EVENT_CONFLICT');
    expect(offlineTransitionProblem('out', null, undefined)).toBe('NOT_CLOCKED_IN');
  });
});
