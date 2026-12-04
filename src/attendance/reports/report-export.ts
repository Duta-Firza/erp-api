import {
  type Cell,
  dateCell,
  type ExportSheet,
  numberCell,
  textCell,
} from '../../common/export/sheet-export';
import type { ScheduleSnapshot } from '../../db/schema';
import { localDateOf, localMinutesOf, timeOfMinutes } from '../time/local-time';
import type { DailyRow, EventRow, RecapRow, ReportPlace } from './attendance-reports.service';
import {
  DAILY_COLUMNS,
  type DailyColumn,
  EVENT_COLUMNS,
  type EventColumn,
  RECAP_COLUMNS,
  type RecapColumn,
  type ReportLabels,
} from './report-labels';

/** The generic sheet and file helpers moved to `common/export` (LEV-08 reuses them). */
export {
  type Cell,
  EXPORT_CONTENT_TYPES,
  type ExportSheet,
  exportFile,
} from '../../common/export/sheet-export';

/** `HH:mm` of an instant in the day's timezone, with the date when it falls on another date. */
export function localTimeLabel(instant: Date, timeZone: string, day: string): string {
  const time = timeOfMinutes(localMinutesOf(timeZone, instant));
  const localDate = localDateOf(timeZone, instant);
  return localDate === day ? time : `${localDate} ${time}`;
}

/** "08:00–17:00", "Fleksibel 8 jam" or "Libur". */
export function scheduleLabel(snapshot: ScheduleSnapshot | null, labels: ReportLabels): string {
  if (snapshot === null) {
    return '';
  }
  if (!snapshot.day.working) {
    return labels.dayOff;
  }
  if (snapshot.type === 'flexible') {
    return labels.flexible(snapshot.day.requiredMinutes ?? 0);
  }
  return `${snapshot.day.start ?? ''}–${snapshot.day.end ?? ''}`;
}

/** The location's name inside it; else the address, or the distance from the nearest location. */
export function placeLabel(place: ReportPlace | null, labels: ReportLabels): string {
  if (place === null) {
    return '';
  }
  if (place.withinLocation === true && place.nearestLocation !== null) {
    return place.nearestLocation.name;
  }
  if (place.address !== null) {
    return place.address;
  }
  if (place.nearestLocation !== null && place.distanceM !== null) {
    return labels.distanceFrom(place.distanceM, place.nearestLocation.name);
  }
  return '';
}

const text = textCell;
const number = numberCell;
const date = dateCell;

const hours = (minutes: number) => Math.round((minutes / 60) * 100) / 100;

export function recapSheet(rows: readonly RecapRow[], labels: ReportLabels): ExportSheet {
  const cells: Record<RecapColumn, (row: RecapRow) => Cell> = {
    employeeNo: (row) => text(row.employee.employeeNo),
    fullName: (row) => text(row.employee.fullName),
    department: (row) => text(row.employee.department?.name),
    workLocation: (row) => text(row.employee.workLocation?.name),
    employmentType: (row) => text(labels.employmentTypes[row.employee.employmentType]),
    workArrangement: (row) => text(labels.workArrangements[row.employee.workArrangement]),
    expectedDays: (row) => number(row.expectedDays),
    presentDays: (row) => number(row.presentDays),
    lateDays: (row) => number(row.lateDays),
    lateMinutes: (row) => number(row.lateMinutes),
    earlyOutDays: (row) => number(row.earlyOutDays),
    earlyOutMinutes: (row) => number(row.earlyOutMinutes),
    shortDays: (row) => number(row.shortDays),
    shortMinutes: (row) => number(row.shortMinutes),
    absentDays: (row) => number(row.absentDays),
    incompleteDays: (row) => number(row.incompleteDays),
    holidayDays: (row) => number(row.holidayDays),
    onLeaveDays: (row) => number(row.onLeaveDays),
    workedHours: (row) => number(hours(row.workedMinutes)),
    correctedDays: (row) => number(row.correctedDays),
    outsideLocationEvents: (row) => number(row.flaggedEvents.outsideLocation),
    offlineEvents: (row) => number(row.flaggedEvents.offline),
    lowAccuracyEvents: (row) => number(row.flaggedEvents.lowAccuracy),
  };
  return {
    name: labels.sheets.recap,
    header: RECAP_COLUMNS.map((column) => labels.columns.recap[column]),
    rows: rows.map((row) => RECAP_COLUMNS.map((column) => cells[column](row))),
  };
}

