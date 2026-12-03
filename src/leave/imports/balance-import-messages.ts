import type {
  BalanceImportColumn,
  BalanceImportRowError,
  BalanceImportRowErrorCode,
  Locale,
} from '../../db/schema';

interface BalanceImportMessages {
  readonly columns: Readonly<Record<BalanceImportColumn, string>>;
  readonly codes: Readonly<Record<BalanceImportRowErrorCode, string>>;
}

/**
 * The text of the opening-balance error report (LEV-08), in the downloader's language, as PPL-04's
 * report. The rows endpoint stays codes-only.
 */
export const BALANCE_IMPORT_MESSAGES = {
  id: {
    columns: {
      nomor_pegawai: 'Nomor pegawai',
      kode_cuti: 'Kode cuti',
      saldo: 'Saldo',
      saldo_terbawa: 'Saldo terbawa',
      terbawa_berlaku_sampai: 'Terbawa berlaku sampai',
      catatan: 'Catatan',
    },
    codes: {
      required: 'Wajib diisi.',
      invalid_length: 'Terlalu panjang (lihat lembar Petunjuk).',
      invalid_number: 'Bukan angka. Gunakan angka seperti 6 atau 2,5.',
      invalid_step: 'Gunakan kelipatan 0,5 hari.',
      out_of_range: 'Di luar batas: saldo dari −365 sampai 365, saldo terbawa dari 0 sampai saldo.',
      invalid_date: 'Tanggal tidak valid. Gunakan sel tanggal, YYYY-MM-DD, atau DD/MM/YYYY.',
      before_start_date: 'Tanggal tidak boleh sebelum tanggal mulai cuti perusahaan.',
      duplicate_in_file: 'Pegawai dan kode cuti yang sama muncul lebih dari sekali di file ini.',
      employee_not_found: 'Tidak ada pegawai aktif dengan nomor ini.',
      leave_type_not_found: 'Tidak ada jenis cuti aktif dengan kode ini.',
      leave_type_not_tracked: 'Jenis cuti ini tidak memakai saldo.',
      opening_balance_exists: 'Saldo awal pegawai ini untuk jenis cuti ini sudah tercatat.',
      not_imported: 'Baris ini tidak dapat diimpor.',
    },
  },
  en: {
    columns: {
      nomor_pegawai: 'Employee number',
      kode_cuti: 'Leave type code',
      saldo: 'Balance',
      saldo_terbawa: 'Carried balance',
      terbawa_berlaku_sampai: 'Carried valid until',
      catatan: 'Note',
    },
    codes: {
      required: 'Required.',
      invalid_length: 'Too long (see the Petunjuk sheet).',
      invalid_number: 'Not a number. Use a number such as 6 or 2.5.',
      invalid_step: 'Use steps of 0.5 days.',
      out_of_range:
        'Out of range: the balance from −365 to 365, the carried balance from 0 to the balance.',
      invalid_date: 'Not a valid date. Use a date cell, YYYY-MM-DD or DD/MM/YYYY.',
      before_start_date: 'The date cannot be before the company’s leave start date.',
      duplicate_in_file:
        'The same employee and leave type code appear more than once in this file.',
      employee_not_found: 'No active employee has this number.',
      leave_type_not_found: 'No active leave type has this code.',
      leave_type_not_tracked: 'This leave type has no balance.',
      opening_balance_exists: 'This employee already has an opening balance of this leave type.',
      not_imported: 'This row could not be imported.',
    },
  },
} as const satisfies Record<Locale, BalanceImportMessages>;

/** A row's errors for the report's `kesalahan` cell: `<column>: <message>`, joined by `; `. */
export function describeBalanceRowErrors(
  errors: readonly BalanceImportRowError[],
  locale: Locale,
): string {
  const messages = BALANCE_IMPORT_MESSAGES[locale];
  return errors
    .map((error) => `${messages.columns[error.field]}: ${messages.codes[error.code]}`)
    .join('; ');
}
