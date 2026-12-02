import { describe, expect, it } from 'vitest';
import { redisOptionsFromUrl } from './redis-options';

describe('redisOptionsFromUrl', () => {
  it('parses host and default port', () => {
    expect(redisOptionsFromUrl('redis://localhost')).toEqual({ host: 'localhost', port: 6379 });
  });

  it('parses credentials, port and database', () => {
    expect(redisOptionsFromUrl('redis://user:p%40ss@redis.internal:6380/2')).toEqual({
      host: 'redis.internal',
      port: 6380,
      username: 'user',
      password: 'p@ss',
      db: 2,
    });
  });

  it('enables TLS for rediss:// URLs', () => {
    expect(redisOptionsFromUrl('rediss://:secret@cache.example.com')).toEqual({
      host: 'cache.example.com',
      port: 6379,
      password: 'secret',
      tls: {},
    });
  });
});
