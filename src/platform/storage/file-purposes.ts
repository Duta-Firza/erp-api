import type { FilePurpose } from '../../db/schema';

const MB = 1024 * 1024;

export const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export const ATTACHMENT_TYPES = ['application/pdf', 'image/png', 'image/jpeg'] as const;
export const XLSX_MIME_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
export const CSV_MIME_TYPE = 'text/csv';
/** PPL-04 employee import spreadsheets. */
export const IMPORT_TYPES = [XLSX_MIME_TYPE, CSV_MIME_TYPE] as const;
export const FILE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'application/pdf',
  XLSX_MIME_TYPE,
  CSV_MIME_TYPE,
] as const;
export type FileMimeType = (typeof FILE_MIME_TYPES)[number];

export interface PurposeRules {
  readonly mimeTypes: readonly FileMimeType[];
  readonly maxBytes: number;
  /**
   * `shared`: no company, any signed-in user may read it; `company`: belongs to one company;
   * `group` (OPS-06): no company, readable only by its uploader and through the feedback endpoints.
   */
  readonly scope: 'shared' | 'company' | 'group';
}

/** PLT-02 purposes and limits. Later features may add purposes in their specs. */
export const FILE_PURPOSE_RULES: Readonly<Record<FilePurpose, PurposeRules>> = {
  group_logo: { mimeTypes: IMAGE_TYPES, maxBytes: 2 * MB, scope: 'shared' },
  company_logo: { mimeTypes: IMAGE_TYPES, maxBytes: 2 * MB, scope: 'company' },
  avatar: { mimeTypes: IMAGE_TYPES, maxBytes: 2 * MB, scope: 'shared' },
  attachment: { mimeTypes: ATTACHMENT_TYPES, maxBytes: 10 * MB, scope: 'company' },
  import: { mimeTypes: IMPORT_TYPES, maxBytes: 5 * MB, scope: 'company' },
  /** LEV-04, ATT-12: downloadable only through the module endpoints that check the request. */
  request_attachment: { mimeTypes: ATTACHMENT_TYPES, maxBytes: 10 * MB, scope: 'company' },
  /** OPS-06: a "Kirim masukan" screenshot, downloadable only through the feedback inbox. */
  feedback_attachment: { mimeTypes: IMAGE_TYPES, maxBytes: 5 * MB, scope: 'group' },
};

export type UploadProblem = 'FILE_TYPE_NOT_ALLOWED' | 'FILE_TOO_LARGE';

/** Why an upload of this type and size is refused for the purpose, or `null`. */
export function uploadProblem(
  purpose: FilePurpose,
  mimeType: string,
  sizeBytes: number,
): UploadProblem | null {
  const rules = FILE_PURPOSE_RULES[purpose];
  if (!(rules.mimeTypes as readonly string[]).includes(mimeType)) {
    return 'FILE_TYPE_NOT_ALLOWED';
  }
  return sizeBytes > rules.maxBytes ? 'FILE_TOO_LARGE' : null;
}

/** How many leading bytes {@link sniffMimeType} needs. */
export const SNIFF_BYTES = 12;

/**
 * The type the file's first bytes (magic number) show, or `null` when unknown. A ZIP archive counts
 * as XLSX here (the only ZIP type accepted); the import parser then rejects any ZIP that is not a
 * workbook (PPL-04). CSV has no magic number: see {@link isCsvText}.
 */
export function sniffMimeType(bytes: Uint8Array): FileMimeType | null {
  const starts = (signature: readonly number[], offset = 0) =>
    signature.every((byte, index) => bytes[offset + index] === byte);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return 'image/png';
  }
  if (starts([0xff, 0xd8, 0xff])) {
    return 'image/jpeg';
  }
  // RIFF....WEBP
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) {
    return 'image/webp';
  }
  // %PDF-
  if (starts([0x25, 0x50, 0x44, 0x46, 0x2d])) {
    return 'application/pdf';
  }
  // PK\x03\x04: a ZIP archive (local file header).
  if (starts([0x50, 0x4b, 0x03, 0x04])) {
    return XLSX_MIME_TYPE;
  }
  return null;
}

/** The content check of a CSV upload (PPL-04): UTF-8 (a BOM is allowed) without NUL bytes. */
export function isCsvText(bytes: Uint8Array): boolean {
  if (bytes.length === 0 || bytes.includes(0)) {
    return false;
  }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/** Whether an uploaded object matches its declared type (magic number, or the CSV text check). */
export function contentMatches(mimeType: string, bytes: Uint8Array): boolean {
  return mimeType === CSV_MIME_TYPE ? isCsvText(bytes) : sniffMimeType(bytes) === mimeType;
}

/** Where an upload waits until it is completed (deleted by the daily cleanup after 24 hours). */
export const TMP_PREFIX = 'tmp/';

export function tmpKey(uploadId: string): string {
  return `${TMP_PREFIX}${uploadId}`;
}

/**
 * The final key: `company/<companyId>/<purpose>/<fileId>`, `shared/<purpose>/<fileId>`, or
 * `group/<purpose>/<fileId>` for the group scope (OPS-06).
 */
export function fileKey(file: {
  readonly id: string;
  readonly purpose: FilePurpose;
  readonly companyId: string | null;
}): string {
  if (file.companyId !== null) {
    return `company/${file.companyId}/${file.purpose}/${file.id}`;
  }
  return FILE_PURPOSE_RULES[file.purpose].scope === 'group'
    ? `group/${file.purpose}/${file.id}`
    : `shared/${file.purpose}/${file.id}`;
}

/** `Content-Disposition` with the original name (RFC 6266 and RFC 5987), never raw in a header. */
export function contentDisposition(kind: 'inline' | 'attachment', fileName: string): string {
  const ascii = fileName.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}
