import { HeadBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import type { AppEnv } from '../../src/config/env';

/** The image and single-node setup of the superproject's infra/docker-compose.dev.yml (ADR 0008). */
export const GARAGE_IMAGE = 'dxflrs/garage:v2.6.0';

const CONFIG = `
metadata_dir = "/var/lib/garage/meta"
data_dir = "/var/lib/garage/data"
db_engine = "sqlite"
replication_factor = 1
rpc_bind_addr = "0.0.0.0:3901"
rpc_public_addr = "127.0.0.1:3901"

[s3_api]
s3_region = "garage"
api_bind_addr = "0.0.0.0:3900"
`;

const BUCKET = 'erp-test';
const ACCESS_KEY = 'GK0123456789abcdef01234567';
const SECRET_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

export interface Garage {
  /** The `S3_*` settings of the app for this Garage. */
  readonly env: Pick<
    AppEnv,
    | 'S3_ENDPOINT'
    | 'S3_REGION'
    | 'S3_BUCKET'
    | 'S3_ACCESS_KEY_ID'
    | 'S3_SECRET_ACCESS_KEY'
    | 'S3_FORCE_PATH_STYLE'
  >;
  /** A plain S3 client on the bucket, for inspecting objects in tests. */
  readonly client: S3Client;
  readonly stop: () => Promise<void>;
}

/** Starts Garage in single-node mode with its default bucket and key. */
export async function startGarage(): Promise<Garage> {
  const container: StartedTestContainer = await new GenericContainer(GARAGE_IMAGE)
    .withCommand(['/garage', 'server', '--single-node', '--default-bucket'])
    .withEnvironment({
      GARAGE_RPC_SECRET: 'a'.repeat(64),
      GARAGE_DEFAULT_BUCKET: BUCKET,
      GARAGE_DEFAULT_ACCESS_KEY: ACCESS_KEY,
      GARAGE_DEFAULT_SECRET_KEY: SECRET_KEY,
    })
    .withCopyContentToContainer([{ content: CONFIG, target: '/etc/garage.toml' }])
    .withExposedPorts(3900)
    // The image has no shell, so wait for the log line rather than probing ports from inside.
    .withWaitStrategy(Wait.forLogMessage(/S3 API server listening/))
    .start();
  const env = {
    S3_ENDPOINT: `http://${container.getHost()}:${container.getMappedPort(3900)}`,
    S3_REGION: 'garage',
    S3_BUCKET: BUCKET,
    S3_ACCESS_KEY_ID: ACCESS_KEY,
    S3_SECRET_ACCESS_KEY: SECRET_KEY,
    S3_FORCE_PATH_STYLE: true,
  };
  const client = new S3Client({
    endpoint: env.S3_ENDPOINT,
    region: env.S3_REGION,
    forcePathStyle: true,
    credentials: { accessKeyId: ACCESS_KEY, secretAccessKey: SECRET_KEY },
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
  // The default bucket and key appear shortly after the port opens.
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      await client.send(new HeadBucketCommand({ Bucket: BUCKET }));
      break;
    } catch (error) {
      if (Date.now() > deadline) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  return {
    env,
    client,
    stop: async () => {
      client.destroy();
      await container.stop();
    },
  };
}
