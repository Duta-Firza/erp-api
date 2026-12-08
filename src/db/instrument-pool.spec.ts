import { EventEmitter } from 'node:events';
import type { Pool, PoolClient } from 'pg';
import { describe, expect, it } from 'vitest';
import { runWithContext, systemContext } from '../common/context/request-context';
import {
  instrumentPool,
  type SlowQueryEntry,
  STATEMENT_MAX_LENGTH,
  statementOf,
} from './instrument-pool';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A pool that hands out one fake client whose queries take `delayMs`. */
function fakePool(delayMs: number) {
  const pool = new EventEmitter();
  const client = {
    async query(..._args: unknown[]) {
      await sleep(delayMs);
      return { rows: [] };
    },
  };
  const callbackClient = {
    query(...args: unknown[]) {
      const callback = args.at(-1) as (error: Error | null, result: unknown) => void;
      setTimeout(() => callback(null, { rows: [] }), delayMs);
    },
  };
  return {
    pool: pool as unknown as Pool,
    connect: () => pool.emit('connect', client),
    connectCallback: () => pool.emit('connect', callbackClient),
    client: client as unknown as PoolClient,
    callbackClient: callbackClient as unknown as PoolClient,
  };
}

function capture() {
  const lines: { entry: SlowQueryEntry; message: string }[] = [];
  return {
    lines,
    logger: { warn: (entry: SlowQueryEntry, message: string) => lines.push({ entry, message }) },
  };
}

describe('statementOf', () => {
  it('reads the SQL of a string or a query config', () => {
    expect(statementOf('select 1')).toBe('select 1');
    expect(statementOf({ text: 'select $1', values: [1] })).toBe('select $1');
    expect(statementOf({ submit: () => undefined })).toBeNull();
  });
});

describe('instrumentPool (OPS-07)', () => {
  it('logs a statement slower than the threshold, with the request ID and no values', async () => {
    const fake = fakePool(25);
    const { lines, logger } = capture();
    instrumentPool(fake.pool, { thresholdMs: 10, logger });
    fake.connect();
    await runWithContext(
      { ...systemContext(null), requestId: 'req-1', actor: { type: 'anonymous' } },
      () => fake.client.query('select * from users where email = $1', ['andi@example.test']),
    );
    expect(lines).toEqual([
      {
        message: 'slow query',
        entry: {
          requestId: 'req-1',
          durationMs: expect.any(Number),
          statement: 'select * from users where email = $1',
        },
      },
    ]);
    expect(lines[0]?.entry.durationMs).toBeGreaterThanOrEqual(10);
    expect(JSON.stringify(lines)).not.toContain('andi@example.test');
  });

  it('names the job in a background context and cuts long statements to 500 characters', async () => {
    const fake = fakePool(25);
    const { lines, logger } = capture();
    instrumentPool(fake.pool, { thresholdMs: 10, logger });
    fake.connect();
    const longStatement = `select ${'a, '.repeat(400)} b\n  from   t`;
    await runWithContext(systemContext('leave.accrual.tick'), () =>
      fake.client.query({ text: longStatement, values: [] }),
    );
    expect(lines[0]?.entry).toMatchObject({ job: 'leave.accrual.tick' });
    expect(lines[0]?.entry.statement).toHaveLength(STATEMENT_MAX_LENGTH);
    expect(lines[0]?.entry.statement).not.toContain('\n');
  });

  it('times callback-style queries, as pool.query() makes them', async () => {
    const fake = fakePool(25);
    const { lines, logger } = capture();
    const observed: string[] = [];
    instrumentPool(fake.pool, {
      thresholdMs: 10,
      logger,
      observer: (query) => observed.push(query.text),
    });
    fake.connectCallback();
    await new Promise<void>((resolve) => {
      (fake.callbackClient.query as unknown as (...args: unknown[]) => void)('select 2', [], () =>
        resolve(),
      );
    });
    expect(observed).toEqual(['select 2']);
    expect(lines).toHaveLength(1);
  });

  it('logs nothing for fast statements', async () => {
    const fake = fakePool(0);
    const { lines, logger } = capture();
    instrumentPool(fake.pool, { thresholdMs: 500, logger });
    fake.connect();
    await fake.client.query('select 1');
    expect(lines).toEqual([]);
  });
});
