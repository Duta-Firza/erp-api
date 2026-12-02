import { Inject, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { FILE_PURPOSES } from '../../db/schema';
import { REDIS } from '../../redis/redis.module';
import { StorageUnavailableError } from '../storage/object-storage';

/** An upload intent is remembered this long (PLT-02); its presigned `PUT` works for 10 minutes. */
export const UPLOAD_INTENT_TTL_SECONDS = 15 * 60;
export const UPLOAD_URL_TTL_SECONDS = 10 * 60;

const intentSchema = z.object({
  userId: z.uuid(),
  purpose: z.enum(FILE_PURPOSES),
  companyId: z.uuid().nullable(),
  fileName: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number().int().positive(),
});

export type UploadIntent = z.infer<typeof intentSchema>;

const key = (uploadId: string) => `erp:upload:${uploadId}`;

/** Upload intents in Redis: what the browser said it would upload, checked on completion. */
@Injectable()
export class UploadIntents {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  async save(uploadId: string, intent: UploadIntent): Promise<void> {
    await this.run(() =>
      this.redis.set(key(uploadId), JSON.stringify(intent), 'EX', UPLOAD_INTENT_TTL_SECONDS),
    );
  }

  async get(uploadId: string): Promise<UploadIntent | undefined> {
    const raw = await this.run(() => this.redis.get(key(uploadId)));
    if (raw === null) {
      return undefined;
    }
    const parsed = intentSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  }

  async delete(uploadId: string): Promise<void> {
    await this.run(() => this.redis.del(key(uploadId)));
  }

  private async run<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      throw new StorageUnavailableError('Upload intents are unavailable (Redis)', { cause: error });
    }
  }
}
