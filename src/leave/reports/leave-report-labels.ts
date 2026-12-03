import type {
  EmploymentType,
  HalfDayPart,
  LeaveCancelKind,
  LeaveRequestStatus,
  LedgerEntryType,
  LedgerReasonCode,
  Locale,
} from '../../db/schema';
import type { LeaveReportView } from '../admin/leave-admin.schemas';

export const BALANCE_COLUMNS = [
  'employeeNo',
  'fullName',
  'department',
  'workLocation',
  'employmentType',
  'status',
  'leaveType',
  'periodStart',
  'periodEnd',
  'entitled',
  'carriedIn',
  'used',
  'scheduled',
  'pending',
  'adjusted',
  'expired',
  'balance',
  'available',
] as const;

export const REQUEST_COLUMNS = [
  'employeeNo',
  'fullName',
  'department',
  'leaveType',
  'startDate',
  'endDate',
  'halfDay',
  'days',
  'status',
  'origin',
  'submittedOn',
  'decidedOn',
  'cancelKind',
] as const;

export const LEDGER_COLUMNS = [
  'effectiveDate',
  'employeeNo',
  'fullName',
  'department',
  'leaveType',
  'periodStart',
  'entryType',
  'description',
  'days',
  'expiresOn',
  'reason',
  'createdBy',
] as const;

export type BalanceColumn = (typeof BALANCE_COLUMNS)[number];
export type RequestColumn = (typeof REQUEST_COLUMNS)[number];
export type LedgerColumn = (typeof LEDGER_COLUMNS)[number];

/** The text of the leave exports (LEV-08), in the downloader's language. JSON stays codes. */
export interface LeaveReportLabels {
  readonly sheets: Readonly<Record<LeaveReportView, string>>;
  /** The file name prefix, before the company code and the period. */
  readonly files: Readonly<Record<LeaveReportView, string>>;
  readonly columns: {
    readonly balances: Readonly<Record<BalanceColumn, string>>;
    readonly requests: Readonly<Record<RequestColumn, string>>;
    readonly ledger: Readonly<Record<LedgerColumn, string>>;
  };
  readonly employmentTypes: Readonly<Record<EmploymentType, string>>;
  /** The status cell of the "Saldo" view; an ended employment shows its final balance. */
  readonly active: string;
  readonly ended: string;
  readonly statuses: Readonly<Record<LeaveRequestStatus, string>>;
  readonly origins: Readonly<Record<'self' | 'hr', string>>;
  readonly halfDays: Readonly<Record<HalfDayPart, string>>;
  readonly cancelKinds: Readonly<Record<LeaveCancelKind, string>>;
  readonly entryTypes: Readonly<Record<LedgerEntryType, string>>;
  readonly reasons: Readonly<Record<LedgerReasonCode, string>>;
  /** The creator of a row written by a job. */
  readonly system: string;
}

