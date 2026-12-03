import { inflateRawSync } from 'node:zlib';

/** At most this many bytes once every entry of a workbook is unpacked (PPL-04 ZIP-bomb guard). */
export const MAX_UNPACKED_BYTES = 50 * 1024 * 1024;
/** A workbook made by a spreadsheet application has a few dozen entries at most. */
export const MAX_ZIP_ENTRIES = 200;

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
/** The end-of-central-directory record is 22 bytes plus a comment of at most 64 KiB. */
const EOCD_MIN = 22;
const EOCD_MAX_SEARCH = EOCD_MIN + 0xffff;

export type XlsxGuardProblem =
  | 'not_a_zip'
  | 'zip64'
  | 'encrypted'
  | 'too_many_entries'
  | 'unsupported_compression'
  | 'size_mismatch'
  | 'too_large_unpacked'
  | 'not_a_workbook';

export class XlsxGuardError extends Error {
  override readonly name = 'XlsxGuardError';

  constructor(readonly problem: XlsxGuardProblem) {
    super(`Not an acceptable workbook: ${problem}`);
  }
}

interface Entry {
  readonly name: string;
  readonly method: number;
  readonly flags: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localOffset: number;
}

/**
 * Checks an uploaded XLSX before any spreadsheet library unpacks it (PPL-04): it must be a plain
 * ZIP (no ZIP64, no encryption, stored or deflated entries, at most {@link MAX_ZIP_ENTRIES}) whose
 * entries really unpack to at most {@link MAX_UNPACKED_BYTES} in total, checked by inflating each
 * one with a hard output limit (a declared size is never trusted), and it must be a workbook
 * (`[Content_Types].xml` and `xl/workbook.xml`). Throws {@link XlsxGuardError}.
 */
export function assertSafeWorkbook(zip: Buffer, maxUnpackedBytes = MAX_UNPACKED_BYTES): void {
  const entries = centralDirectory(zip);
  let budget = maxUnpackedBytes;
  for (const entry of entries) {
    if ((entry.flags & 0x1) !== 0) {
      throw new XlsxGuardError('encrypted');
    }
    const data = entryData(zip, entry);
    let size: number;
    if (entry.method === 0) {
      size = data.length;
    } else if (entry.method === 8) {
      try {
        size = inflateRawSync(data, { maxOutputLength: Math.max(budget, 1) }).length;
      } catch (error) {
        if (error instanceof RangeError || isBufferTooLarge(error)) {
          throw new XlsxGuardError('too_large_unpacked');
        }
        throw new XlsxGuardError('not_a_zip');
      }
    } else {
      throw new XlsxGuardError('unsupported_compression');
    }
    if (size !== entry.uncompressedSize) {
      throw new XlsxGuardError('size_mismatch');
    }
    budget -= size;
    if (budget < 0) {
      throw new XlsxGuardError('too_large_unpacked');
    }
  }
  const names = new Set(entries.map((entry) => entry.name));
  if (!names.has('[Content_Types].xml') || !names.has('xl/workbook.xml')) {
    throw new XlsxGuardError('not_a_workbook');
  }
}

function centralDirectory(zip: Buffer): Entry[] {
  if (zip.length < EOCD_MIN || zip.readUInt32LE(0) !== LOCAL_SIGNATURE) {
    throw new XlsxGuardError('not_a_zip');
  }
  let eocd = -1;
  for (let at = zip.length - EOCD_MIN; at >= Math.max(0, zip.length - EOCD_MAX_SEARCH); at -= 1) {
    if (zip.readUInt32LE(at) === EOCD_SIGNATURE) {
      eocd = at;
      break;
    }
  }
  if (eocd < 0) {
    throw new XlsxGuardError('not_a_zip');
  }
  const count = zip.readUInt16LE(eocd + 10);
  const size = zip.readUInt32LE(eocd + 12);
  const offset = zip.readUInt32LE(eocd + 16);
  if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff) {
    throw new XlsxGuardError('zip64');
  }
  if (count > MAX_ZIP_ENTRIES) {
    throw new XlsxGuardError('too_many_entries');
  }
  if (offset + size > eocd) {
    throw new XlsxGuardError('not_a_zip');
  }
  const entries: Entry[] = [];
  let at = offset;
  for (let index = 0; index < count; index += 1) {
    if (at + 46 > eocd || zip.readUInt32LE(at) !== CENTRAL_SIGNATURE) {
      throw new XlsxGuardError('not_a_zip');
    }
    const compressedSize = zip.readUInt32LE(at + 20);
    const uncompressedSize = zip.readUInt32LE(at + 24);
    const localOffset = zip.readUInt32LE(at + 42);
    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localOffset === 0xffffffff
    ) {
      throw new XlsxGuardError('zip64');
    }
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    const commentLength = zip.readUInt16LE(at + 32);
    entries.push({
      name: zip.toString('utf8', at + 46, at + 46 + nameLength),
      flags: zip.readUInt16LE(at + 8),
      method: zip.readUInt16LE(at + 10),
      compressedSize,
      uncompressedSize,
      localOffset,
    });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function entryData(zip: Buffer, entry: Entry): Buffer {
  const at = entry.localOffset;
  if (at + 30 > zip.length || zip.readUInt32LE(at) !== LOCAL_SIGNATURE) {
    throw new XlsxGuardError('not_a_zip');
  }
  const start = at + 30 + zip.readUInt16LE(at + 26) + zip.readUInt16LE(at + 28);
  const end = start + entry.compressedSize;
  if (end > zip.length) {
    throw new XlsxGuardError('not_a_zip');
  }
  return zip.subarray(start, end);
}

function isBufferTooLarge(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE';
}
