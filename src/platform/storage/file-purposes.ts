import type { FilePurpose } from '../../db/schema';

const MB = 1024 * 1024;

export const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export const ATTACHMENT_TYPES = ['application/pdf', 'image/png', 'image/jpeg'] as const;
export const FILE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'application/pdf',
] as const;
export type FileMimeType = (typeof FILE_MIME_TYPES)[number];

export interface PurposeRules {
  readonly mimeTypes: readonly FileMimeType[];
  readonly maxBytes: number;
  /** `shared`: no company (any signed-in user may read it); `company`: belongs to one company. */
  readonly scope: 'shared' | 'company';
}

/** PLT-02 purposes and limits. Later features may add purposes in their specs. */
export const FILE_PURPOSE_RULES: Readonly<Record<FilePurpose, PurposeRules>> = {
  group_logo: { mimeTypes: IMAGE_TYPES, maxBytes: 2 * MB, scope: 'shared' },
  company_logo: { mimeTypes: IMAGE_TYPES, maxBytes: 2 * MB, scope: 'company' },
  avatar: { mimeTypes: IMAGE_TYPES, maxBytes: 2 * MB, scope: 'shared' },
  attachment: { mimeTypes: ATTACHMENT_TYPES, maxBytes: 10 * MB, scope: 'company' },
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

/** The type the file's first bytes (magic number) show, or `null` when unknown. */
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
  return null;
}

/** Where an upload waits until it is completed (deleted by the daily cleanup after 24 hours). */
export const TMP_PREFIX = 'tmp/';

export function tmpKey(uploadId: string): string {
  return `${TMP_PREFIX}${uploadId}`;
}

/** The final key: `company/<companyId>/<purpose>/<fileId>` or `shared/<purpose>/<fileId>`. */
export function fileKey(file: {
  readonly id: string;
  readonly purpose: FilePurpose;
  readonly companyId: string | null;
}): string {
  return file.companyId === null
    ? `shared/${file.purpose}/${file.id}`
    : `company/${file.companyId}/${file.purpose}/${file.id}`;
}

/** `Content-Disposition` with the original name (RFC 6266 and RFC 5987), never raw in a header. */
export function contentDisposition(kind: 'inline' | 'attachment', fileName: string): string {
  const ascii = fileName.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}
