import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutBucketCorsCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Inject, Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { APP_ENV } from '../../config/config.module';
import type { AppEnv } from '../../config/env';

/** The store cannot be reached or refused the request. Endpoints answer `503`. */
export class StorageUnavailableError extends Error {
  override readonly name = 'StorageUnavailableError';
}

export interface StoredObject {
  readonly sizeBytes: number;
  readonly lastModified: Date | null;
  readonly contentType: string | null;
}

/**
 * The S3-compatible object store (PLT-02, ADR 0008) through the plain S3 API only: AWS SDK v3,
 * path-style, endpoint, region, bucket and keys from config. The bucket stays private: browsers
 * use short-lived presigned URLs. Without keys every call throws {@link StorageUnavailableError}.
 */
@Injectable()
export class ObjectStorage implements OnApplicationShutdown {
  private readonly logger = new Logger(ObjectStorage.name);
  private readonly client: S3Client | null;
  readonly bucket: string;

  constructor(@Inject(APP_ENV) env: AppEnv) {
    this.bucket = env.S3_BUCKET;
    this.client =
      env.S3_ACCESS_KEY_ID === undefined || env.S3_SECRET_ACCESS_KEY === undefined
        ? null
        : new S3Client({
            endpoint: env.S3_ENDPOINT,
            region: env.S3_REGION,
            forcePathStyle: env.S3_FORCE_PATH_STYLE,
            credentials: {
              accessKeyId: env.S3_ACCESS_KEY_ID,
              secretAccessKey: env.S3_SECRET_ACCESS_KEY,
            },
            // Only the checksums S3 requires: presigned browser uploads must not need any.
            requestChecksumCalculation: 'WHEN_REQUIRED',
            responseChecksumValidation: 'WHEN_REQUIRED',
            maxAttempts: 2,
          });
  }

  get configured(): boolean {
    return this.client !== null;
  }

  /** A presigned `PUT` for exactly this content type. */
  async presignPut(key: string, contentType: string, expiresInSeconds: number): Promise<string> {
    const client = this.require();
    return getSignedUrl(
      client,
      new PutObjectCommand({ Bucket: this.bucket, Key: key, ContentType: contentType }),
      { expiresIn: expiresInSeconds, signableHeaders: new Set(['content-type']) },
    );
  }

  /** A presigned `GET`, optionally with the `Content-Disposition` the response must carry. */
  async presignGet(
    key: string,
    expiresInSeconds: number,
    options: { contentDisposition?: string } = {},
  ): Promise<string> {
    const client = this.require();
    return getSignedUrl(
      client,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ...(options.contentDisposition === undefined
          ? {}
          : { ResponseContentDisposition: options.contentDisposition }),
      }),
      { expiresIn: expiresInSeconds },
    );
  }

  /** The object's size and type, or `null` when it does not exist. */
  async head(key: string): Promise<StoredObject | null> {
    try {
      const result = await this.require().send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      return {
        sizeBytes: result.ContentLength ?? 0,
        lastModified: result.LastModified ?? null,
        contentType: result.ContentType ?? null,
      };
    } catch (error) {
      if (isNotFound(error)) {
        return null;
      }
      throw this.unavailable('head', error);
    }
  }

  /** The object's bytes (all, or the first `length`), or `null` when it does not exist. */
  async read(
    key: string,
    length?: number,
  ): Promise<{ body: Buffer; contentType: string | null } | null> {
    try {
      const result = await this.require().send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: key,
          ...(length === undefined ? {} : { Range: `bytes=0-${length - 1}` }),
        }),
      );
      const bytes = (await result.Body?.transformToByteArray()) ?? new Uint8Array();
      return { body: Buffer.from(bytes), contentType: result.ContentType ?? null };
    } catch (error) {
      if (isNotFound(error)) {
        return null;
      }
      throw this.unavailable('read', error);
    }
  }

  /** Copies an object to its final key with the content type and disposition it is served with. */
  async copy(
    from: string,
    to: string,
    metadata: { contentType: string; contentDisposition: string },
  ): Promise<void> {
    try {
      await this.require().send(
        new CopyObjectCommand({
          Bucket: this.bucket,
          Key: to,
          CopySource: `${this.bucket}/${encodeURIComponent(from).replaceAll('%2F', '/')}`,
          MetadataDirective: 'REPLACE',
          ContentType: metadata.contentType,
          ContentDisposition: metadata.contentDisposition,
        }),
      );
    } catch (error) {
      throw this.unavailable('copy', error);
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await this.require().send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
    } catch (error) {
      if (!isNotFound(error)) {
        throw this.unavailable('delete', error);
      }
    }
  }

  /**
   * `HeadBucket`, for "Status sistem" (OPS-04): resolves when the bucket answers, throws
   * {@link StorageUnavailableError} otherwise (or when storage is not configured).
   */
  async checkBucket(): Promise<void> {
    try {
      await this.require().send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch (error) {
      throw this.unavailable('head bucket', error);
    }
  }

  /** Keys under `prefix` last modified before `before`. */
  async listOlderThan(prefix: string, before: Date): Promise<string[]> {
    const keys: string[] = [];
    let token: string | undefined;
    try {
      do {
        const page = await this.require().send(
          new ListObjectsV2Command({
            Bucket: this.bucket,
            Prefix: prefix,
            ...(token === undefined ? {} : { ContinuationToken: token }),
          }),
        );
        for (const item of page.Contents ?? []) {
          if (item.Key !== undefined && (item.LastModified?.getTime() ?? 0) < before.getTime()) {
            keys.push(item.Key);
          }
        }
        token = page.IsTruncated === true ? page.NextContinuationToken : undefined;
      } while (token !== undefined);
      return keys;
    } catch (error) {
      throw this.unavailable('list', error);
    }
  }

  /** `PutBucketCors`: browsers on these origins may `PUT` uploads and `GET` downloads. */
  async allowBrowserAccess(origins: readonly string[]): Promise<void> {
    try {
      await this.require().send(
        new PutBucketCorsCommand({
          Bucket: this.bucket,
          CORSConfiguration: {
            CORSRules: [
              {
                AllowedOrigins: [...origins],
                AllowedMethods: ['PUT', 'GET'],
                AllowedHeaders: ['*'],
                ExposeHeaders: ['ETag'],
                MaxAgeSeconds: 3600,
              },
            ],
          },
        }),
      );
    } catch (error) {
      throw this.unavailable('cors', error);
    }
  }

  onApplicationShutdown(): void {
    this.client?.destroy();
  }

  private require(): S3Client {
    if (this.client === null) {
      throw new StorageUnavailableError('Object storage is not configured (S3_ACCESS_KEY_ID)');
    }
    return this.client;
  }

  /** Logs the store's error (never the keys or URLs) and hides it from callers. */
  private unavailable(operation: string, error: unknown): StorageUnavailableError {
    if (error instanceof StorageUnavailableError) {
      return error;
    }
    const message =
      error instanceof S3ServiceException
        ? `${error.name} (${error.$metadata.httpStatusCode ?? '?'})`
        : error instanceof Error
          ? error.message
          : String(error);
    this.logger.error(`Object storage ${operation} failed: ${message}`);
    return new StorageUnavailableError(`Object storage ${operation} failed`, { cause: error });
  }
}

function isNotFound(error: unknown): boolean {
  return (
    error instanceof S3ServiceException &&
    (error.name === 'NotFound' ||
      error.name === 'NoSuchKey' ||
      error.$metadata.httpStatusCode === 404)
  );
}
