import { describe, expect, it } from 'vitest';
import { ProblemException } from '../../common/problem/problem.exception';
import {
  firstObserved,
  type HolidayRecord,
  holidayDates,
  holidayDuplicate,
  mergeCalendar,
} from './holiday-rules';

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return error instanceof ProblemException ? error.problem.code : 'other';
  }
  return undefined;
}

describe('holidayDates (range expansion)', () => {
  it('returns one date, or every date of the range with both ends', () => {
    expect(holidayDates('2026-12-25')).toEqual(['2026-12-25']);
    expect(holidayDates('2026-12-25', null)).toEqual(['2026-12-25']);
    expect(holidayDates('2026-12-24', '2026-12-26')).toEqual([
      '2026-12-24',
      '2026-12-25',
      '2026-12-26',
    ]);
    expect(holidayDates('2026-12-30', '2027-01-01')).toHaveLength(3);
  });

  it('accepts 31 days and refuses 32 or a backwards range', () => {
    expect(holidayDates('2026-01-01', '2026-01-31')).toHaveLength(31);
    expect(codeOf(() => holidayDates('2026-01-01', '2026-02-01'))).toBe('HOLIDAY_RANGE_TOO_LONG');
    expect(codeOf(() => holidayDates('2026-01-02', '2026-01-01'))).toBe('HOLIDAY_RANGE_INVALID');
  });

  it('lists the clashing dates of a duplicate in meta.dates, sorted and distinct', () => {
    const problem = holidayDuplicate(['2026-12-26', '2026-12-24', '2026-12-26']).problem;
    expect(problem.code).toBe('HOLIDAY_DUPLICATE');
    expect(problem.extensions).toEqual({ meta: { dates: ['2026-12-24', '2026-12-26'] } });
  });
});

describe('mergeCalendar (the effective company calendar)', () => {
  const COMPANY = '0190a6f0-0000-7000-8000-00000000000c';
  const row = (values: Partial<HolidayRecord> & Pick<HolidayRecord, 'id' | 'date'>) =>
    ({
      companyId: null,
      name: `Holiday ${values.id}`,
      type: 'national',
      archivedAt: null,
      ...values,
    }) satisfies HolidayRecord;

  const rows: HolidayRecord[] = [
    row({ id: 'c1', date: '2026-12-24', companyId: COMPANY, type: 'company', name: 'Anniversary' }),
    row({ id: 'g1', date: '2026-12-25', name: 'Natal' }),
    row({ id: 'g2', date: '2026-12-24', type: 'collective_leave', name: 'Cuti bersama' }),
    row({ id: 'g3', date: '2026-12-26', name: 'Old', archivedAt: new Date() }),
    row({
      id: 'c2',
      date: '2026-12-27',
      companyId: COMPANY,
      type: 'company',
      archivedAt: new Date('2026-12-01T00:00:00Z'),
    }),
  ];

  it('marks excluded group holidays as not observed with the reason, and sorts group rows first', () => {
    const entries = mergeCalendar(rows, new Map([['g2', 'Project deadline']]));
    expect(entries.map((entry) => [entry.id, entry.scope, entry.observed])).toEqual([
      ['g2', 'group', false],
      ['c1', 'company', true],
      ['g1', 'group', true],
    ]);
    expect(entries[0]?.exclusionReason).toBe('Project deadline');
    expect(entries[1]?.exclusionReason).toBeNull();
  });

  it('leaves archived rows out, unless archived company rows are asked for', () => {
    expect(mergeCalendar(rows, new Map()).map((entry) => entry.id)).not.toContain('g3');
    const withArchived = mergeCalendar(rows, new Map(), { includeArchivedCompanyRows: true });
    expect(withArchived.map((entry) => entry.id)).toEqual(['g2', 'c1', 'g1', 'c2']);
    expect(withArchived.at(-1)).toMatchObject({ observed: false });
  });

  it('ignores an exclusion of a company row', () => {
    const entries = mergeCalendar(rows, new Map([['c1', 'nope']]));
    expect(entries.find((entry) => entry.id === 'c1')).toMatchObject({
      observed: true,
      exclusionReason: null,
    });
  });

  it('finds the first observed holiday of a date', () => {
    const entries = mergeCalendar(rows, new Map([['g2', null]]));
    expect(firstObserved(entries, '2026-12-24')?.id).toBe('c1');
    expect(firstObserved(entries, '2026-12-25')?.id).toBe('g1');
    expect(firstObserved(entries, '2026-12-26')).toBeNull();
  });
});
