import { AsyncLocalStorage } from 'node:async_hooks';
import type { IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import type { FastifyRequest } from 'fastify';
import type { EffectivePermissions } from '../../iam/access/permission-resolution';

/** Longest user agent kept in sessions and audit entries. */
export const USER_AGENT_MAX_LENGTH = 500;

/** Who is acting. Audit entries record it, and the database contexts read the user ID from it. */
export type Actor =
  | { readonly type: 'anonymous' }
  | { readonly type: 'user'; readonly userId: string; readonly sessionId: string | null }
  | { readonly type: 'system'; readonly job: string | null }
  | { readonly type: 'cli'; readonly command: string | null };

export interface TenantContext {
  readonly companyId: string;
  /** The user's effective permissions in this company, resolved by the tenant guard. */
  readonly permissions: EffectivePermissions;
}

/**
 * Everything services need to know about the current unit of work: one HTTP request, one job or one
 * CLI command. The request ID, IP and user agent never change. The guards fill in `actor`, `tenant`
 * and `groupScopeGranted` as they run.
 */
export interface RequestContext {
  readonly requestId: string | null;
  readonly ip: string | null;
  readonly userAgent: string | null;
  actor: Actor;
  /** The active company of a `@TenantScoped()` request, set by the tenant guard. */
  tenant: TenantContext | null;
  /**
   * True once the permission guard granted this request's permission through a group role, outside
   * any tenant. `withGroupScope()` refuses to run for a user without it (ADR 0009).
   */
  groupScopeGranted: boolean;
}

const ANONYMOUS: Actor = { type: 'anonymous' };

const storage = new AsyncLocalStorage<RequestContext>();
/** One context per Fastify request, created on first use and shared by guards and interceptors. */
const byRequest = new WeakMap<FastifyRequest, RequestContext>();
/** The same contexts by the raw Node request, which the request logger (pino-http) sees. */
const byRawRequest = new WeakMap<IncomingMessage, RequestContext>();

/** Returns the context of an HTTP request, creating it from the request on first use. */
export function requestContextOf(request: FastifyRequest): RequestContext {
  let context = byRequest.get(request);
  if (context === undefined) {
    context = {
      requestId: String(request.id),
      ip: normalizeIp(request.ip),
      userAgent: truncateUserAgent(request.headers['user-agent']),
      actor: ANONYMOUS,
      tenant: null,
      groupScopeGranted: false,
    };
    byRequest.set(request, context);
    byRawRequest.set(request.raw, context);
  }
  return context;
}

/**
 * The signed-in user of a raw request, once the authentication guard has run: the `userId` of the
 * request log line (OPS-04). Null for anonymous requests and before the guards.
 */
export function userIdOfRawRequest(raw: IncomingMessage): string | null {
  const actor = byRawRequest.get(raw)?.actor;
  return actor?.type === 'user' ? actor.userId : null;
}

/** Context for a background job (`actor_type = 'system'` in audit entries). */
export function systemContext(job: string | null = null): RequestContext {
  return {
    requestId: null,
    ip: null,
    userAgent: null,
    actor: { type: 'system', job },
    tenant: null,
    groupScopeGranted: false,
  };
}

/** Context for a CLI command (`actor_type = 'cli'` in audit entries). */
export function cliContext(command: string | null = null): RequestContext {
  return {
    requestId: null,
    ip: null,
    userAgent: null,
    actor: { type: 'cli', command },
    tenant: null,
    groupScopeGranted: false,
  };
}

/** Runs `fn` with `context` as the current context, including everything `fn` awaits. */
export function runWithContext<T>(context: RequestContext, fn: () => T): T {
  return storage.run(context, fn);
}

/** The current context, or `undefined` outside a request, job or CLI command. */
export function currentRequestContext(): RequestContext | undefined {
  return storage.getStore();
}

/**
 * The active company of a `@TenantScoped()` request, set by the tenant guard. Throws on a route
 * without the decorator: that is a programming error, never a client error.
 */
export function activeCompanyId(): string {
  const tenant = storage.getStore()?.tenant;
  if (tenant === undefined || tenant === null) {
    throw new Error('No tenant context: the route must be @TenantScoped()');
  }
  return tenant.companyId;
}

/** The signed-in user's ID, or `null` when the actor is not a user. */
export function currentUserId(): string | null {
  const actor = storage.getStore()?.actor;
  return actor?.type === 'user' ? actor.userId : null;
}

export function truncateUserAgent(value: string | string[] | undefined): string | null {
  const userAgent = Array.isArray(value) ? value[0] : value;
  if (userAgent === undefined || userAgent.length === 0) {
    return null;
  }
  return userAgent.slice(0, USER_AGENT_MAX_LENGTH);
}

/** Keeps only values PostgreSQL accepts as `inet`. */
export function normalizeIp(value: string | undefined): string | null {
  return value !== undefined && isIP(value) !== 0 ? value : null;
}
