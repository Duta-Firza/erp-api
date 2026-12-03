import { describe, expect, it } from 'vitest';
import type { AttendanceDayRow, AttendanceEventRow, ScheduleSnapshot } from '../../db/schema';
import type { DailyRow, EventRow, RecapRow, ReportEmployee } from './attendance-reports.service';
import {
  dailySheet,
  eventsSheet,
  exportFile,
  localTimeLabel,
  placeLabel,
  recapSheet,
  scheduleLabel,
} from './report-export';
import {
  DAILY_COLUMNS,
  EVENT_COLUMNS,
  RECAP_COLUMNS,
  REPORT_LABELS,
  type ReportLabels,
} from './report-labels';

const employee: ReportEmployee = {
  employeeId: '0190f0f0-0000-7000-8000-000000000001',
  employeeNo: 'DF-001',
  fullName: '=HYPERLINK("http://x")',
  department: {
    id: '0190f0f0-0000-7000-8000-000000000002',
    code: 'OPS',
    name: 'Operasional',
    archived: false,
  },
  workLocation: null,
  employmentType: 'contract',
  workArrangement: 'field',
  joinDate: '2026-01-05',
  endDate: null,
};

const recap: RecapRow = {
  employee,
  expectedDays: 20,
  presentDays: 18,
  lateDays: 2,
  lateMinutes: 25,
  earlyOutDays: 0,
  earlyOutMinutes: 0,
  shortDays: 0,
  shortMinutes: 0,
  absentDays: 1,
  incompleteDays: 1,
  holidayDays: 1,
  onLeaveDays: 0,
  workedMinutes: 8_670,
  correctedDays: 2,
  flaggedEvents: { outsideLocation: 3, offline: 1, lowAccuracy: 0 },
};

const fixed: ScheduleSnapshot = {
  type: 'fixed',
  day: { working: true, start: '08:00', end: '17:00', requiredMinutes: null, latestStart: null },
  breakMinutes: 60,
  lateGraceMinutes: 0,
  earlyOutGraceMinutes: 0,
};

