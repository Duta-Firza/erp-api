import { HttpException } from '@nestjs/common';
import type { Breadcrumb, Event, EventHint, Exception, StackFrame } from '@sentry/node';
import { ProblemException } from '../common/problem/problem.exception';
import { maskDeep, maskText, pathOfUrl, stripUrl } from './scrub-text';

/**
 * The only tags an event may carry (OPS-04, "Privacy and scrubbing"). Code never puts names,
 * emails or free text from users into tags.
 */
export const ALLOWED_TAGS: ReadonlySet<string> = new Set([
  'service',
  'requestId',
  'route',
  'companyId',
  'queue',
  'job',
  'attempts',
  'source',
  'locale',
]);

/** Request headers an event may keep: the browser and the request ID connect it to the logs. */
const ALLOWED_HEADERS: ReadonlySet<string> = new Set(['user-agent', 'x-request-id']);

/** Contexts that describe the runtime, never the person. Any other context is dropped. */
const ALLOWED_CONTEXTS: ReadonlySet<string> = new Set([
  'app',
  'cloud_resource',
  'culture',
  'device',
  'os',
  'runtime',
  'trace',
]);

/** Breadcrumb data keys kept as they are (after URL stripping). */
const BREADCRUMB_KEYS: ReadonlySet<string> = new Set([
  'method',
  'status_code',
  'url',
  'http.request.method',
  'http.response.status_code',
]);

/**
 * Whether an error is an expected problem, which is never reported: a `ProblemException` (for
 * example `NOT_READY` or `STORAGE_UNAVAILABLE`) or any HTTP error below 500.
 */
export function isExpectedProblem(error: unknown): boolean {
  if (error instanceof ProblemException) {
    return true;
  }
  if (error instanceof HttpException) {
    return error.getStatus() < 500;
  }
  if (typeof error === 'object' && error !== null) {
    const status =
      'status' in error ? error.status : 'statusCode' in error ? error.statusCode : undefined;
    return typeof status === 'number' && status >= 400 && status < 500;
  }
  return false;
}

/**
 * `beforeSend`: drops expected problems, then scrubs the event. Shared by the API and the worker.
 */
export function beforeSendError<T extends Event>(event: T, hint: EventHint): T | null {
  if (isExpectedProblem(hint.originalException)) {
    return null;
  }
  return scrubEvent(event);
}

/**
 * Removes and masks everything that could identify a person (ADR 0015):
 * - the request keeps its method, its path and two headers; body, cookies and query go;
 * - the user is `{ id }` only;
 * - URLs anywhere lose their query string and fragment;
 * - exception messages, the message, breadcrumbs and `extra` are masked;
 * - only allowlisted tags and runtime contexts stay; stack frames lose local variables.
 */
export function scrubEvent<T extends Event>(event: T): T {
  if (event.request !== undefined) {
    const { method, url, headers } = event.request;
    event.request = {
      ...(method === undefined ? {} : { method }),
      ...(url === undefined ? {} : { url: pathOfUrl(url) }),
      ...(headers === undefined ? {} : { headers: keepHeaders(headers) }),
    };
  }
  if (event.user !== undefined) {
    const id = event.user.id;
    event.user = id === undefined ? {} : { id: String(id) };
  }
  if (event.message !== undefined) {
    event.message = maskText(event.message);
  }
  if (event.logentry !== undefined) {
    event.logentry = {
      ...(event.logentry.message === undefined
        ? {}
        : { message: maskText(event.logentry.message) }),
      ...(event.logentry.params === undefined
        ? {}
        : { params: event.logentry.params.map((param) => maskDeep(param)) }),
    };
  }
  if (event.transaction !== undefined) {
    event.transaction = stripUrl(event.transaction);
  }
  if (event.exception?.values !== undefined) {
    event.exception.values = event.exception.values.map(scrubException);
  }
  if (event.threads?.values !== undefined) {
    for (const thread of event.threads.values) {
      if (thread.stacktrace?.frames !== undefined) {
        thread.stacktrace.frames = thread.stacktrace.frames.map(scrubFrame);
      }
    }
  }
  if (event.breadcrumbs !== undefined) {
    event.breadcrumbs = event.breadcrumbs.flatMap((breadcrumb) => {
      const scrubbed = scrubBreadcrumb(breadcrumb);
      return scrubbed === null ? [] : [scrubbed];
    });
  }
  if (event.extra !== undefined) {
    event.extra = maskDeep(event.extra) as typeof event.extra;
  }
  if (event.tags !== undefined) {
    event.tags = Object.fromEntries(
      Object.entries(event.tags).filter(([key]) => ALLOWED_TAGS.has(key)),
    );
  }
  if (event.contexts !== undefined) {
    event.contexts = Object.fromEntries(
      Object.entries(event.contexts).filter(([key]) => ALLOWED_CONTEXTS.has(key)),
    );
  }
  if (event.spans !== undefined) {
    for (const span of event.spans) {
      if (span.description !== undefined) {
        span.description = maskText(stripUrl(span.description));
      }
      for (const key of Object.keys(span.data)) {
        const value = span.data[key];
        if (/query|fragment|body|cookie|header/i.test(key)) {
          delete span.data[key];
        } else if (typeof value === 'string') {
          span.data[key] = /url|target|route/i.test(key) ? stripUrl(value) : maskText(value);
        }
      }
    }
  }
  return event;
}

/**
 * `beforeBreadcrumb`: console breadcrumbs are dropped (a log line may quote anything); others keep
 * their URLs without query strings, the method and the status, with masked messages.
 */
export function scrubBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb | null {
  if (breadcrumb.category === 'console') {
    return null;
  }
  const scrubbed: Breadcrumb = { ...breadcrumb };
  if (scrubbed.message !== undefined) {
    scrubbed.message = maskText(stripUrl(scrubbed.message));
  }
  if (scrubbed.data !== undefined) {
    const data: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(scrubbed.data)) {
      if (key === 'url' || key === 'from' || key === 'to') {
        data[key] = typeof value === 'string' ? stripUrl(value) : value;
      } else if (BREADCRUMB_KEYS.has(key)) {
        data[key] = value;
      } else if (!/query|fragment|body|cookie|header/i.test(key)) {
        data[key] = maskDeep(value);
      }
    }
    scrubbed.data = data;
  }
  return scrubbed;
}

function scrubException(exception: Exception): Exception {
  const scrubbed: Exception = { ...exception };
  if (scrubbed.value !== undefined) {
    scrubbed.value = maskText(scrubbed.value);
  }
  if (scrubbed.stacktrace?.frames !== undefined) {
    scrubbed.stacktrace = {
      ...scrubbed.stacktrace,
      frames: scrubbed.stacktrace.frames.map(scrubFrame),
    };
  }
  return scrubbed;
}

/** Frames lose their local variables; their source lines are masked like any other text. */
function scrubFrame(frame: StackFrame): StackFrame {
  const { vars: _vars, ...rest } = frame;
  return {
    ...rest,
    ...(rest.abs_path === undefined ? {} : { abs_path: stripUrl(rest.abs_path) }),
    ...(rest.filename === undefined ? {} : { filename: stripUrl(rest.filename) }),
    ...(rest.context_line === undefined ? {} : { context_line: maskText(rest.context_line) }),
    ...(rest.pre_context === undefined ? {} : { pre_context: rest.pre_context.map(maskText) }),
    ...(rest.post_context === undefined ? {} : { post_context: rest.post_context.map(maskText) }),
  };
}

function keepHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => ALLOWED_HEADERS.has(name.toLowerCase())),
  );
}
