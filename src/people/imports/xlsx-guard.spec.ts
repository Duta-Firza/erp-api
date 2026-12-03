import { describe, expect, it } from 'vitest';
import { buildZip, zipBomb } from '../../../test/support/zip';
import { assertSafeWorkbook, XlsxGuardError } from './xlsx-guard';

const workbook = [
  { name: '[Content_Types].xml', data: Buffer.from('<Types/>') },
  { name: 'xl/workbook.xml', data: Buffer.from('<workbook/>') },
];

function problemOf(zip: Buffer, limit?: number): string | null {
  try {
    assertSafeWorkbook(zip, limit);
    return null;
  } catch (error) {
    if (error instanceof XlsxGuardError) {
      return error.problem;
    }
    throw error;
  }
}

describe('assertSafeWorkbook (PPL-04)', () => {
  it('accepts a small workbook, deflated or stored', () => {
    expect(problemOf(buildZip(workbook))).toBeNull();
    expect(problemOf(buildZip(workbook.map((entry) => ({ ...entry, method: 0 as const }))))).toBe(
      null,
    );
  });

  it('rejects a ZIP bomb by inflating with a hard limit', () => {
    const bomb = zipBomb(200 * 1024 * 1024);
    expect(bomb.length).toBeLessThan(5 * 1024 * 1024);
    expect(problemOf(bomb)).toBe('too_large_unpacked');
  });

  it('counts the real size, not the declared one', () => {
    const lying = buildZip([
      ...workbook,
      { name: 'xl/worksheets/sheet1.xml', data: Buffer.alloc(2 * 1024 * 1024), declaredSize: 10 },
    ]);
    expect(problemOf(lying, 1024 * 1024)).toBe('too_large_unpacked');
    expect(problemOf(lying)).toBe('size_mismatch');
  });

  it('rejects the total over the budget even when each entry is small', () => {
    const many = buildZip([
      ...workbook,
      ...Array.from({ length: 5 }, (_, index) => ({
        name: `xl/media/${index}.bin`,
        data: Buffer.alloc(300_000),
      })),
    ]);
    expect(problemOf(many, 1_000_000)).toBe('too_large_unpacked');
  });

  it('rejects a ZIP that is not a workbook', () => {
    expect(problemOf(buildZip([{ name: 'word/document.xml', data: Buffer.from('<w/>') }]))).toBe(
      'not_a_workbook',
    );
  });

  it('rejects other files and broken archives', () => {
    expect(problemOf(Buffer.from('email,nama_lengkap\n'))).toBe('not_a_zip');
    expect(problemOf(buildZip(workbook).subarray(0, 40))).toBe('not_a_zip');
    expect(problemOf(Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.alloc(40)]))).toBe(
      'not_a_zip',
    );
  });

  it('rejects too many entries', () => {
    const crowded = buildZip(
      Array.from({ length: 201 }, (_, index) => ({ name: `f${index}`, data: Buffer.from('x') })),
    );
    expect(problemOf(crowded)).toBe('too_many_entries');
  });
});
