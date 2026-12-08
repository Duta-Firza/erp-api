import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { currentUserId } from '../../common/context/request-context';
import { uuidv7 } from '../../common/ids/uuidv7';
import { ProblemException } from '../../common/problem/problem.exception';
import { fieldProblem, notFoundProblem } from '../../common/problem/problems';
import { DbContext } from '../../db/db-context';
import type { FilePurpose } from '../../db/schema';
import {
  CSV_MIME_TYPE,
  contentDisposition,
  contentMatches,
  FILE_PURPOSE_RULES,
  SNIFF_BYTES,
  sniffMimeType,
  tmpKey,
  uploadProblem,
} from '../storage/file-purposes';
import { FilesService } from '../storage/files.service';
import { ObjectStorage, StorageUnavailableError } from '../storage/object-storage';
import { FileAccess } from './file-access';
import { UPLOAD_URL_TTL_SECONDS, UploadIntents } from './upload-intents';

export interface UploadRequest {
  readonly purpose: FilePurpose;
  readonly fileName: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly companyId?: string | undefined;
}

/**
 * Browser uploads straight to storage (PLT-02): a presigned `PUT` to `tmp/<uploadId>`, then a
 * completion that checks the stored object's size and magic number against the intent, moves it to
 * its final key and inserts the `files` row.
 */
@Injectable()
export class UploadsService {
  private readonly logger = new Logger(UploadsService.name);

  constructor(
    private readonly db: DbContext,
    private readonly storage: ObjectStorage,
    private readonly files: FilesService,
    private readonly intents: UploadIntents,
    private readonly access: FileAccess,
  ) {}

  async create(request: UploadRequest) {
    const userId = requireUser();
    const problem = uploadProblem(request.purpose, request.mimeType, request.sizeBytes);
    if (problem !== null) {
      throw fieldProblem(
        problem,
        problem === 'FILE_TOO_LARGE' ? 'sizeBytes' : 'mimeType',
        problem === 'FILE_TOO_LARGE'
          ? `At most ${FILE_PURPOSE_RULES[request.purpose].maxBytes} bytes for ${request.purpose}.`
          : `This type is not allowed for ${request.purpose}.`,
      );
    }
    const companyId = await this.access.requireUpload(
      userId,
      request.purpose,
      request.companyId ?? null,
    );
    return unavailableAs503(async () => {
      const uploadId = randomUUID();
      const url = await this.storage.presignPut(
        tmpKey(uploadId),
        request.mimeType,
        UPLOAD_URL_TTL_SECONDS,
      );
      await this.intents.save(uploadId, {
        userId,
        purpose: request.purpose,
        companyId,
        fileName: request.fileName,
        mimeType: request.mimeType,
        sizeBytes: request.sizeBytes,
      });
      return {
        uploadId,
        url,
        headers: { 'Content-Type': request.mimeType },
        expiresAt: new Date(Date.now() + UPLOAD_URL_TTL_SECONDS * 1000).toISOString(),
      };
    });
  }

  async complete(uploadId: string): Promise<{ id: string; url: string }> {
    const userId = requireUser();
    return unavailableAs503(async () => {
      const intent = await this.intents.get(uploadId);
      if (intent === undefined || intent.userId !== userId) {
        throw new ProblemException({
          status: 404,
          code: 'UPLOAD_NOT_FOUND',
          detail: 'No such upload, or it expired (15 minutes). Start again.',
        });
      }
      // Rights can change within 15 minutes: check them again.
      await this.access.requireUpload(userId, intent.purpose, intent.companyId);
      const source = tmpKey(uploadId);
      const stored = await this.storage.head(source);
      if (stored === null) {
        throw new ProblemException({
          status: 422,
          code: 'UPLOAD_INCOMPLETE',
          detail: 'The file has not been uploaded yet.',
        });
      }
      const sizeOk =
        stored.sizeBytes === intent.sizeBytes &&
        uploadProblem(intent.purpose, intent.mimeType, stored.sizeBytes) === null;
      // CSV has no magic number: its whole content is checked (at most 5 MB, PPL-04).
      const head = sizeOk
        ? await this.storage.read(
            source,
            intent.mimeType === CSV_MIME_TYPE ? undefined : SNIFF_BYTES,
          )
        : null;
      const sniffed = head === null ? null : sniffMimeType(head.body);
      if (!sizeOk || head === null || !contentMatches(intent.mimeType, head.body)) {
        await this.storage.delete(source);
        await this.intents.delete(uploadId);
        this.logger.warn(
          `Upload ${uploadId} refused: declared ${intent.mimeType}/${intent.sizeBytes} B, ` +
            `stored ${sniffed ?? 'unknown'}/${stored.sizeBytes} B`,
        );
        throw new ProblemException({
          status: 422,
          code: 'FILE_CONTENT_MISMATCH',
          detail: 'The uploaded file does not match its declared type or size.',
        });
      }

      const file = {
        id: uuidv7(),
        companyId: intent.companyId,
        purpose: intent.purpose,
        originalName: intent.fileName,
        mimeType: intent.mimeType,
        sizeBytes: stored.sizeBytes,
      };
      const save = async () => {
        const row = await this.files.insert(file);
        // Inside the transaction: if the copy fails, the row is rolled back.
        await this.storage.copy(source, row.storageKey, {
          contentType: row.mimeType,
          contentDisposition: contentDisposition('inline', row.originalName),
        });
        return row;
      };
      // A group-scope file (a feedback screenshot) is readable by its uploader only, so it is
      // written in the self context, where RLS lets RETURNING see it (OPS-06, `self_read`).
      const row =
        file.companyId !== null
          ? await this.db.withTenant(file.companyId, save)
          : FILE_PURPOSE_RULES[file.purpose].scope === 'group'
            ? await this.db.withSelf(save)
            : await this.db.transaction(save);
      await this.intents.delete(uploadId);
      await this.storage.delete(source).catch(() => {
        // The daily cleanup removes temporary objects after 24 hours.
        this.logger.warn(`Could not delete the temporary object of upload ${uploadId}`);
      });
      const { url } = await this.files.downloadUrl(row);
      return { id: row.id, url };
    });
  }

  /** A short-lived download URL: shared files for anyone signed in, company files for members. */
  async downloadUrl(id: string): Promise<{ url: string; expiresAt: string }> {
    requireUser();
    return unavailableAs503(async () => {
      const shared = await this.files.findShared(id);
      if (shared !== undefined && FILE_PURPOSE_RULES[shared.purpose].scope === 'shared') {
        return this.files.downloadUrl(shared);
      }
      for (const companyId of await this.access.readableCompanyIds()) {
        const row = await this.files.findInCompany(companyId, id);
        if (row !== undefined) {
          await this.access.requireDownload(requireUser(), row.purpose, companyId);
          return this.files.downloadUrl(row);
        }
      }
      throw notFoundProblem('No such file, or you may not read it.');
    });
  }
}

function requireUser(): string {
  const userId = currentUserId();
  if (userId === null) {
    throw new Error('Uploads need a signed-in user');
  }
  return userId;
}

/** `503 STORAGE_UNAVAILABLE` when the object store or Redis cannot answer. */
async function unavailableAs503<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof StorageUnavailableError) {
      throw new ProblemException({
        status: 503,
        code: 'STORAGE_UNAVAILABLE',
        detail: 'File storage is temporarily unavailable. Try again later.',
        cause: error,
      });
    }
    throw error;
  }
}
