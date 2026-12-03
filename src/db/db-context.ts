import { AsyncLocalStorage } from 'node:async_hooks';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { type ExtractTablesWithRelations, sql } from 'drizzle-orm';
import type { NodePgQueryResultHKT } from 'drizzle-orm/node-postgres';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import { currentRequestContext, currentUserId } from '../common/context/request-context';
import type { Database } from './database.module';
import type * as schema from './schema';
import { DATABASE } from './tokens';

/** Anything that runs queries: the pool-backed database or a transaction. */
export type DbExecutor = PgDatabase<
  NodePgQueryResultHKT,
  typeof schema,
  ExtractTablesWithRelations<typeof schema>
>;
export type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

/**
 * The four database contexts of ADR 0009. `none` sees group-scoped tables only: tenant and mixed
 * tables return nothing.
 */
export type DbContextKind = 'none' | 'tenant' | 'self' | 'group';

export interface ActiveDbContext {
  readonly kind: DbContextKind;
  /** The company of a tenant context, otherwise `null`. */
  readonly companyId: string | null;
}

interface ActiveTransaction extends ActiveDbContext {
  readonly tx: Transaction;
  /** Callbacks to run once the transaction has committed (`afterCommit`). */
  readonly afterCommit: (() => Promise<void>)[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const active = new AsyncLocalStorage<ActiveTransaction>();

/**
 * Opens database transactions in one of the contexts of ADR 0009 and hands out the active one.
 *
 * - `transaction(fn)`: no settings, for group-scoped tables (`users`, `companies`, ...).
 * - `withTenant(companyId, fn)`: `app.company_id` and `app.user_id`. Tenant rows of that company.
 * - `withSelf(fn)`: `app.user_id`. The signed-in user's own rows on tables with a self policy (or a
 *   user proven by a token, IAM-03).
 * - `withGroupScope(fn)`: `app.scope = 'group'` and `app.user_id`. Every row of mixed platform
 *   tables (`audit_logs`). Only after a group permission check.
 *
 * The settings are transaction-local (`set_config(..., true)`), so a pooled connection never keeps
 * them. **This file is the only place that may call `set_config`** (a unit test enforces it).
 *
 * Inside an active transaction, `transaction()` and a helper for the same context join it. Opening
 * a different context inside a transaction is a programming error and throws.
 */
@Injectable()
export class DbContext {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  /** The active transaction, or the pool-backed database (no context, autocommit) outside one. */
  get executor(): DbExecutor {
    return active.getStore()?.tx ?? this.db;
  }

  /** The context of the active transaction, or `undefined` outside one. */
  get current(): ActiveDbContext | undefined {
    const store = active.getStore();
    return store === undefined ? undefined : { kind: store.kind, companyId: store.companyId };
  }

  /**
   * Runs `fn` once the active transaction has committed, or at once outside a transaction. A
   * rollback drops it. Use it to enqueue jobs that read what the transaction wrote, so the worker
   * never sees them before the commit. Errors are logged, never thrown: the work has committed.
   */
  async afterCommit(fn: () => Promise<void>): Promise<void> {
    const store = active.getStore();
    if (store !== undefined) {
      store.afterCommit.push(fn);
      return;
    }
    await runAfterCommit([fn]);
  }

  /** The active transaction. Throws outside one, for code that must join the caller's work. */
  requireTransaction(): Transaction {
    const store = active.getStore();
    if (store === undefined) {
      throw new Error('This operation must run inside a DbContext transaction');
    }
    return store.tx;
  }

  /** Runs `fn` in a transaction without context settings, or joins the active transaction. */
  transaction<T>(fn: (tx: Transaction) => Promise<T>): Promise<T> {
    const store = active.getStore();
    if (store !== undefined) {
      return fn(store.tx);
    }
    return this.open({ kind: 'none', companyId: null }, fn);
  }

  /** Runs `fn` in the tenant context of `companyId` (ADR 0003, ADR 0009). */
  withTenant<T>(companyId: string, fn: (tx: Transaction) => Promise<T>): Promise<T> {
    if (!UUID.test(companyId)) {
      throw new Error('withTenant() needs a company UUID');
    }
    const store = active.getStore();
    if (store !== undefined) {
      if (store.kind === 'tenant' && store.companyId === companyId) {
        return fn(store.tx);
      }
      throw nestedContextError('tenant', store.kind);
    }
    const userId = currentUserId() ?? '';
    return this.open({ kind: 'tenant', companyId }, fn, (tx) =>
      tx.execute(
        sql`select set_config('app.company_id', ${companyId}, true), set_config('app.user_id', ${userId}, true)`,
      ),
    );
  }

  /**
   * Runs `fn` in the self context: read-only access to one user's own rows. The user is the
   * signed-in user, or `options.userId` when a single-use token proves who an anonymous caller is
   * (IAM-03 activation). Never pass a user ID taken from the request.
   */
  withSelf<T>(fn: (tx: Transaction) => Promise<T>, options: { userId?: string } = {}): Promise<T> {
    const userId = options.userId ?? currentUserId();
    if (userId === null) {
      throw new Error('withSelf() needs a signed-in user');
    }
    if (!UUID.test(userId)) {
      throw new Error('withSelf() needs a user UUID');
    }
    const store = active.getStore();
    if (store !== undefined) {
      if (store.kind === 'self') {
        return fn(store.tx);
      }
      throw nestedContextError('self', store.kind);
    }
    return this.open({ kind: 'self', companyId: null }, fn, (tx) =>
      tx.execute(sql`select set_config('app.user_id', ${userId}, true)`),
    );
  }

  /**
   * Runs `fn` in the group context: every row of mixed platform tables. A user may enter it only
   * after the permission guard granted a group permission for this request; jobs and the CLI may
   * always enter it.
   */
  withGroupScope<T>(fn: (tx: Transaction) => Promise<T>): Promise<T> {
    const context = currentRequestContext();
    const allowed =
      context !== undefined &&
      (context.actor.type === 'system' ||
        context.actor.type === 'cli' ||
        (context.actor.type === 'user' && context.groupScopeGranted));
    if (!allowed) {
      throw new Error('withGroupScope() needs a group permission check first');
    }
    const store = active.getStore();
    if (store !== undefined) {
      if (store.kind === 'group') {
        return fn(store.tx);
      }
      throw nestedContextError('group', store.kind);
    }
    const userId = currentUserId() ?? '';
    return this.open({ kind: 'group', companyId: null }, fn, (tx) =>
      tx.execute(
        sql`select set_config('app.scope', 'group', true), set_config('app.user_id', ${userId}, true)`,
      ),
    );
  }

  private async open<T>(
    context: ActiveDbContext,
    fn: (tx: Transaction) => Promise<T>,
    configure?: (tx: Transaction) => Promise<unknown>,
  ): Promise<T> {
    const afterCommit: (() => Promise<void>)[] = [];
    const result = await this.db.transaction(async (tx) => {
      if (configure !== undefined) {
        await configure(tx);
      }
      return active.run({ ...context, tx, afterCommit }, () => fn(tx));
    });
    // Back outside the transaction: callbacks that open transactions open new ones.
    await runAfterCommit(afterCommit);
    return result;
  }
}

const logger = new Logger('DbContext');

async function runAfterCommit(callbacks: readonly (() => Promise<void>)[]): Promise<void> {
  for (const callback of callbacks) {
    try {
      await callback();
    } catch (error) {
      logger.warn(
        `An after-commit callback failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

function nestedContextError(requested: DbContextKind, current: DbContextKind): Error {
  return new Error(`Cannot open a ${requested} context inside a ${current} transaction`);
}
