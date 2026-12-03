import type { EmploymentType, LeaveCategory, LeaveColor } from '../../db/schema';
import { DEFAULT_POLICY, type LeavePolicy } from '../policies/policy-rules';

/**
 * The statutory leave type templates (LEV-01), copied into each company and marked "Belum
 * diverifikasi" until HR confirms them. A template changed later is never pushed to companies'
 * copies. Legal basis as of 2026-12-03: UU 27/2026 unless stated (leave.md, "Legal basis").
 */
export interface LeaveTypeTemplate {
  readonly code: string;
  readonly name: string;
  readonly category: LeaveCategory;
  readonly color: LeaveColor;
  readonly paid: boolean;
  readonly description: string;
  readonly legalBasis: string;
  readonly policy: LeavePolicy;
}

const STAFF: EmploymentType[] = ['permanent', 'contract', 'probation'];

function template(
  value: Omit<LeaveTypeTemplate, 'policy'> & { policy: Partial<LeavePolicy> },
): LeaveTypeTemplate {
  return { ...value, policy: { ...DEFAULT_POLICY, ...value.policy } };
}

export const LEAVE_TYPE_TEMPLATES: readonly LeaveTypeTemplate[] = [
  template({
    code: 'ANNUAL',
    name: 'Cuti tahunan',
    category: 'annual',
    color: 'blue',
    paid: true,
    description:
      'Sesuai UU 27/2026 Pasal 118: 12 hari kerja setahun setelah 12 bulan bekerja, dibayar penuh. Cuti bersama tidak memotong cuti tahunan.',
    legalBasis:
      'UU 27/2026 Pasal 118(5),(6),(7), 123(1). Sebelumnya UU 13/2003 Pasal 79 jo. UU 6/2023 Pasal 81 angka 25; PP 35/2021',
    policy: {
      tracksBalance: true,
      accrualMethod: 'upfront',
      entitlementDays: 12,
      eligibilityMonths: 12,
      firstYearProration: true,
      carryOverMaxDays: 6,
      carryOverExpiryMonths: 6,
      allowHalfDay: true,
      minNoticeDays: 3,
      attachmentMode: 'none',
      eligibleEmploymentTypes: STAFF,
    },
  }),
  template({
    code: 'SICK',
    name: 'Sakit',
    category: 'sick',
    color: 'red',
    paid: true,
    description:
      'Sesuai UU 27/2026 Pasal 149: pekerja yang sakit tetap dibayar. Surat dokter diperlukan untuk sakit 2 hari atau lebih.',
    legalBasis: 'UU 27/2026 Pasal 149(2)(a),(3),(5). Sebelumnya UU 13/2003 Pasal 93(2)(a),(3)',
    policy: {
      allowHalfDay: true,
      maxBackdateDays: 14,
      attachmentMode: 'optional',
      attachmentRequiredFromDays: 2,
    },
  }),
  template({
    code: 'MENSTRUAL',
    name: 'Cuti haid',
    category: 'menstrual',
    color: 'pink',
    paid: true,
    description:
      'Sesuai UU 27/2026 Pasal 120: pekerja perempuan yang merasakan sakit saat haid tidak wajib bekerja hingga 2 hari, dibayar.',
    legalBasis: 'UU 27/2026 Pasal 120, 149(2)(b). Sebelumnya UU 13/2003 Pasal 81',
    policy: {
      maxDaysPerRequest: 2,
      periodLimitDays: 2,
      periodLimitUnit: 'month',
      maxBackdateDays: 3,
      attachmentMode: 'none',
      eligibleGender: 'female',
    },
  }),
  template({
    code: 'MATERNITY',
    name: 'Cuti melahirkan',
    category: 'maternity',
    color: 'pink',
    paid: true,
    description:
      'Sesuai UU 27/2026 Pasal 121 dan UU 4/2024: paling sedikit 3 bulan, dengan surat dokter atau bidan yang menyebut perkiraan tanggal lahir.',
    legalBasis:
      'UU 27/2026 Pasal 121(1),(2), 123(2); UU 4/2024 Pasal 4(3)(a). Sebelumnya UU 13/2003 Pasal 82(1)',
    policy: {
      counting: 'calendar_days',
      maxDaysPerRequest: 92,
      maxBackdateDays: 7,
      attachmentMode: 'required',
      eligibleGender: 'female',
    },
  }),
  template({
    code: 'MATERNITY_EXT',
    name: 'Perpanjangan cuti melahirkan',
    category: 'maternity',
    color: 'pink',
    paid: true,
    description:
      'Sesuai UU 27/2026 Pasal 121 dan UU 4/2024: hingga 3 bulan tambahan dengan surat dokter untuk kondisi khusus. Bulan ke-4 dibayar penuh, bulan ke-5 dan ke-6 dibayar 75%.',
    legalBasis: 'UU 27/2026 Pasal 121(2),(3), 123(3); UU 4/2024 Pasal 4(3)(a), 5',
    policy: {
      counting: 'calendar_days',
      maxDaysPerRequest: 92,
      maxBackdateDays: 7,
      attachmentMode: 'required',
      eligibleGender: 'female',
    },
  }),
  template({
    code: 'MISCARRIAGE',
    name: 'Istirahat keguguran',
    category: 'miscarriage',
    color: 'pink',
    paid: true,
    description:
      'Sesuai UU 27/2026 Pasal 121: istirahat 1,5 bulan atau sesuai surat dokter, dokter kandungan, atau bidan, dibayar penuh.',
    legalBasis:
      'UU 27/2026 Pasal 121(4), 123(2); UU 4/2024 Pasal 4(3)(b). Sebelumnya UU 13/2003 Pasal 82(2)',
    policy: {
      counting: 'calendar_days',
      maxBackdateDays: 14,
      attachmentMode: 'required',
      eligibleGender: 'female',
    },
  }),
  template({
    code: 'PATERNITY',
    name: 'Pendampingan istri melahirkan',
    category: 'paternity',
    color: 'purple',
    paid: true,
    description:
      'Sesuai UU 27/2026 Pasal 124 dan UU 4/2024: 2 hari saat istri melahirkan, ditambah hingga 3 hari.',
    legalBasis:
      'UU 27/2026 Pasal 124(1), 149(2)(c),(4); UU 4/2024 Pasal 6(2)(a). Sebelumnya UU 13/2003 Pasal 93(4)(e)',
    policy: {
      maxDaysPerRequest: 5,
      maxBackdateDays: 7,
      attachmentMode: 'optional',
      eligibleGender: 'male',
    },
  }),
  template({
    code: 'SPOUSE_MISCARRIAGE',
    name: 'Pendampingan istri keguguran',
    category: 'paternity',
    color: 'purple',
    paid: true,
    description: 'Sesuai UU 27/2026 Pasal 124 dan UU 4/2024: 2 hari saat istri keguguran, dibayar.',
    legalBasis: 'UU 27/2026 Pasal 124(2), 149(4); UU 4/2024 Pasal 6(2)(b)',
    policy: {
      maxDaysPerRequest: 2,
      maxBackdateDays: 7,
      attachmentMode: 'optional',
      eligibleGender: 'male',
    },
  }),
  template({
    code: 'MARRIAGE',
    name: 'Menikah',
    category: 'special',
    color: 'purple',
    paid: true,
    description: 'Sesuai UU 27/2026 Pasal 149: menikah, dibayar 3 hari.',
    legalBasis: 'UU 27/2026 Pasal 149(2)(c),(4). Sebelumnya UU 13/2003 Pasal 93(4)(a)',
    policy: { maxDaysPerRequest: 3, minNoticeDays: 7, attachmentMode: 'optional' },
  }),
  template({
    code: 'CHILD_MARRIAGE',
    name: 'Menikahkan anak',
    category: 'special',
    color: 'purple',
    paid: true,
    description: 'Sesuai UU 27/2026 Pasal 149: menikahkan anak, dibayar 2 hari.',
    legalBasis: 'UU 27/2026 Pasal 149(4). Sebelumnya UU 13/2003 Pasal 93(4)(b)',
    policy: { maxDaysPerRequest: 2, minNoticeDays: 7, attachmentMode: 'optional' },
  }),
  template({
    code: 'CHILD_RITE',
    name: 'Khitanan atau baptis anak',
    category: 'special',
    color: 'purple',
    paid: true,
    description: 'Sesuai UU 27/2026 Pasal 149: mengkhitankan atau membaptis anak, dibayar 2 hari.',
    legalBasis: 'UU 27/2026 Pasal 149(4). Sebelumnya UU 13/2003 Pasal 93(4)(c),(d)',
    // The spec table says 3 days of notice and 3 of backdating, but LEV-02 allows only one of the
    // two: a planned event gets notice.
    policy: { maxDaysPerRequest: 2, minNoticeDays: 3, attachmentMode: 'optional' },
  }),
  template({
    code: 'BEREAVEMENT',
    name: 'Duka: suami/istri, orang tua, mertua, anak atau menantu',
    category: 'special',
    color: 'purple',
    paid: true,
    description:
      'Sesuai UU 27/2026 Pasal 149: suami/istri, orang tua, mertua, anak, atau menantu meninggal dunia, dibayar 2 hari.',
    legalBasis: 'UU 27/2026 Pasal 149(4). Sebelumnya UU 13/2003 Pasal 93(4)(f)',
    policy: { maxDaysPerRequest: 2, maxBackdateDays: 7, attachmentMode: 'optional' },
  }),
  template({
    code: 'BEREAVEMENT_HOUSEHOLD',
    name: 'Duka: anggota keluarga serumah',
    category: 'special',
    color: 'purple',
    paid: true,
    description:
      'Sesuai UU 27/2026 Pasal 149: anggota keluarga dalam satu rumah meninggal dunia, dibayar 1 hari.',
    legalBasis: 'UU 27/2026 Pasal 149(4). Sebelumnya UU 13/2003 Pasal 93(4)(g)',
    policy: { maxDaysPerRequest: 1, maxBackdateDays: 7, attachmentMode: 'optional' },
  }),
  template({
    code: 'LONG_REST',
    name: 'Istirahat panjang',
    category: 'long_rest',
    color: 'teal',
    paid: true,
    description:
      'Sesuai UU 27/2026 Pasal 118: 30 hari setiap 5 tahun masa kerja, dibayar penuh. Yang mengambilnya tidak berhak atas cuti tahunan pada tahun itu.',
    legalBasis:
      'UU 27/2026 Pasal 118(2)(c),(3),(4). Sebelumnya opsional: UU 13/2003 Pasal 79(5); PP 35/2021 Pasal 35; MK 168/PUU-XXI/2023',
    policy: {
      counting: 'calendar_days',
      tracksBalance: true,
      accrualMethod: 'milestone',
      entitlementDays: 30,
      milestoneYears: 5,
      carryOverMaxDays: null,
      carryOverExpiryMonths: 12,
      maxDaysPerRequest: 30,
      minNoticeDays: 30,
      attachmentMode: 'none',
      eligibleEmploymentTypes: STAFF,
    },
  }),
  template({
    code: 'PILGRIMAGE',
    name: 'Ibadah haji',
    category: 'religious',
    color: 'green',
    paid: true,
    description:
      'Sesuai UU 27/2026 Pasal 119: kesempatan menjalankan ibadah, dibayar. Panjangnya kebijakan perusahaan: hingga 50 hari, sekali selama bekerja.',
    legalBasis: 'UU 27/2026 Pasal 119, 149(2)(e). Panjangnya kebijakan perusahaan',
    policy: {
      counting: 'calendar_days',
      maxDaysPerRequest: 50,
      periodLimitDays: 50,
      periodLimitUnit: 'employment',
      minNoticeDays: 30,
      attachmentMode: 'required',
    },
  }),
  template({
    code: 'STATE_DUTY',
    name: 'Kewajiban terhadap negara',
    category: 'other',
    color: 'amber',
    paid: true,
    description:
      'Sesuai UU 27/2026 Pasal 149: menjalankan kewajiban terhadap negara, dibayar. Lampirkan surat panggilan.',
    legalBasis: 'UU 27/2026 Pasal 149(2)(d). Sebelumnya UU 13/2003 Pasal 93(2)(d)',
    policy: { allowHalfDay: true, maxBackdateDays: 7, attachmentMode: 'required' },
  }),
  template({
    code: 'UNPAID',
    name: 'Cuti di luar tanggungan',
    category: 'unpaid',
    color: 'gray',
    paid: false,
    description:
      'Kebijakan perusahaan. Sesuai UU 27/2026 Pasal 149 ayat 1: tidak bekerja, tidak dibayar.',
    legalBasis: 'Kebijakan perusahaan; UU 27/2026 Pasal 149(1)',
    policy: {
      allowHalfDay: true,
      minNoticeDays: 7,
      attachmentMode: 'optional',
      eligibleEmploymentTypes: STAFF,
    },
  }),
];

export function templateByCode(code: string): LeaveTypeTemplate | undefined {
  return LEAVE_TYPE_TEMPLATES.find((item) => item.code === code);
}
