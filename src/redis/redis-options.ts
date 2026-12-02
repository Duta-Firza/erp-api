/** Connection settings understood by both ioredis and BullMQ. */
export interface RedisConnectionSettings {
  host: string;
  port: number;
  username?: string;
  password?: string;
  db?: number;
  /** Present (empty: system CAs) for `rediss://` URLs. */
  tls?: Record<string, never>;
}

/**
 * Converts REDIS_URL (`redis://[user:password@]host[:port][/db]`, or `rediss://` for TLS) into
 * connection settings. BullMQ takes options rather than a URL, and both clients share this helper.
 */
export function redisOptionsFromUrl(url: string): RedisConnectionSettings {
  const parsed = new URL(url);
  const db = parsed.pathname.replace(/^\//, '');
  return {
    host: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : 6379,
    ...(parsed.username ? { username: decodeURIComponent(parsed.username) } : {}),
    ...(parsed.password ? { password: decodeURIComponent(parsed.password) } : {}),
    ...(db ? { db: Number(db) } : {}),
    ...(parsed.protocol === 'rediss:' ? { tls: {} } : {}),
  };
}
