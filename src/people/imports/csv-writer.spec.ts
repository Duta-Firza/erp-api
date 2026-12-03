import { describe, expect, it } from 'vitest';
import { csvField, escapeFormula, toCsv, UTF8_BOM } from './csv-writer';

describe('escapeFormula (PPL-04)', () => {
  it.each([
    ['=SUM(A1:A2)', "'=SUM(A1:A2)"],
    ['@cmd', "'@cmd"],
    ['\tTab', "'\tTab"],
    ['\rCR', "'\rCR"],
    ['+cmd', "'+cmd"],
    ['-cmd', "'-cmd"],
    ['+', "'+"],
    ['-', "'-"],
  ])('neutralizes %j', (input, expected) => {
    expect(escapeFormula(input)).toBe(expected);
  });

  it.each(['+6281234567890', '-5', 'Andi', 'a=b', '', '2026-01-05'])('keeps %j', (input) => {
    expect(escapeFormula(input)).toBe(input);
  });
});

describe('toCsv', () => {
  it('quotes when needed and starts with a BOM', () => {
    expect(csvField('a,b')).toBe('"a,b"');
    expect(csvField('say "hi"')).toBe('"say ""hi"""');
    expect(csvField('two\nlines')).toBe('"two\nlines"');
    expect(
      toCsv([
        ['email', 'kesalahan'],
        ['x@y.z', '=1+1'],
      ]),
    ).toBe(`${UTF8_BOM}email,kesalahan\r\nx@y.z,'=1+1\r\n`);
  });
});
