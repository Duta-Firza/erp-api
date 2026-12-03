import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { instantSchema } from '../../common/schemas/common.schemas';
import { FILE_PURPOSES } from '../../db/schema';
import { FILE_MIME_TYPES } from '../storage/file-purposes';

export const filePurposeSchema = z.enum(FILE_PURPOSES).meta({
  id: 'FilePurpose',
  description:
    'group_logo, company_logo and avatar: PNG, JPEG or WebP, at most 2 MB. attachment: PDF, PNG ' +
    'or JPEG, at most 10 MB.',
});

export const createUploadRequestSchema = z
  .strictObject({
    purpose: filePurposeSchema,
    fileName: z.string().trim().min(1).max(255).meta({ description: 'The original file name.' }),
    mimeType: z.enum(FILE_MIME_TYPES).meta({
      id: 'FileMimeType',
      description: 'Must suit the purpose (FILE_TYPE_NOT_ALLOWED).',
    }),
    sizeBytes: z.int().min(1).meta({ description: 'Must suit the purpose (FILE_TOO_LARGE).' }),
    companyId: z.uuid().optional().meta({
      description: 'Required for company_logo and attachment (COMPANY_REQUIRED).',
    }),
  })
  .meta({ id: 'CreateUploadRequest' });

export const uploadSchema = z
  .object({
    uploadId: z.uuid(),
    url: z.string().meta({ description: 'Presigned PUT URL, valid for 10 minutes.' }),
    headers: z.record(z.string(), z.string()).meta({
      description: 'Headers the PUT must send exactly (Content-Type).',
    }),
    expiresAt: instantSchema,
  })
  .meta({ id: 'Upload', description: 'PUT the file to `url` with `headers`, then complete it.' });

export const uploadedFileSchema = z
  .object({
    id: z.uuid().meta({ description: 'The file ID, for example the logoFileId to save.' }),
    url: z.string().meta({ description: 'Presigned GET URL, valid for 5 minutes.' }),
  })
  .meta({ id: 'UploadedFile' });

export const fileUrlSchema = z
  .object({
    url: z.string().meta({ description: 'Presigned GET URL with the original file name.' }),
    expiresAt: instantSchema,
  })
  .meta({ id: 'FileUrl' });

/** A presigned download of a request's attachment (LEV-04, ATT-12). */
export const requestAttachmentUrlSchema = z
  .object({ url: z.string(), expiresAt: instantSchema, fileName: z.string(), mimeType: z.string() })
  .meta({ id: 'RequestAttachmentUrl' });

export const uploadIdParamSchema = z.strictObject({ uploadId: z.uuid() });
export const fileIdParamSchema = z.strictObject({ id: z.uuid() });

export class CreateUploadRequestDto extends createZodDto(createUploadRequestSchema) {}
export class UploadDto extends createZodDto(uploadSchema) {}
export class UploadedFileDto extends createZodDto(uploadedFileSchema) {}
export class FileUrlDto extends createZodDto(fileUrlSchema) {}
export class RequestAttachmentUrlDto extends createZodDto(requestAttachmentUrlSchema) {}
export class UploadIdParamDto extends createZodDto(uploadIdParamSchema) {}
export class FileIdParamDto extends createZodDto(fileIdParamSchema) {}
