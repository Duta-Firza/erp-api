import type {
  AttendanceDayFlag,
  AttendanceDayStatus,
  AttendanceEventSource,
  AttendanceLeavePortion,
  ClockEventKind,
  EmploymentType,
  Locale,
  WorkArrangement,
} from '../../db/schema';
import type { ReportView } from './report-rules';

export const RECAP_COLUMNS = [
  'employeeNo',
  'fullName',
  'department',
  'workLocation',
  'employmentType',
  'workArrangement',
  'expectedDays',
  'presentDays',
  'lateDays',
  'lateMinutes',
  'earlyOutDays',
  'earlyOutMinutes',
  'shortDays',
  'shortMinutes',
  'absentDays',
  'incompleteDays',
  'holidayDays',
  'onLeaveDays',
  'workedHours',
  'correctedDays',
  'outsideLocationEvents',
  'offlineEvents',
  'lowAccuracyEvents',
] as const;

export const DAILY_COLUMNS = [
  'employeeNo',
  'fullName',
  'department',
  'date',
  'status',
  'leave',
  'schedule',
  'firstIn',
  'firstInPlace',
  'lastOut',
  'lastOutPlace',
  'presenceMinutes',
  'workedMinutes',
  'lateMinutes',
  'earlyOutMinutes',
  'shortMinutes',
  'flags',
] as const;

export const EVENT_COLUMNS = [
  'employeeNo',
  'fullName',
  'department',
  'date',
  'time',
  'timezone',
  'kind',
  'source',
  'nearestLocation',
  'withinLocation',
  'distanceM',
  'address',
  'accuracyM',
  'latitude',
  'longitude',
  'flags',
  'note',
  'device',
  'voided',
] as const;

export type RecapColumn = (typeof RECAP_COLUMNS)[number];
export type DailyColumn = (typeof DAILY_COLUMNS)[number];
export type EventColumn = (typeof EVENT_COLUMNS)[number];

/** The text of the exports (ATT-10), in the downloader's language. The JSON views stay codes. */
export interface ReportLabels {
  readonly sheets: Readonly<Record<ReportView, string>>;
  /** The file name prefix, before the company code and the period. */
  readonly files: Readonly<Record<ReportView, string>>;
  readonly columns: {
    readonly recap: Readonly<Record<RecapColumn, string>>;
    readonly daily: Readonly<Record<DailyColumn, string>>;
    readonly events: Readonly<Record<EventColumn, string>>;
  };
  readonly statuses: Readonly<Record<AttendanceDayStatus, string>>;
  readonly kinds: Readonly<Record<ClockEventKind, string>>;
  readonly sources: Readonly<Record<AttendanceEventSource, string>>;
  readonly flags: Readonly<Record<AttendanceDayFlag, string>>;
  /** ATT-13: the daily view's leave cell, from the type name and the portion. */
  readonly leave: (leaveTypeName: string, portion: AttendanceLeavePortion) => string;
  readonly employmentTypes: Readonly<Record<EmploymentType, string>>;
  readonly workArrangements: Readonly<Record<WorkArrangement, string>>;
  readonly yes: string;
  readonly no: string;
  /** The schedule of a non-working day. */
  readonly dayOff: string;
  readonly flexible: (requiredMinutes: number) => string;
  /** A place outside every location, without an address. */
  readonly distanceFrom: (meters: number, location: string) => string;
}

