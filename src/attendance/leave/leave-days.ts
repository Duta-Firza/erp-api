import { Injectable } from '@nestjs/common';
import type { AttendanceLeavePortion, LeaveColor } from '../../db/schema';

/** One active day of an approved leave request, as attendance reads it (ATT-13). */
export interface LeaveDayEntry {
  readonly employeeId: string;
  /** A local calendar date, compared with the attendance day without any timezone conversion. */
  readonly date: string;
  readonly portion: AttendanceLeavePortion;
  readonly leaveRequestId: string;
  readonly leaveTypeName: string;
  readonly leaveTypeColor: LeaveColor;
}

export interface LeaveDaysQuery {
  readonly companyId: string;
  readonly employeeIds: readonly string[];
  /** Both ends included. */
  readonly from: string;
  readonly to: string;
}

/**
 * What attendance needs to know about leave (ATT-13, ADR 0010). The leave module implements it and
 * registers itself at startup, because leave depends on attendance and not the other way round.
 * Reads join the caller's tenant transaction (or open one for the company).
 */
export interface LeaveDaysSource {
  /** The active days of approved requests only, ordered by employee and date. */
  approvedDays(query: LeaveDaysQuery): Promise<LeaveDayEntry[]>;
}

/**
 * The attendance side of the leave days. Without a registered source (a process that does not load
 * the leave module), nobody is ever on leave.
 */
@Injectable()
export class LeaveDays {
  private source: LeaveDaysSource | undefined;

  register(source: LeaveDaysSource): void {
    if (this.source !== undefined && this.source !== source) {
      throw new Error('A leave days source is already registered');
    }
    this.source = source;
  }

  async approvedDays(query: LeaveDaysQuery): Promise<LeaveDayEntry[]> {
    if (this.source === undefined || query.employeeIds.length === 0 || query.from > query.to) {
      return [];
    }
    return this.source.approvedDays(query);
  }
}

/** The leave of one attendance day, after combining the day's entries. */
export interface DayLeave {
  readonly requestId: string;
  readonly portion: AttendanceLeavePortion;
  readonly leaveTypeName: string;
  readonly leaveTypeColor: LeaveColor;
}

/**
 * The leave of one day from its entries (at most a full day, or one entry per half): a full-day
 * entry wins; a morning and an afternoon half (two requests) make a full day, named after the
 * morning's request; otherwise the single half. `null` without entries.
 */
export function leaveOfDay(entries: readonly LeaveDayEntry[]): DayLeave | null {
  const full = entries.find((entry) => entry.portion === 'full');
  const morning = entries.find((entry) => entry.portion === 'first_half');
  const afternoon = entries.find((entry) => entry.portion === 'second_half');
  const pick = full ?? morning ?? afternoon;
  if (pick === undefined) {
    return null;
  }
  return {
    requestId: pick.leaveRequestId,
    portion:
      full !== undefined || (morning !== undefined && afternoon !== undefined)
        ? 'full'
        : pick.portion,
    leaveTypeName: pick.leaveTypeName,
    leaveTypeColor: pick.leaveTypeColor,
  };
}

/** The key of an employee's date in `leaveByDay`. */
export function leaveKey(employeeId: string, date: string): string {
  return `${employeeId}|${date}`;
}

/** The combined leave of each employee and date (keys from `leaveKey`). */
export function leaveByDay(entries: readonly LeaveDayEntry[]): Map<string, DayLeave> {
  const grouped = Map.groupBy(entries, (entry) => leaveKey(entry.employeeId, entry.date));
  const result = new Map<string, DayLeave>();
  for (const [key, group] of grouped) {
    const leave = leaveOfDay(group);
    if (leave !== null) {
      result.set(key, leave);
    }
  }
  return result;
}

/** A stored day's leave columns (ATT-13). */
export interface StoredDayLeave {
  readonly leaveRequestId: string | null;
  readonly leavePortion: AttendanceLeavePortion | null;
}

/**
 * The leave a view shows for a day (ATT-13): a stored row's own leave, named from the approved
 * entries of its request (`null` when the row has none, or when its request no longer has approved
 * days: the row is about to be recomputed); a day without a row takes the approved leave of its
 * date.
 */
export function viewLeave(
  row: StoredDayLeave | undefined,
  approved: DayLeave | null,
  entries: readonly LeaveDayEntry[],
): DayLeave | null {
  if (row === undefined) {
    return approved;
  }
  if (row.leaveRequestId === null || row.leavePortion === null) {
    return null;
  }
  const named = entries.find((entry) => entry.leaveRequestId === row.leaveRequestId);
  return named === undefined
    ? null
    : {
        requestId: row.leaveRequestId,
        portion: row.leavePortion,
        leaveTypeName: named.leaveTypeName,
        leaveTypeColor: named.leaveTypeColor,
      };
}

/** What a day's leave counts as in the summaries (ATT-13): a full day 1, a half day 0.5. */
export function leaveAmount(portion: AttendanceLeavePortion | null | undefined): number {
  if (portion === null || portion === undefined) {
    return 0;
  }
  return portion === 'full' ? 1 : 0.5;
}
