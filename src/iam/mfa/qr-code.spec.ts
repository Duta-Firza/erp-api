import { createHash } from 'node:crypto';
import qrcode from 'qrcode-generator';
import { describe, expect, it } from 'vitest';
import { qrCodeSvgDataUrl } from './qr-code';

const URI =
  'otpauth://totp/BILO:ayu%40example.test?secret=MZXW6YTBOIMZXW6YTBOIMZXW6YTBOIMZ&issuer=BILO&algorithm=SHA1&digits=6&period=30';

/** The dark modules of the SVG path: `M<x>,<y>` moves of one cell each (4 px, quiet zone 16 px). */
function darkModulesOf(svg: string): Set<string> {
  const path = /<path d="([^"]+)"/.exec(svg)?.[1] ?? '';
  const modules = new Set<string>();
  for (const match of path.matchAll(/M(\d+),(\d+)/g)) {
    modules.add(`${(Number(match[2]) - 16) / 4},${(Number(match[1]) - 16) / 4}`);
  }
  return modules;
}

describe('the setup QR code (OPS-05, ADR 0016)', () => {
  it('is a base64 SVG data URL', () => {
    const url = qrCodeSvgDataUrl(URI);
    expect(url.startsWith('data:image/svg+xml;base64,')).toBe(true);
    const svg = Buffer.from(url.slice('data:image/svg+xml;base64,'.length), 'base64').toString();
    expect(svg).toMatch(/^<svg [^>]*viewBox="0 0 \d+ \d+"/);
  });

  it('draws exactly the modules of the encoded URI', () => {
    const svg = Buffer.from(
      qrCodeSvgDataUrl(URI).slice('data:image/svg+xml;base64,'.length),
      'base64',
    ).toString();
    const reference = qrcode(0, 'M');
    reference.addData(URI, 'Byte');
    reference.make();
    const expected = new Set<string>();
    for (let row = 0; row < reference.getModuleCount(); row += 1) {
      for (let col = 0; col < reference.getModuleCount(); col += 1) {
        if (reference.isDark(row, col)) {
          expected.add(`${row},${col}`);
        }
      }
    }
    expect(darkModulesOf(svg)).toEqual(expected);
  });

  it('stays the same image for the same URI (fixed snapshot of the pinned library)', () => {
    const digest = createHash('sha256').update(qrCodeSvgDataUrl(URI)).digest('hex');
    expect(digest).toBe('5818f50d2ab959202f469990329bb7804324540bd5683ceae8c5786d1b7d500c');
  });
});
