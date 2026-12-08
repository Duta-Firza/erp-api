import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { Writable } from 'node:stream';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { basePinoOptions, httpLoggerOptions } from './logger.options';

function captureLogs() {
  const lines: Record<string, unknown>[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      lines.push(JSON.parse(chunk.toString()) as Record<string, unknown>);
      callback();
    },
  });
  return { lines, stream };
}

describe('basePinoOptions', () => {
  it('redacts secrets at the top level and nested', () => {
    const { lines, stream } = captureLogs();
    const logger = pino(
      basePinoOptions({ NODE_ENV: 'production', LOG_LEVEL: 'info' }, 't'),
      stream,
    );

    logger.info(
      {
        password: 'p1',
        token: 't1',
        user: { email: 'a@b.c', password: 'p2', newPassword: 'p3' },
        session: { refreshToken: 'r1' },
        req: { headers: { authorization: 'Bearer abc', cookie: 'erp_session=xyz', host: 'h' } },
      },
      'hello',
    );

    const serialized = JSON.stringify(lines);
    for (const secret of ['p1', 't1', 'p2', 'p3', 'r1', 'Bearer abc', 'erp_session=xyz']) {
      expect(serialized).not.toContain(secret);
    }
    expect(lines[0]).toMatchObject({
      msg: 'hello',
      user: { email: 'a@b.c', password: '[REDACTED]' },
      req: { headers: { host: 'h', authorization: '[REDACTED]', cookie: '[REDACTED]' } },
    });
  });

  it('writes JSON with ISO UTC timestamps outside development', () => {
    const { lines, stream } = captureLogs();
    pino(basePinoOptions({ NODE_ENV: 'production', LOG_LEVEL: 'info' }, 'erp-api'), stream).info(
      'x',
    );
    expect(lines[0]).toMatchObject({ name: 'erp-api', level: 30 });
    expect(lines[0]?.time).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it('uses pino-pretty only in development', () => {
    expect(basePinoOptions({ NODE_ENV: 'development', LOG_LEVEL: 'info' }, 'x').transport).toEqual(
      expect.objectContaining({ target: 'pino-pretty' }),
    );
    expect(basePinoOptions({ NODE_ENV: 'production', LOG_LEVEL: 'info' }, 'x')).not.toHaveProperty(
      'transport',
    );
    expect(basePinoOptions({ NODE_ENV: 'test', LOG_LEVEL: 'info' }, 'x')).not.toHaveProperty(
      'transport',
    );
  });
});

describe('OPS-04 log fields', () => {
  it('writes env and release on every line', () => {
    const { lines, stream } = captureLogs();
    pino(
      basePinoOptions(
        {
          NODE_ENV: 'production',
          LOG_LEVEL: 'info',
          APP_ENVIRONMENT: 'staging',
          APP_RELEASE: 'abc123',
        },
        'erp-worker',
      ),
      stream,
    ).info('x');
    expect(lines[0]).toMatchObject({
      name: 'erp-worker',
      env: 'staging',
      release: 'abc123',
      pid: process.pid,
      hostname: expect.any(String),
    });
  });

  it('falls back to NODE_ENV and a null release', () => {
    const { lines, stream } = captureLogs();
    pino(basePinoOptions({ NODE_ENV: 'test', LOG_LEVEL: 'info' }, 'x'), stream).info('x');
    expect(lines[0]).toMatchObject({ env: 'test', release: null });
  });

  it('adds no userId to a request without a signed-in user', () => {
    const options = httpLoggerOptions({ NODE_ENV: 'production', LOG_LEVEL: 'info' }, 'erp-api');
    const customProps = options.customProps;
    expect(typeof customProps).toBe('function');
    if (typeof customProps === 'function') {
      expect(
        customProps(
          new IncomingMessage(new Socket()),
          new ServerResponse(new IncomingMessage(new Socket())),
        ),
      ).toEqual({});
    }
  });
});

describe('httpLoggerOptions', () => {
  it('tags request logs with requestId', () => {
    const options = httpLoggerOptions({ NODE_ENV: 'production', LOG_LEVEL: 'info' }, 'erp-api');
    expect(options.customAttributeKeys).toEqual({ reqId: 'requestId' });
    expect(options.quietReqLogger).toBe(true);
  });
});

describe('query parameter values (OPS-04 log hygiene)', () => {
  /** What Drizzle throws for a failed query: the values are in the message. */
  function failedQuery(): Error {
    const error = new Error(
      'Failed query: insert into "feedback" ("message") values ($1)\nparams: Andi Pratama sakit,andi@example.test',
    );
    error.name = 'DrizzleQueryError';
    Object.assign(error, {
      query: 'insert into "feedback" ("message") values ($1)',
      params: ['Andi Pratama sakit', 'andi@example.test'],
      cause: new Error('violates foreign key constraint "feedback_context_company_id_fk"'),
    });
    return error;
  }

  it('drops them from logged errors, keeping the SQL with its placeholders', () => {
    const { lines, stream } = captureLogs();
    pino(basePinoOptions({ NODE_ENV: 'production', LOG_LEVEL: 'info' }, 'erp-api'), stream).error(
      { err: failedQuery() },
      'request failed',
    );
    const serialized = JSON.stringify(lines);
    expect(serialized).not.toContain('Andi Pratama');
    expect(serialized).not.toContain('andi@example.test');
    expect(lines[0]).toMatchObject({
      err: { message: 'Failed query: insert into "feedback" ("message") values ($1)' },
    });
  });

  it('drops them from messages that quote an error', () => {
    const { lines, stream } = captureLogs();
    pino(basePinoOptions({ NODE_ENV: 'production', LOG_LEVEL: 'info' }, 'erp-worker'), stream).warn(
      `Job 7 failed: ${failedQuery().message}`,
    );
    expect(lines[0]?.msg).toBe(
      'Job 7 failed: Failed query: insert into "feedback" ("message") values ($1)',
    );
  });

  it('uses the same serializer for request errors', () => {
    const options = httpLoggerOptions({ NODE_ENV: 'production', LOG_LEVEL: 'info' }, 'erp-api');
    const err = options.serializers?.err;
    expect(typeof err).toBe('function');
    expect(JSON.stringify(typeof err === 'function' ? err(failedQuery()) : null)).not.toContain(
      'Andi Pratama',
    );
  });
});
