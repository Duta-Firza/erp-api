import readXlsxFile from 'read-excel-file/node';
import { describe, expect, it } from 'vitest';
import { exportFile } from '../../common/export/sheet-export';
import type { LeaveLedgerRow, LeaveRequestRow } from '../../db/schema';
import type {
  BalanceOverviewRow,
  LedgerListRow,
  RequestExportRow,
} from '../admin/leave-admin-views';
import {
  BALANCE_COLUMNS,
  LEAVE_REPORT_LABELS,
  LEDGER_COLUMNS,
  REQUEST_COLUMNS,
} from './leave-report-labels';
import { balancesSheet, ledgerSheet, requestsSheet } from './leave-report-sheets';

const leaveType = {
  id: '0190f0f0-0000-7000-8000-000000000010',
  code: 'ANNUAL',
  name: 'Cuti tahunan',
  color: 'blue' as const,
  category: 'annual' as const,
};

const balanceRow: BalanceOverviewRow = {
  employee: {
    id: '0190f0f0-0000-7000-8000-000000000001',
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
    status: 'ended',
    joinDate: '2024-01-08',
    endDate: '2026-10-31',
  },
  final: true,
  balance: {
    leaveType,
    period: { start: '2026-01-01', end: '2026-12-31' },
    entitled: 12,
    carriedIn: 2,
    carriedExpiresOn: '2026-06-30',
    expiringDays: 0,
    used: 5.5,
    scheduled: 0,
    pending: 0,
    adjusted: -1,
    expired: 0,
    carriedOut: 0,
    balance: 7.5,
    available: 7.5,
    eligibleFrom: '2025-01-08',
    nextGrant: null,
    nextPeriodScheduled: 0,
  },
};

const request = {
  id: '0190f0f0-0000-7000-8000-000000000020',
  startDate: '2026-12-10',
  endDate: '2026-12-10',
  halfDayPart: 'first_half',
  daysCount: 0.5,
  status: 'cancelled',
  origin: 'hr',
  createdAt: new Date('2026-12-03T20:00:00Z'),
  decidedAt: new Date('2026-12-03T20:00:00Z'),
  cancelKind: 'hr',
} as LeaveRequestRow;

const requestRow: RequestExportRow = {
  request,
  employeeNo: 'DF-001',
  fullName: 'Budi Santoso',
  departmentName: null,
  leaveTypeName: 'Cuti tahunan',
};

const ledgerRow: LedgerListRow = {
  row: {
    id: '0190f0f0-0000-7000-8000-000000000030',
    periodStart: '2026-01-01',
    periodEnd: '2026-12-31',
    entryType: 'adjustment',
    days: -1,
    effectiveDate: '2026-12-04',
    expiresOn: null,
    reasonCode: 'payout',
    note: '+Pembayaran',
    createdBy: null,
  } as LeaveLedgerRow,
  employee: {
    id: balanceRow.employee.id,
    employeeNo: 'DF-001',
    fullName: 'Budi',
    department: null,
  },
  leaveType,
  label: 'Penyesuaian HR: +Pembayaran',
  createdBy: null,
};

describe('the leave export sheets (LEV-08)', () => {
  it('labels the columns in id and en', () => {
    for (const locale of ['id', 'en'] as const) {
      const labels = LEAVE_REPORT_LABELS[locale];
      expect(balancesSheet([], labels).header).toHaveLength(BALANCE_COLUMNS.length);
      expect(requestsSheet([], labels, 'Asia/Jakarta').header).toHaveLength(REQUEST_COLUMNS.length);
      expect(ledgerSheet([], labels).header).toHaveLength(LEDGER_COLUMNS.length);
    }
    expect(balancesSheet([], LEAVE_REPORT_LABELS.id).header.slice(9, 18)).toEqual([
      'Hak',
      'Terbawa',
      'Terpakai',
      'Terjadwal',
      'Menunggu',
      'Penyesuaian',
      'Hangus',
      'Saldo',
      'Tersedia',
    ]);
    expect(ledgerSheet([], LEAVE_REPORT_LABELS.en).header[0]).toBe('Date');
  });

  it('marks the final balance of an ended employment and types the cells', () => {
    const sheet = balancesSheet([balanceRow], LEAVE_REPORT_LABELS.id);
    const cell = (column: (typeof BALANCE_COLUMNS)[number]) =>
      sheet.rows[0]?.[BALANCE_COLUMNS.indexOf(column)];
    expect(cell('status')).toEqual({ kind: 'text', value: 'Berakhir (saldo akhir)' });
    expect(cell('balance')).toEqual({ kind: 'number', value: 7.5 });
    expect(cell('periodStart')).toEqual({ kind: 'date', value: '2026-01-01' });
    expect(cell('workLocation')).toBeNull();
  });

  it('dates requests in the company timezone and translates codes', () => {
    const sheet = requestsSheet([requestRow], LEAVE_REPORT_LABELS.en, 'Asia/Jakarta');
    const cell = (column: (typeof REQUEST_COLUMNS)[number]) =>
      sheet.rows[0]?.[REQUEST_COLUMNS.indexOf(column)];
    expect(cell('submittedOn')).toEqual({ kind: 'date', value: '2026-12-04' });
    expect(cell('halfDay')).toEqual({ kind: 'text', value: 'Morning' });
    expect(cell('origin')).toEqual({ kind: 'text', value: 'Recorded by HR' });
    expect(cell('cancelKind')).toEqual({ kind: 'text', value: 'Cancelled by HR' });
  });

  it('escapes formula-like text in CSV and keeps typed strings in XLSX', async () => {
    const csv = (await exportFile(balancesSheet([balanceRow], LEAVE_REPORT_LABELS.id), 'csv'))
      .toString('utf8')
      .replace('﻿', '');
    const [, line] = csv.split('\r\n');
    expect(line).toContain(`DF-001,"'=HYPERLINK(""http://x"")",Operasional`);
    const ledger = (await exportFile(ledgerSheet([ledgerRow], LEAVE_REPORT_LABELS.id), 'csv'))
      .toString('utf8')
      .split('\r\n')[1];
    expect(ledger).toContain(',Penyesuaian HR: +Pembayaran,');
    expect(ledger).toContain(',-1,');
    expect(ledger).toContain(',Sistem');
    const xlsx = await exportFile(balancesSheet([balanceRow], LEAVE_REPORT_LABELS.id), 'xlsx');
    const [sheet] = await readXlsxFile(xlsx);
    expect(sheet?.data[1]?.[1]).toBe('=HYPERLINK("http://x")');
  });
});
