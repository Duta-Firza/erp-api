import type { INestApplicationContext } from '@nestjs/common';
import type { AppEnv } from '../../config/env';
import { ObjectStorage, StorageUnavailableError } from '../../platform/storage/object-storage';
import { CliError, type CliIo } from '../cli-io';

/**
 * `pnpm cli storage:setup` (PLT-02): sets the bucket's CORS rule with `PutBucketCors`, so browsers on
 * `APP_ORIGIN` may `PUT` uploads and `GET` downloads with presigned URLs. Idempotent: it replaces
 * the rule each time. Uses the plain S3 API only (ADR 0008).
 */
export async function runStorageSetup(
  app: INestApplicationContext,
  env: Pick<AppEnv, 'APP_ORIGIN' | 'S3_BUCKET'>,
  io: Pick<CliIo, 'out'>,
): Promise<void> {
  const storage = app.get(ObjectStorage);
  if (!storage.configured) {
    throw new CliError(
      'Object storage is not configured: set S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY.',
    );
  }
  try {
    await storage.allowBrowserAccess([env.APP_ORIGIN]);
  } catch (error) {
    if (error instanceof StorageUnavailableError) {
      throw new CliError(
        `Could not set the CORS rule of bucket "${env.S3_BUCKET}". Is storage running?`,
      );
    }
    throw error;
  }
  io.out(`Bucket "${env.S3_BUCKET}" allows PUT and GET from ${env.APP_ORIGIN}.`);
}
