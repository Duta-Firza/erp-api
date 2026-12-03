import { describe, expect, it } from 'vitest';
import { halfDayWindow, midpointMinutes, type ScheduleDay } from '../schedules/schedule-rules';
import {
  type LeaveDayEntry,
  LeaveDays,
  leaveAmount,
  leaveByDay,
  leaveKey,
  leaveOfDay,
  viewLeave,
} from './leave-days';

const entry = (values: Partial<LeaveDayEntry>): LeaveDayEntry => ({
  employeeId: 'e1',
  date: '2026-12-07',
  portion: 'full',
  leaveRequestId: 'r1',
  leaveTypeName: 'Cuti tahunan',
  leaveTypeColor: 'blue',
  ...values,
});

describe('the leave of a day (ATT-13)', () => {
  it('takes a full day, a single half, or two halves as a full day', () => {
    expect(leaveOfDay([])).toBeNull();
    expect(leaveOfDay([entry({})])).toMatchObject({ requestId: 'r1', portion: 'full' });
    expect(leaveOfDay([entry({ portion: 'second_half' })])).toMatchObject({
      portion: 'second_half',
    });
    expect(
      leaveOfDay([
        entry({ portion: 'second_half', leaveRequestId: 'r2', leaveTypeName: 'Sakit' }),
        entry({ portion: 'first_half' }),
      ]),
    ).toEqual({
      requestId: 'r1',
      portion: 'full',
      leaveTypeName: 'Cuti tahunan',
      leaveTypeColor: 'blue',
    });
  });

  it('groups entries by employee and date', () => {
    const map = leaveByDay([
      entry({}),
      entry({ employeeId: 'e2', portion: 'first_half' }),
      entry({ date: '2026-12-08', portion: 'second_half' }),
    ]);
    expect(map.size).toBe(3);
    expect(map.get(leaveKey('e2', '2026-12-07'))?.portion).toBe('first_half');
    expect(map.get(leaveKey('e1', '2026-12-08'))?.portion).toBe('second_half');
  });

  it("shows a stored row's own leave, and the approved leave of a day without a row", () => {
    const entries = [entry({})];
    const approved = leaveOfDay(entries);
    expect(viewLeave(undefined, approved, entries)).toEqual(approved);
    expect(viewLeave({ leaveRequestId: null, leavePortion: null }, approved, entries)).toBeNull();
    expect(
      viewLeave({ leaveRequestId: 'r1', leavePortion: 'first_half' }, approved, entries),
    ).toMatchObject({ requestId: 'r1', portion: 'first_half', leaveTypeName: 'Cuti tahunan' });
    // The row's request is no longer approved: the row is about to be recomputed.
    expect(viewLeave({ leaveRequestId: 'r9', leavePortion: 'full' }, null, entries)).toBeNull();
  });

  it('counts a full day 1 and a half day 0.5', () => {
    expect(leaveAmount('full')).toBe(1);
    expect(leaveAmount('first_half')).toBe(0.5);
    expect(leaveAmount('second_half')).toBe(0.5);
    expect(leaveAmount(null)).toBe(0);
  });

  it('answers no days without a registered source, and refuses a second source', async () => {
    const port = new LeaveDays();
    const query = { companyId: 'c', employeeIds: ['e1'], from: '2026-12-01', to: '2026-12-31' };
    expect(await port.approvedDays(query)).toEqual([]);
    const source = { approvedDays: async () => [entry({})] };
    port.register(source);
    expect(await port.approvedDays(query)).toHaveLength(1);
    expect(await port.approvedDays({ ...query, employeeIds: [] })).toEqual([]);
    expect(() => port.register({ approvedDays: async () => [] })).toThrow();
  });
});

describe('the half-day window (ATT-13)', () => {
  const fixed: ScheduleDay = {
    working: true,
    start: '08:00',
    end: '17:00',
    requiredMinutes: null,
    latestStart: null,
  };
  const flexible: ScheduleDay = {
    working: true,
    start: null,
    end: null,
    requiredMinutes: 465,
    latestStart: '10:00',
  };

  it('splits a fixed day at its midpoint, rounded down', () => {
    expect(midpointMinutes(fixed)).toBe(12 * 60 + 30);
    expect(midpointMinutes({ ...fixed, end: '16:59' })).toBe(12 * 60 + 29);
    expect(midpointMinutes({ ...fixed, start: '22:00', end: '06:00' })).toBe(26 * 60);
    expect(midpointMinutes({ ...fixed, working: false })).toBeNull();
    expect(halfDayWindow('fixed', fixed, 'first_half')).toMatchObject({
      start: '12:30',
      end: '17:00',
    });
    expect(halfDayWindow('fixed', fixed, 'second_half')).toMatchObject({
      start: '08:00',
      end: '12:30',
    });
  });

  it('halves the required minutes of a flexible day, and drops the latest start in the morning', () => {
    expect(halfDayWindow('flexible', flexible, 'first_half')).toMatchObject({
      requiredMinutes: 232,
      latestStart: null,
    });
    expect(halfDayWindow('flexible', flexible, 'second_half')).toMatchObject({
      requiredMinutes: 232,
      latestStart: '10:00',
    });
  });
});