function hoursAndMinutes(minutes: number, hour: string, minute: string): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} ${hour}` : `${hours} ${hour} ${rest} ${minute}`;
}

export const REPORT_LABELS: Readonly<Record<Locale, ReportLabels>> = {
  id: {
    sheets: { recap: 'Rekap', daily: 'Harian', events: 'Kejadian' },
    files: { recap: 'absensi-rekap', daily: 'absensi-harian', events: 'absensi-kejadian' },
    columns: {
      recap: {
        employeeNo: 'No. pegawai',
        fullName: 'Nama',
        department: 'Departemen',
        workLocation: 'Lokasi kerja',
        employmentType: 'Jenis kepegawaian',
        workArrangement: 'Pengaturan kerja',
        expectedDays: 'Hari kerja',
        presentDays: 'Hadir',
        lateDays: 'Terlambat (hari)',
        lateMinutes: 'Terlambat (menit)',
        earlyOutDays: 'Pulang cepat (hari)',
        earlyOutMinutes: 'Pulang cepat (menit)',
        shortDays: 'Kurang jam (hari)',
        shortMinutes: 'Kurang jam (menit)',
        absentDays: 'Tidak hadir',
        incompleteDays: 'Tidak lengkap',
        holidayDays: 'Libur',
        onLeaveDays: 'Cuti',
        workedHours: 'Jam kerja',
        correctedDays: 'Hari dikoreksi',
        outsideLocationEvents: 'Absen di luar lokasi',
        offlineEvents: 'Absen offline',
        lowAccuracyEvents: 'Absen akurasi rendah',
      },
      daily: {
        employeeNo: 'No. pegawai',
        fullName: 'Nama',
        department: 'Departemen',
        date: 'Tanggal',
        status: 'Status',
        leave: 'Cuti',
        schedule: 'Jadwal',
        firstIn: 'Masuk',
        firstInPlace: 'Tempat masuk',
        lastOut: 'Pulang',
        lastOutPlace: 'Tempat pulang',
        presenceMinutes: 'Kehadiran (menit)',
        workedMinutes: 'Jam kerja (menit)',
        lateMinutes: 'Terlambat (menit)',
        earlyOutMinutes: 'Pulang cepat (menit)',
        shortMinutes: 'Kurang jam (menit)',
        flags: 'Tanda',
      },
      events: {
        employeeNo: 'No. pegawai',
        fullName: 'Nama',
        department: 'Departemen',
        date: 'Tanggal absensi',
        time: 'Waktu',
        timezone: 'Zona waktu',
        kind: 'Jenis',
        source: 'Sumber',
        nearestLocation: 'Lokasi terdekat',
        withinLocation: 'Di dalam lokasi',
        distanceM: 'Jarak (m)',
        address: 'Alamat',
        accuracyM: 'Akurasi (m)',
        latitude: 'Lintang',
        longitude: 'Bujur',
        flags: 'Tanda',
        note: 'Catatan',
        device: 'Perangkat',
        voided: 'Dibatalkan lewat koreksi',
      },
    },
    statuses: {
      pending: 'Belum absen',
      open: 'Sedang bekerja',
      present: 'Hadir',
      incomplete: 'Tidak lengkap',
      absent: 'Tidak hadir',
      holiday: 'Hari libur',
      day_off: 'Libur',
      on_leave: 'Cuti',
    },
    kinds: { in: 'Masuk', out: 'Pulang' },
    sources: {
      online: 'Online',
      offline: 'Offline',
      native: 'Aplikasi',
      hr: 'Dicatat oleh HR',
      correction: 'Koreksi',
    },
    flags: {
      outside_location: 'Di luar lokasi',
      low_accuracy: 'Akurasi rendah',
      no_location: 'Tanpa lokasi',
      offline: 'Offline',
      manual: 'Manual',
      correction: 'Koreksi',
      clocked_on_leave: 'Absen saat cuti',
    },
    leave: (name, portion) =>
      portion === 'full'
        ? name
        : `${name} (½ hari, ${portion === 'first_half' ? 'pagi' : 'siang'})`,
    employmentTypes: {
      permanent: 'Tetap',
      contract: 'Kontrak',
      probation: 'Percobaan',
      intern: 'Magang',
      freelance: 'Lepas',
    },
    workArrangements: {
      office: 'Kantor',
      remote: 'Jarak jauh',
      hybrid: 'Hibrida',
      field: 'Lapangan',
    },
    yes: 'Ya',
    no: 'Tidak',
    dayOff: 'Libur',
    flexible: (minutes) => `Fleksibel ${hoursAndMinutes(minutes, 'jam', 'menit')}`,
    distanceFrom: (meters, location) => `${meters} m dari ${location}`,
  },
  en: {
    sheets: { recap: 'Recap', daily: 'Daily', events: 'Events' },
    files: { recap: 'attendance-recap', daily: 'attendance-daily', events: 'attendance-events' },
    columns: {
      recap: {
        employeeNo: 'Employee no.',
        fullName: 'Name',
        department: 'Department',
        workLocation: 'Work location',
        employmentType: 'Employment type',
        workArrangement: 'Work arrangement',
        expectedDays: 'Working days',
        presentDays: 'Present',
        lateDays: 'Late (days)',
        lateMinutes: 'Late (minutes)',
        earlyOutDays: 'Early out (days)',
        earlyOutMinutes: 'Early out (minutes)',
        shortDays: 'Short (days)',
        shortMinutes: 'Short (minutes)',
        absentDays: 'Absent',
        incompleteDays: 'Incomplete',
        holidayDays: 'Holidays',
        onLeaveDays: 'On leave',
        workedHours: 'Worked hours',
        correctedDays: 'Corrected days',
        outsideLocationEvents: 'Events outside location',
        offlineEvents: 'Offline events',
        lowAccuracyEvents: 'Low accuracy events',
      },
      daily: {
        employeeNo: 'Employee no.',
        fullName: 'Name',
        department: 'Department',
        date: 'Date',
        status: 'Status',
        leave: 'Leave',
        schedule: 'Schedule',
        firstIn: 'In',
        firstInPlace: 'In place',
        lastOut: 'Out',
        lastOutPlace: 'Out place',
        presenceMinutes: 'Presence (minutes)',
        workedMinutes: 'Worked (minutes)',
        lateMinutes: 'Late (minutes)',
        earlyOutMinutes: 'Early out (minutes)',
        shortMinutes: 'Short (minutes)',
        flags: 'Flags',
      },
      events: {
        employeeNo: 'Employee no.',
        fullName: 'Name',
        department: 'Department',
        date: 'Attendance date',
        time: 'Time',
        timezone: 'Timezone',
        kind: 'Kind',
        source: 'Source',
        nearestLocation: 'Nearest location',
        withinLocation: 'Within location',
        distanceM: 'Distance (m)',
        address: 'Address',
        accuracyM: 'Accuracy (m)',
        latitude: 'Latitude',
        longitude: 'Longitude',
        flags: 'Flags',
        note: 'Note',
        device: 'Device',
        voided: 'Voided by a correction',
      },
    },
    statuses: {
      pending: 'Not clocked in',
      open: 'Clocked in',
      present: 'Present',
      incomplete: 'Incomplete',
      absent: 'Absent',
      holiday: 'Holiday',
      day_off: 'Day off',
      on_leave: 'On leave',
    },
    kinds: { in: 'In', out: 'Out' },
    sources: {
      online: 'Online',
      offline: 'Offline',
      native: 'App',
      hr: 'Recorded by HR',
      correction: 'Correction',
    },
    flags: {
      outside_location: 'Outside location',
      low_accuracy: 'Low accuracy',
      no_location: 'No location',
      offline: 'Offline',
      manual: 'Manual',
      correction: 'Correction',
      clocked_on_leave: 'Clocked in on leave',
    },
    leave: (name, portion) =>
      portion === 'full'
        ? name
        : `${name} (½ day, ${portion === 'first_half' ? 'morning' : 'afternoon'})`,
    employmentTypes: {
      permanent: 'Permanent',
      contract: 'Contract',
      probation: 'Probation',
      intern: 'Intern',
      freelance: 'Freelance',
    },
    workArrangements: { office: 'Office', remote: 'Remote', hybrid: 'Hybrid', field: 'Field' },
    yes: 'Yes',
    no: 'No',
    dayOff: 'Day off',
    flexible: (minutes) => `Flexible ${hoursAndMinutes(minutes, 'h', 'min')}`,
    distanceFrom: (meters, location) => `${meters} m from ${location}`,
  },
};