export function dailySheet(rows: readonly DailyRow[], labels: ReportLabels): ExportSheet {
  const time = (row: DailyRow, at: Date | null) =>
    text(at === null ? null : localTimeLabel(at, row.day.timezone, row.day.localDate));
  const cells: Record<DailyColumn, (row: DailyRow) => Cell> = {
    employeeNo: (row) => text(row.employee.employeeNo),
    fullName: (row) => text(row.employee.fullName),
    department: (row) => text(row.employee.department?.name),
    date: (row) => date(row.day.localDate),
    status: (row) => text(labels.statuses[row.day.status]),
    leave: (row) =>
      text(row.leave === null ? null : labels.leave(row.leave.leaveTypeName, row.leave.portion)),
    schedule: (row) => text(scheduleLabel(row.day.scheduleSnapshot, labels)),
    firstIn: (row) => time(row, row.day.firstInAt),
    firstInPlace: (row) => text(placeLabel(row.firstInPlace, labels)),
    lastOut: (row) => time(row, row.day.lastOutAt),
    lastOutPlace: (row) => text(placeLabel(row.lastOutPlace, labels)),
    presenceMinutes: (row) => number(row.day.presenceMinutes),
    workedMinutes: (row) => number(row.day.workedMinutes),
    lateMinutes: (row) => number(row.day.lateMinutes),
    earlyOutMinutes: (row) => number(row.day.earlyOutMinutes),
    shortMinutes: (row) => number(row.day.shortMinutes),
    flags: (row) => text(row.day.flags.map((flag) => labels.flags[flag]).join(', ')),
  };
  return {
    name: labels.sheets.daily,
    header: DAILY_COLUMNS.map((column) => labels.columns.daily[column]),
    rows: rows.map((row) => DAILY_COLUMNS.map((column) => cells[column](row))),
  };
}

export function eventsSheet(rows: readonly EventRow[], labels: ReportLabels): ExportSheet {
  const cells: Record<EventColumn, (row: EventRow) => Cell> = {
    employeeNo: (row) => text(row.employee.employeeNo),
    fullName: (row) => text(row.employee.fullName),
    department: (row) => text(row.employee.department?.name),
    date: (row) => date(row.event.localDate),
    time: (row) =>
      text(
        `${localDateOf(row.event.timezone, row.event.occurredAt)} ${timeOfMinutes(
          localMinutesOf(row.event.timezone, row.event.occurredAt),
        )}`,
      ),
    timezone: (row) => text(row.event.timezone),
    kind: (row) => text(labels.kinds[row.event.kind]),
    source: (row) => text(labels.sources[row.event.source]),
    nearestLocation: (row) => text(row.nearestLocation?.name),
    withinLocation: (row) =>
      text(
        row.event.withinLocation === null
          ? null
          : row.event.withinLocation
            ? labels.yes
            : labels.no,
      ),
    distanceM: (row) => number(row.event.distanceM),
    address: (row) => text(row.event.address),
    accuracyM: (row) => number(row.event.accuracyM),
    latitude: (row) => number(row.event.latitude),
    longitude: (row) => number(row.event.longitude),
    flags: (row) => text(row.event.flags.map((flag) => labels.flags[flag]).join(', ')),
    note: (row) => text(row.event.note),
    device: (row) => text(row.event.device?.label),
    voided: (row) => text(row.voided ? labels.yes : labels.no),
  };
  return {
    name: labels.sheets.events,
    header: EVENT_COLUMNS.map((column) => labels.columns.events[column]),
    rows: rows.map((row) => EVENT_COLUMNS.map((column) => cells[column](row))),
  };
}