export const LEAVE_REPORT_LABELS: Readonly<Record<Locale, LeaveReportLabels>> = {
  id: {
    sheets: { balances: 'Saldo', requests: 'Pengajuan', ledger: 'Mutasi' },
    files: { balances: 'cuti-saldo', requests: 'cuti-pengajuan', ledger: 'cuti-mutasi' },
    columns: {
      balances: {
        employeeNo: 'No. pegawai',
        fullName: 'Nama',
        department: 'Departemen',
        workLocation: 'Lokasi kerja',
        employmentType: 'Jenis kepegawaian',
        status: 'Status',
        leaveType: 'Jenis cuti',
        periodStart: 'Tahun cuti mulai',
        periodEnd: 'Tahun cuti berakhir',
        entitled: 'Hak',
        carriedIn: 'Terbawa',
        used: 'Terpakai',
        scheduled: 'Terjadwal',
        pending: 'Menunggu',
        adjusted: 'Penyesuaian',
        expired: 'Hangus',
        balance: 'Saldo',
        available: 'Tersedia',
      },
      requests: {
        employeeNo: 'No. pegawai',
        fullName: 'Nama',
        department: 'Departemen',
        leaveType: 'Jenis cuti',
        startDate: 'Mulai',
        endDate: 'Selesai',
        halfDay: 'Setengah hari',
        days: 'Jumlah hari',
        status: 'Status',
        origin: 'Asal',
        submittedOn: 'Diajukan',
        decidedOn: 'Diputuskan',
        cancelKind: 'Jenis pembatalan',
      },
      ledger: {
        effectiveDate: 'Tanggal',
        employeeNo: 'No. pegawai',
        fullName: 'Nama',
        department: 'Departemen',
        leaveType: 'Jenis cuti',
        periodStart: 'Tahun cuti',
        entryType: 'Jenis mutasi',
        description: 'Keterangan',
        days: 'Hari',
        expiresOn: 'Berlaku s.d.',
        reason: 'Alasan',
        createdBy: 'Dicatat oleh',
      },
    },
    employmentTypes: {
      permanent: 'Tetap',
      contract: 'Kontrak',
      probation: 'Percobaan',
      intern: 'Magang',
      freelance: 'Lepas',
    },
    active: 'Aktif',
    ended: 'Berakhir (saldo akhir)',
    statuses: {
      pending: 'Menunggu',
      approved: 'Disetujui',
      rejected: 'Ditolak',
      cancelled: 'Dibatalkan',
    },
    origins: { self: 'Pengajuan pegawai', hr: 'Dicatat oleh HR' },
    halfDays: { first_half: 'Pagi', second_half: 'Siang' },
    cancelKinds: {
      withdrawn: 'Ditarik pegawai',
      cancellation_approved: 'Pembatalan disetujui',
      hr: 'Dibatalkan HR',
      employment_ended: 'Kepegawaian berakhir',
      no_days_left: 'Tidak ada hari tersisa',
    },
    entryTypes: {
      grant: 'Hak cuti',
      accrual: 'Akrual',
      usage: 'Pemakaian',
      adjustment: 'Penyesuaian',
      carry_over: 'Sisa dibawa',
      expiry: 'Hangus',
      reversal: 'Pengembalian',
    },
    reasons: {
      opening_balance: 'Saldo awal',
      correction: 'Koreksi',
      extra_grant: 'Hak tambahan',
      payout: 'Penggantian hak',
      other: 'Lainnya',
      approval: 'Persetujuan',
      cancellation: 'Pembatalan',
      recount: 'Penghitungan ulang',
      employment_ended: 'Kepegawaian berakhir',
      hr: 'HR',
    },
    system: 'Sistem',
  },
  en: {
    sheets: { balances: 'Balances', requests: 'Requests', ledger: 'Ledger' },
    files: { balances: 'leave-balances', requests: 'leave-requests', ledger: 'leave-ledger' },
    columns: {
      balances: {
        employeeNo: 'Employee no.',
        fullName: 'Name',
        department: 'Department',
        workLocation: 'Work location',
        employmentType: 'Employment type',
        status: 'Status',
        leaveType: 'Leave type',
        periodStart: 'Leave year start',
        periodEnd: 'Leave year end',
        entitled: 'Entitled',
        carriedIn: 'Carried in',
        used: 'Used',
        scheduled: 'Scheduled',
        pending: 'Pending',
        adjusted: 'Adjusted',
        expired: 'Expired',
        balance: 'Balance',
        available: 'Available',
      },
      requests: {
        employeeNo: 'Employee no.',
        fullName: 'Name',
        department: 'Department',
        leaveType: 'Leave type',
        startDate: 'Start',
        endDate: 'End',
        halfDay: 'Half day',
        days: 'Days',
        status: 'Status',
        origin: 'Origin',
        submittedOn: 'Submitted',
        decidedOn: 'Decided',
        cancelKind: 'Cancellation',
      },
      ledger: {
        effectiveDate: 'Date',
        employeeNo: 'Employee no.',
        fullName: 'Name',
        department: 'Department',
        leaveType: 'Leave type',
        periodStart: 'Leave year',
        entryType: 'Entry type',
        description: 'Description',
        days: 'Days',
        expiresOn: 'Valid until',
        reason: 'Reason',
        createdBy: 'Recorded by',
      },
    },
    employmentTypes: {
      permanent: 'Permanent',
      contract: 'Contract',
      probation: 'Probation',
      intern: 'Intern',
      freelance: 'Freelance',
    },
    active: 'Active',
    ended: 'Ended (final balance)',
    statuses: {
      pending: 'Pending',
      approved: 'Approved',
      rejected: 'Rejected',
      cancelled: 'Cancelled',
    },
    origins: { self: 'Employee request', hr: 'Recorded by HR' },
    halfDays: { first_half: 'Morning', second_half: 'Afternoon' },
    cancelKinds: {
      withdrawn: 'Withdrawn',
      cancellation_approved: 'Cancellation approved',
      hr: 'Cancelled by HR',
      employment_ended: 'Employment ended',
      no_days_left: 'No days left',
    },
    entryTypes: {
      grant: 'Entitlement',
      accrual: 'Accrual',
      usage: 'Usage',
      adjustment: 'Adjustment',
      carry_over: 'Carry-over',
      expiry: 'Expiry',
      reversal: 'Reversal',
    },
    reasons: {
      opening_balance: 'Opening balance',
      correction: 'Correction',
      extra_grant: 'Extra grant',
      payout: 'Payout',
      other: 'Other',
      approval: 'Approval',
      cancellation: 'Cancellation',
      recount: 'Recount',
      employment_ended: 'Employment ended',
      hr: 'HR',
    },
    system: 'System',
  },
};
