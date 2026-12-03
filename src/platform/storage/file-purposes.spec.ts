import { describe, expect, it } from 'vitest';
import {
  contentDisposition,
  contentMatches,
  FILE_PURPOSE_RULES,
  fileKey,
  isCsvText,
  sniffMimeType,
  tmpKey,
  uploadProblem,
  XLSX_MIME_TYPE,
} from './file-purposes';

const MB = 1024 * 1024;
const bytes = (...values: number[]) => Uint8Array.from(values);

describe('purpose limits (PLT-02)', () => {
  it('allows PNG, JPEG and WebP images up to 2 MB for logos and avatars', () => {
    for (const purpose of ['group_logo', 'company_logo', 'avatar'] as const) {
      for (const type of ['image/png', 'image/jpeg', 'image/webp']) {
        expect(uploadProblem(purpose, type, 2 * MB)).toBeNull();
      }
      expect(uploadProblem(purpose, 'image/png', 2 * MB + 1)).toBe('FILE_TOO_LARGE');
      expect(uploadProblem(purpose, 'application/pdf', 1000)).toBe('FILE_TYPE_NOT_ALLOWED');
      expect(uploadProblem(purpose, 'image/svg+xml', 1000)).toBe('FILE_TYPE_NOT_ALLOWED');
    }
  });

  it('allows PDF, PNG and JPEG attachments up to 10 MB', () => {
    expect(uploadProblem('attachment', 'application/pdf', 10 * MB)).toBeNull();
    expect(uploadProblem('attachment', 'image/jpeg', 10 * MB + 1)).toBe('FILE_TOO_LARGE');
    expect(uploadProblem('attachment', 'image/webp', 1000)).toBe('FILE_TYPE_NOT_ALLOWED');
    expect(FILE_PURPOSE_RULES.attachment.scope).toBe('company');
    expect(FILE_PURPOSE_RULES.group_logo.scope).toBe('shared');
  });
});

describe('magic-number sniffing', () => {
  it('recognizes PNG, JPEG, WebP and PDF', () => {
    expect(sniffMimeType(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0))).toBe(
      'image/png',
    );
    expect(sniffMimeType(bytes(0xff, 0xd8, 0xff, 0xe0))).toBe('image/jpeg');
    expect(sniffMimeType(bytes(0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50))).toBe(
      'image/webp',
    );
    expect(sniffMimeType(new TextEncoder().encode('%PDF-1.7\n'))).toBe('application/pdf');
  });

  it('refuses anything else', () => {
    expect(sniffMimeType(new TextEncoder().encode('<svg xmlns='))).toBeNull();
    expect(sniffMimeType(bytes(0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x41, 0x56, 0x49, 0x20))).toBe(
      null,
    );
    expect(sniffMimeType(bytes())).toBeNull();
  });
});

describe('object keys', () => {
  it('never contain the file name', () => {
    expect(tmpKey('u-1')).toBe('tmp/u-1');
    expect(fileKey({ id: 'f-1', purpose: 'group_logo', companyId: null })).toBe(
      'shared/group_logo/f-1',
    );
    expect(fileKey({ id: 'f-2', purpose: 'attachment', companyId: 'c-1' })).toBe(
      'company/c-1/attachment/f-2',
    );
  });

  it('puts the original name in Content-Disposition safely', () => {
    expect(contentDisposition('attachment', 'Surat "cuti" Ayu.pdf')).toBe(
      `attachment; filename="Surat _cuti_ Ayu.pdf"; filename*=UTF-8''Surat%20%22cuti%22%20Ayu.pdf`,
    );
    expect(contentDisposition('inline', 'logo é.png')).toBe(
      `inline; filename="logo _.png"; filename*=UTF-8''logo%20%C3%A9.png`,
    );
  });
});

describe('import spreadsheets (PPL-04)', () => {
  const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

  it('accepts XLSX and CSV up to 5 MB for the company', () => {
    expect(uploadProblem('import', XLSX, 5 * 1024 * 1024)).toBeNull();
    expect(uploadProblem('import', 'text/csv', 1)).toBeNull();
    expect(uploadProblem('import', 'text/csv', 5 * 1024 * 1024 + 1)).toBe('FILE_TOO_LARGE');
    expect(uploadProblem('import', 'application/pdf', 10)).toBe('FILE_TYPE_NOT_ALLOWED');
    expect(uploadProblem('attachment', XLSX, 10)).toBe('FILE_TYPE_NOT_ALLOWED');
    expect(FILE_PURPOSE_RULES.import.scope).toBe('company');
    expect(XLSX_MIME_TYPE).toBe(XLSX);
  });

  it('sees an XLSX by the ZIP signature, and checks CSV as UTF-8 without NUL bytes', () => {
    expect(contentMatches(XLSX, bytes(0x50, 0x4b, 0x03, 0x04, 0x14, 0))).toBe(true);
    expect(contentMatches(XLSX, new TextEncoder().encode('%PDF-1.7'))).toBe(false);
    expect(isCsvText(new TextEncoder().encode('\uFEFFemail,nama\r\nä@b.c,Ä\r\n'))).toBe(true);
    expect(isCsvText(bytes(0x61, 0x00, 0x62))).toBe(false);
    expect(isCsvText(bytes(0xff, 0xfe, 0x61))).toBe(false);
    expect(isCsvText(bytes())).toBe(false);
    expect(contentMatches('text/csv', new TextEncoder().encode('a,b'))).toBe(true);
    expect(contentMatches('image/png', new TextEncoder().encode('a,b'))).toBe(false);
  });
});