describe('the export columns (ATT-10)', () => {
  it('labels every column in both languages', () => {
    for (const labels of Object.values(REPORT_LABELS) as ReportLabels[]) {
      for (const [columns, names] of [
        [RECAP_COLUMNS, labels.columns.recap],
        [DAILY_COLUMNS, labels.columns.daily],
        [EVENT_COLUMNS, labels.columns.events],
      ] as const) {
        for (const column of columns) {
          expect((names as Record<string, string>)[column], column).toMatch(/\S/);
        }
      }
    }
  });

  it('writes the recap headers and labels in the downloader language', () => {
    const id = recapSheet([recap], REPORT_LABELS.id);
    expect(id.name).toBe('Rekap');
    expect(id.header.slice(0, 3)).toEqual(['No. pegawai', 'Nama', 'Departemen']);
    expect(id.rows[0]?.slice(4, 6)).toEqual([
      { kind: 'text', value: 'Kontrak' },
      { kind: 'text', value: 'Lapangan' },
    ]);
    const en = recapSheet([recap], REPORT_LABELS.en);
    expect(en.header.slice(0, 3)).toEqual(['Employee no.', 'Name', 'Department']);
    expect(en.rows[0]?.slice(4, 6)).toEqual([
      { kind: 'text', value: 'Contract' },
      { kind: 'text', value: 'Field' },
    ]);
    expect(en.rows[0]?.[RECAP_COLUMNS.indexOf('workedHours')]).toEqual({
      kind: 'number',
      value: 144.5,
    });
    expect(en.header[RECAP_COLUMNS.indexOf('correctedDays')]).toBe('Corrected days');
    expect(en.rows[0]?.[RECAP_COLUMNS.indexOf('correctedDays')]).toEqual({
      kind: 'number',
      value: 2,
    });
  });

  it('labels statuses, schedules, places and times of the daily view', () => {
    const day = {
      localDate: '2026-11-16',
      timezone: 'Asia/Jakarta',
      status: 'incomplete',
      scheduleSnapshot: fixed,
      firstInAt: new Date('2026-11-16T01:20:00Z'),
      lastOutAt: null,
      presenceMinutes: 0,
      workedMinutes: 0,
      lateMinutes: 20,
      earlyOutMinutes: 0,
      shortMinutes: 0,
      flags: ['outside_location'],
    } as unknown as AttendanceDayRow;
    const row: DailyRow = {
      employee,
      day,
      leave: null,
      firstInPlace: {
        nearestLocation: null,
        withinLocation: false,
        distanceM: 900,
        address: 'Jl. Sudirman',
      },
      lastOutPlace: null,
    };
    const sheet = dailySheet([row], REPORT_LABELS.id);
    const cell = (column: (typeof DAILY_COLUMNS)[number]) =>
      sheet.rows[0]?.[DAILY_COLUMNS.indexOf(column)];
    expect(cell('date')).toEqual({ kind: 'date', value: '2026-11-16' });
    expect(cell('status')).toEqual({ kind: 'text', value: 'Tidak lengkap' });
    expect(cell('schedule')).toEqual({ kind: 'text', value: '08:00–17:00' });
    expect(cell('firstIn')).toEqual({ kind: 'text', value: '08:20' });
    expect(cell('firstInPlace')).toEqual({ kind: 'text', value: 'Jl. Sudirman' });
    expect(cell('lastOut')).toBeNull();
    expect(cell('flags')).toEqual({ kind: 'text', value: 'Di luar lokasi' });
    expect(cell('leave')).toBeNull();
  });

  it('writes the leave type and portion of the daily view, and leave in halves (ATT-13)', () => {
    const day = {
      localDate: '2026-11-17',
      timezone: 'Asia/Jakarta',
      status: 'on_leave',
      scheduleSnapshot: fixed,
      firstInAt: null,
      lastOutAt: null,
      presenceMinutes: 0,
      workedMinutes: 0,
      lateMinutes: 0,
      earlyOutMinutes: 0,
      shortMinutes: 0,
      flags: ['clocked_on_leave'],
    } as unknown as AttendanceDayRow;
    const leave = {
      requestId: '0190f0f0-0000-7000-8000-000000000009',
      leaveTypeName: 'Cuti tahunan',
      leaveTypeColor: 'blue' as const,
      portion: 'full' as const,
    };
    const rows: DailyRow[] = [
      { employee, day, leave, firstInPlace: null, lastOutPlace: null },
      {
        employee,
        day: { ...day, status: 'present', flags: [] },
        leave: { ...leave, portion: 'first_half' },
        firstInPlace: null,
        lastOutPlace: null,
      },
    ];
    const index = DAILY_COLUMNS.indexOf('leave');
    const id = dailySheet(rows, REPORT_LABELS.id);
    expect(id.header[index]).toBe('Cuti');
    expect(id.rows.map((row) => row[index])).toEqual([
      { kind: 'text', value: 'Cuti tahunan' },
      { kind: 'text', value: 'Cuti tahunan (½ hari, pagi)' },
    ]);
    expect(id.rows[0]?.[DAILY_COLUMNS.indexOf('status')]).toEqual({ kind: 'text', value: 'Cuti' });
    expect(id.rows[0]?.[DAILY_COLUMNS.indexOf('flags')]).toEqual({
      kind: 'text',
      value: 'Absen saat cuti',
    });
    const en = dailySheet(
      [{ ...rows[0], leave: { ...leave, portion: 'second_half' } } as DailyRow],
      REPORT_LABELS.en,
    );
    expect(en.rows[0]?.[index]).toEqual({ kind: 'text', value: 'Cuti tahunan (½ day, afternoon)' });
    const halves = recapSheet(
      [{ ...recap, expectedDays: 19.5, absentDays: 0.5, onLeaveDays: 1.5 }],
      REPORT_LABELS.id,
    );
    const cell = (column: (typeof RECAP_COLUMNS)[number]) =>
      halves.rows[0]?.[RECAP_COLUMNS.indexOf(column)];
    expect(cell('expectedDays')).toEqual({ kind: 'number', value: 19.5 });
    expect(cell('absentDays')).toEqual({ kind: 'number', value: 0.5 });
    expect(cell('onLeaveDays')).toEqual({ kind: 'number', value: 1.5 });
  });

  it('formats schedules, places and times', () => {
    const labels = REPORT_LABELS.id;
    expect(scheduleLabel(null, labels)).toBe('');
    expect(scheduleLabel({ ...fixed, day: { ...fixed.day, working: false } }, labels)).toBe(
      'Libur',
    );
    expect(
      scheduleLabel(
        { ...fixed, type: 'flexible', day: { ...fixed.day, requiredMinutes: 450 } },
        REPORT_LABELS.en,
      ),
    ).toBe('Flexible 7 h 30 min');
    const hq = { id: 'x', code: 'HQ', name: 'Kantor Pusat', archived: false };
    expect(
      placeLabel(
        { nearestLocation: hq, withinLocation: true, distanceM: 10, address: null },
        labels,
      ),
    ).toBe('Kantor Pusat');
    expect(
      placeLabel(
        { nearestLocation: hq, withinLocation: false, distanceM: 850, address: null },
        labels,
      ),
    ).toBe('850 m dari Kantor Pusat');
    expect(localTimeLabel(new Date('2026-11-16T18:10:00Z'), 'Asia/Jakarta', '2026-11-16')).toBe(
      '2026-11-17 01:10',
    );
  });

  it('writes the events view with coordinates and the device label', () => {
    const event = {
      id: '0190f0f0-0000-7000-8000-000000000003',
      localDate: '2026-11-16',
      timezone: 'Asia/Makassar',
      kind: 'in',
      occurredAt: new Date('2026-11-16T00:05:00Z'),
      source: 'offline',
      withinLocation: null,
      distanceM: null,
      address: null,
      accuracyM: 12,
      latitude: -8.65,
      longitude: 115.2167,
      flags: ['offline'],
      note: '@SUM(A1)',
      device: { label: 'Chrome on Android', kind: 'mobile' },
    } as unknown as AttendanceEventRow;
    const row: EventRow = { employee, event, nearestLocation: null, voided: true };
    const sheet = eventsSheet([row], REPORT_LABELS.en);
    const cell = (column: (typeof EVENT_COLUMNS)[number]) =>
      sheet.rows[0]?.[EVENT_COLUMNS.indexOf(column)];
    expect(cell('time')).toEqual({ kind: 'text', value: '2026-11-16 08:05' });
    expect(cell('kind')).toEqual({ kind: 'text', value: 'In' });
    expect(cell('source')).toEqual({ kind: 'text', value: 'Offline' });
    expect(cell('latitude')).toEqual({ kind: 'number', value: -8.65 });
    expect(cell('withinLocation')).toBeNull();
    expect(cell('device')).toEqual({ kind: 'text', value: 'Chrome on Android' });
    expect(cell('voided')).toEqual({ kind: 'text', value: 'Yes' });
  });
});

describe('the export files (ATT-10)', () => {
  it('escapes formula-like text in CSV and keeps numbers', async () => {
    const csv = (await exportFile(recapSheet([recap], REPORT_LABELS.id), 'csv')).toString('utf8');
    const [header, line] = csv.replace('﻿', '').split('\r\n');
    expect(header?.startsWith('No. pegawai,Nama,Departemen,')).toBe(true);
    expect(line).toContain(
      `DF-001,"'=HYPERLINK(""http://x"")",Operasional,,Kontrak,Lapangan,20,18`,
    );
    expect(line).toContain(',144.5,2,3,1,0');
  });

  it('writes an XLSX workbook', async () => {
    const file = await exportFile(recapSheet([recap], REPORT_LABELS.id), 'xlsx');
    expect(file.subarray(0, 2).toString('latin1')).toBe('PK');
  });
});
