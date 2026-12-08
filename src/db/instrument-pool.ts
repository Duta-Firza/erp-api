import type { Pool, PoolClient } from 'pg';
import { currentRequestContext } from '../common/context/request-context';

/** The longest statement text a "slow query" line carries. */
export const STATEMENT_MAX_LENGTH = 500;

/** The fields of a "slow query" line (OPS-07). The statement keeps its placeholders, never values. */
export interface SlowQueryEntry {
  readonly requestId?: string;
  readonly job?: string;
  readonly durationMs: number;
  readonly statement: string;
}

export interface SlowQueryLogger {
  warn(entry: SlowQueryEntry, message: string): void;
}

/** Every timed statement, for tests that study the queries (the OPS-07 query-plan test). */
export type QueryObserver = (query: {
  /** The connection it ran on: the statements of one transaction share it. */
  readonly client: PoolClient;
  readonly text: string;
  readonly values: readonly unknown[];
  readonly durationMs: number;
}) => void;

/** The SQL of a `query()` call: a string or a `{ text }` config. */
export function statementOf(first: unknown): string | null {
  if (typeof first === 'string') {
    return first;
  }
  if (
    typeof first === 'object' &&
    first !== null &&
    'text' in first &&
    typeof first.text === 'string'
  ) {
    return first.text;
  }
  return null;
}

function valuesOf(args: readonly unknown[]): readonly unknown[] {
  const [first, second] = args;
  if (Array.isArray(second)) {
    return second;
  }
  if (
    typeof first === 'object' &&
    first !== null &&
    'values' in first &&
    Array.isArray(first.values)
  ) {
    return first.values;
  }
  return [];
}

/** One line per statement slower than the threshold, with the request ID or the job name. */
export function slowQueryEntry(statement: string, durationMs: number): SlowQueryEntry {
  const context = currentRequestContext();
  const job = context?.actor.type === 'system' ? (context.actor.job ?? undefined) : undefined;
  return {
    ...(context?.requestId === null || context?.requestId === undefined
      ? {}
      : { requestId: context.requestId }),
    ...(job === undefined ? {} : { job }),
    durationMs: Math.round(durationMs),
    statement: statement.replace(/\s+/g, ' ').trim().slice(0, STATEMENT_MAX_LENGTH),
  };
}

/**
 * Times every statement on the pool's clients (OPS-07): `pool.query()` and transactions both run on
 * a checked-out client, so Drizzle and raw SQL alike are covered. A statement slower than
 * `thresholdMs` (`SLOW_QUERY_MS`) writes one `warn` line "slow query" with the statement cut to 500
 * characters and its placeholders; parameter values are never logged.
 */
export function instrumentPool(
  pool: Pool,
  options: { thresholdMs: number; logger: SlowQueryLogger; observer?: QueryObserver },
): Pool {
  pool.on('connect', (client: PoolClient) => instrumentClient(client, options));
  return pool;
}

function instrumentClient(
  client: PoolClient,
  options: { thresholdMs: number; logger: SlowQueryLogger; observer?: QueryObserver },
): void {
  const query = client.query.bind(client) as (...args: unknown[]) => unknown;
  const timed = (...args: unknown[]): unknown => {
    const statement = statementOf(args[0]);
    if (statement === null) {
      // A submittable (cursor, stream): not timed.
      return query(...args);
    }
    const started = performance.now();
    const done = () => {
      const durationMs = performance.now() - started;
      options.observer?.({ client, text: statement, values: valuesOf(args), durationMs });
      if (durationMs > options.thresholdMs) {
        options.logger.warn(slowQueryEntry(statement, durationMs), 'slow query');
      }
    };
    const last = args.at(-1);
    if (typeof last === 'function') {
      // Callback style, as `pool.query()` calls it.
      const callback = last as (...result: unknown[]) => unknown;
      return query(...args.slice(0, -1), (...result: unknown[]) => {
        done();
        return callback(...result);
      });
    }
    const result = query(...args);
    if (result instanceof Promise) {
      result.then(done, done);
    }
    return result;
  };
  // The wrapper takes and returns what `query` does; pg's overloads cannot be expressed on it.
  client.query = timed as PoolClient['query'];
}
