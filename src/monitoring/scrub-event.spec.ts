import { BadRequestException, InternalServerErrorException } from '@nestjs/common';
import type { ErrorEvent } from '@sentry/node';
import { describe, expect, it } from 'vitest';
import { ProblemException } from '../common/problem/problem.exception';
import { beforeSendError, isExpectedProblem, scrubBreadcrumb, scrubEvent } from './scrub-event';

const PERSONAL = [
  'andi.pratama@example.test',
  '081234567890',
  '-6.200012',
  'erp_session=s3cr3t',
  'Bearer eyJhbGciOiJIUzI1NiJ9',
  'search=Andi',
  'token=k3Jq9vX2mN8pL5tR7wY1zA4bC6dE0fG2',
  'Andi Pratama',
];

function richEvent(): ErrorEvent {
  return {
    type: undefined,
    message: 'Could not reach andi.pratama@example.test',
    exception: {
      values: [
        {
          type: 'Error',
          value: 'No route for 081234567890 at -6.200012, 106.816666',
          stacktrace: {
            frames: [
              {
                filename: '/app/dist/main.js?v=1',
                abs_path: 'https://app.example/assets/index.js#token=abc',
                vars: { fullName: 'Andi Pratama', password: 'hunter2' },
              },
            ],
          },
        },
      ],
    },
    request: {
      method: 'POST',
      url: 'https://api.example/api/v1/leave-requests?search=Andi#token=k3Jq9vX2mN8pL5tR7wY1zA4bC6dE0fG2',
      data: { reason: 'Andi Pratama sick', phone: '081234567890' },
      query_string: 'search=Andi',
      cookies: { erp_session: 's3cr3t' },
      headers: {
        authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9',
        cookie: 'erp_session=s3cr3t',
        'User-Agent': 'Mozilla/5.0',
        'x-request-id': '0193a5f0-7c1e-7b2a-9c3d-4e5f60718293',
        'x-forwarded-for': '10.0.0.1',
      },
      env: { REMOTE_ADDR: '10.0.0.1' },
    },
    user: {
      id: '0193a5f0-0000-7000-8000-000000000001',
      email: 'andi.pratama@example.test',
      username: 'Andi Pratama',
      ip_address: '10.0.0.1',
    },
    breadcrumbs: [
      { category: 'console', message: 'Andi Pratama signed in' },
      {
        category: 'http',
        message: 'GET https://geo.example/reverse?lat=-6.2&lon=106.8',
        data: {
          method: 'GET',
          url: 'https://geo.example/reverse?lat=-6.2&lon=106.8',
          status_code: 200,
          'http.query': 'lat=-6.2',
        },
      },
    ],
    extra: { recipient: 'andi.pratama@example.test', nested: { phone: '+62 812-3456-7890' } },
    tags: {
      service: 'api',
      requestId: 'r-1',
      email: 'andi.pratama@example.test',
      route: 'POST /api/v1/x',
    },
    contexts: {
      runtime: { name: 'node' },
      response: { status_code: 500 },
      person: { name: 'Andi Pratama' },
    },
  };
}

describe('scrubEvent', () => {
  it('leaves no personal data anywhere in the event', () => {
    const serialized = JSON.stringify(scrubEvent(richEvent()));
    for (const value of PERSONAL) {
      expect(serialized).not.toContain(value);
    }
    expect(serialized).not.toContain('hunter2');
    expect(serialized).not.toContain('10.0.0.1');
  });

  it('keeps the request method, its path and two headers', () => {
    expect(scrubEvent(richEvent()).request).toEqual({
      method: 'POST',
      url: '/api/v1/leave-requests',
      headers: {
        'User-Agent': 'Mozilla/5.0',
        'x-request-id': '0193a5f0-7c1e-7b2a-9c3d-4e5f60718293',
      },
    });
  });

  it('keeps the user ID only, the allowlisted tags and the runtime contexts', () => {
    const event = scrubEvent(richEvent());
    expect(event.user).toEqual({ id: '0193a5f0-0000-7000-8000-000000000001' });
    expect(event.tags).toEqual({ service: 'api', requestId: 'r-1', route: 'POST /api/v1/x' });
    expect(event.contexts).toEqual({ runtime: { name: 'node' } });
  });

  it('masks messages and exception values, and strips frames of URLs queries and variables', () => {
    const event = scrubEvent(richEvent());
    expect(event.message).toBe('Could not reach [email]');
    const exception = event.exception?.values?.[0];
    expect(exception?.value).toBe('No route for [phone] at [coords]');
    expect(exception?.stacktrace?.frames?.[0]).toEqual({
      filename: '/app/dist/main.js',
      abs_path: 'https://app.example/assets/index.js',
    });
    expect(event.extra).toEqual({ recipient: '[email]', nested: { phone: '[phone]' } });
  });
});

describe('scrubBreadcrumb', () => {
  it('drops console breadcrumbs', () => {
    expect(scrubBreadcrumb({ category: 'console', message: 'anything' })).toBeNull();
  });

  it('keeps the method, the path and the status of HTTP breadcrumbs', () => {
    expect(
      scrubBreadcrumb({
        category: 'http',
        data: {
          method: 'GET',
          url: 'https://geo.example/reverse?lat=-6.2&lon=106.8',
          status_code: 200,
          'http.query': 'lat=-6.2&lon=106.8',
          'http.fragment': 'x',
        },
      }),
    ).toEqual({
      category: 'http',
      data: { method: 'GET', url: 'https://geo.example/reverse', status_code: 200 },
    });
  });
});

describe('beforeSendError', () => {
  it('drops ProblemExceptions and 4xx errors', () => {
    expect(
      isExpectedProblem(new ProblemException({ status: 503, code: 'NOT_READY', detail: 'x' })),
    ).toBe(true);
    expect(isExpectedProblem(new BadRequestException())).toBe(true);
    expect(isExpectedProblem({ status: 404 })).toBe(true);
    expect(isExpectedProblem(new InternalServerErrorException())).toBe(false);
    expect(isExpectedProblem(new Error('boom'))).toBe(false);
    expect(
      beforeSendError(richEvent(), {
        originalException: new ProblemException({ status: 409, code: 'CONFLICT', detail: 'x' }),
      }),
    ).toBeNull();
  });

  it('scrubs the events it keeps', () => {
    const event = beforeSendError(richEvent(), { originalException: new Error('boom') });
    expect(event?.request?.cookies).toBeUndefined();
    expect(event?.user).toEqual({ id: '0193a5f0-0000-7000-8000-000000000001' });
  });
});
