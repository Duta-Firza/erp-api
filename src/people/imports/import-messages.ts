import type { ImportColumn, ImportRowError, ImportRowErrorCode, Locale } from '../../db/schema';

interface ImportMessages {
  /** How each column is named for people (the file itself uses the keys). */
  readonly columns: Readonly<Record<ImportColumn, string>>;
  /** What each row error code means, written to follow `<column>: `. */
  readonly codes: Readonly<Record<ImportRowErrorCode, string>>;
}

/**
 * The text of the error report (PPL-04). HR opens the report in a spreadsheet, so the web cannot
 * translate it: the API writes it in the downloader's language. The rows endpoint stays
 * codes-only. Every code needs both languages (the types and a unit test enforce it).
 */
export const IMPORT_MESSAGES = {
  id: {
    columns: {
      email: 'Email',
      nama_lengkap: 'Nama lengkap',
      telepon: 'Telepon',
      nomor_pegawai: 'Nomor pegawai',
      jenis_kepegawaian: 'Jenis kepegawaian',
      pengaturan_kerja: 'Pengaturan kerja',
      kode_departemen: 'Kode departemen',
      kode_jabatan: 'Kode jabatan',
      nomor_pegawai_atasan: 'Nomor pegawai atasan',
      kode_lokasi: 'Kode lokasi',
      tanggal_bergabung: 'Tanggal bergabung',
      tanggal_akhir_kontrak: 'Tanggal akhir kontrak',
    },
    codes: {
      required: 'Wajib diisi.',
      invalid_email: 'Alamat email tidak valid.',
      invalid_length: 'Panjang isian tidak sesuai ketentuan (lihat lembar Petunjuk).',
      invalid_phone: 'Nomor telepon tidak valid. Gunakan format 08… atau +62….',
      invalid_value: 'Nilai tidak dikenal. Gunakan salah satu pilihan di lembar Petunjuk.',
      invalid_date: 'Tanggal tidak valid. Gunakan sel tanggal, YYYY-MM-DD, atau DD/MM/YYYY.',
      duplicate_in_file: 'Nilai yang sama muncul lebih dari sekali di file ini.',
      already_active: 'Orang ini sudah menjadi pegawai aktif di perusahaan ini.',
      employee_no_taken: 'Nomor pegawai ini sudah dipakai oleh pegawai aktif lain.',
      department_not_found: 'Tidak ada departemen dengan kode ini.',
      department_archived: 'Departemen dengan kode ini sudah diarsipkan.',
      position_not_found: 'Tidak ada jabatan dengan kode ini.',
      position_archived: 'Jabatan dengan kode ini sudah diarsipkan.',
      location_not_found: 'Tidak ada lokasi kerja dengan kode ini.',
      location_archived: 'Lokasi kerja dengan kode ini sudah diarsipkan.',
      manager_not_found:
        'Tidak ada pegawai aktif atau baris lain di file ini dengan nomor pegawai tersebut.',
      manager_invalid:
        'Atasan tidak valid: pegawai itu sendiri, atau baris atasan yang tidak dapat diimpor.',
      manager_cycle: 'Atasan membentuk lingkaran pelaporan di dalam file ini.',
      contract_end_date_invalid:
        'Hanya untuk pegawai kontrak, percobaan, dan magang, dan tidak boleh sebelum tanggal bergabung.',
      manager_not_set: 'Pegawai sudah diimpor, tetapi atasannya tidak dapat ditetapkan.',
      not_imported: 'Baris ini tidak dapat diimpor.',
    },
  },
  en: {
    columns: {
      email: 'Email',
      nama_lengkap: 'Full name',
      telepon: 'Phone',
      nomor_pegawai: 'Employee number',
      jenis_kepegawaian: 'Employment type',
      pengaturan_kerja: 'Work arrangement',
      kode_departemen: 'Department code',
      kode_jabatan: 'Position code',
      nomor_pegawai_atasan: 'Manager’s employee number',
      kode_lokasi: 'Work location code',
      tanggal_bergabung: 'Join date',
      tanggal_akhir_kontrak: 'Contract end date',
    },
    codes: {
      required: 'Required.',
      invalid_email: 'Not a valid email address.',
      invalid_length: 'The length is outside the allowed range (see the Petunjuk sheet).',
      invalid_phone: 'Not a valid phone number. Use 08… or +62….',
      invalid_value: 'Unknown value. Use one of the options on the Petunjuk sheet.',
      invalid_date: 'Not a valid date. Use a date cell, YYYY-MM-DD or DD/MM/YYYY.',
      duplicate_in_file: 'The same value appears more than once in this file.',
      already_active: 'This person is already an active employee of this company.',
      employee_no_taken: 'Another active employee already has this number.',
      department_not_found: 'No department has this code.',
      department_archived: 'The department with this code is archived.',
      position_not_found: 'No position has this code.',
      position_archived: 'The position with this code is archived.',
      location_not_found: 'No work location has this code.',
      location_archived: 'The work location with this code is archived.',
      manager_not_found: 'No active employee or other row of this file has this employee number.',
      manager_invalid:
        'Not a valid manager: the employee themselves, or a manager row that cannot be imported.',
      manager_cycle: 'The managers form a reporting cycle within this file.',
      contract_end_date_invalid:
        'Only for contract, probation and intern employments, and not before the join date.',
      manager_not_set: 'The employee was imported, but the manager could not be set.',
      not_imported: 'This row could not be imported.',
    },
  },
} as const satisfies Record<Locale, ImportMessages>;

/** A row's errors for the report's `kesalahan` cell: `<column label>: <message>`, joined by `; `. */
export function describeRowErrors(errors: readonly ImportRowError[], locale: Locale): string {
  const messages = IMPORT_MESSAGES[locale];
  return errors
    .map((error) => `${messages.columns[error.field]}: ${messages.codes[error.code]}`)
    .join('; ');
}
