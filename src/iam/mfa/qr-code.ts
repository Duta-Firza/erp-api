import qrcode from 'qrcode-generator';

/**
 * Draws the `otpauth://` URI as a QR code (OPS-05, ADR 0016) with `qrcode-generator` and returns it
 * as a `data:image/svg+xml;base64,…` URL for an `<img>`. Error correction `M`, the version chosen
 * automatically, a scalable SVG with a quiet zone of four modules.
 */
export function qrCodeSvgDataUrl(text: string): string {
  const code = qrcode(0, 'M');
  code.addData(text, 'Byte');
  code.make();
  const svg = code.createSvgTag({ cellSize: 4, margin: 16, scalable: true });
  return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
}
