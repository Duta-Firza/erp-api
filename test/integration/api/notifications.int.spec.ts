import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { z } from 'zod';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import { DbContext } from '../../../src/db/db-context';
import {
  auditLogs,
  companyRoleAssignments,
  pushSubscriptions,
  sessions,
} from '../../../src/db/schema';
import { NotificationService } from '../../../src/platform/notifications/notification.service';
import {
  defineNotificationType,
  NotificationTypes,
} from '../../../src/platform/notifications/notification-types';
import { newVapidKeys } from '../../../src/platform/notifications/push/web-push-sender';
import {
  asSession,
  createApiTestApp,
  type InjectResponse,
  insertUserWithPassword,
  signIn,
} from '../../support/api';
import {
  asSystem,
  createTestDb,
  grantCompanyRole,
  insertCompany,
  type TestDb,
} from '../../support/db';
import { newSubscriptionKeys } from '../../support/push';

const pingType = defineNotificationType({
  type: 'test.api_ping',
  category: 'account',
  inApp: true,
  email: false,
  push: true,
  schema: z.strictObject({ n: z.number() }),
  render: (locale, payload) => ({
    title: locale === 'en' ? `Ping ${payload.n}` : `Halo ${payload.n}`,
    body: 'Isi',
    path: 'pings',
  }),
});

const silentType = defineNotificationType({
  type: 'test.api_silent',
  category: 'account',
  inApp: false,
  email: true,
  push: true,
  schema: z.strictObject({}),
  render: () => ({ title: 'Diam', body: '', path: '/account' }),
});

let app: NestFastifyApplication;
let disabledApp: NestFastifyApplication;
let testDb: TestDb;

const problem = (response: InjectResponse) => problemSchema.parse(response.json());

beforeAll(async () => {
  const keys = newVapidKeys();
  app = await createApiTestApp({
    env: { WEB_PUSH_VAPID_PUBLIC_KEY: keys.publicKey, WEB_PUSH_VAPID_PRIVATE_KEY: keys.privateKey },
  });
  disabledApp = await createApiTestApp();
  app.get(NotificationTypes).register(pingType, silentType);
  testDb = createTestDb(inject('databaseUrl'));
}, 60_000);

afterAll(async () => {
  await app?.close();
  await disabledApp?.close();
  await testDb?.close();
});

async function member() {
  const user = await insertUserWithPassword(testDb.db, { locale: 'en' });
  return { user, token: await signIn(app, user.email) };
}

function notify(userId: string, companyId: string | null, n: number, type = 'test.api_ping') {
  const payload = type === 'test.api_ping' ? { n } : {};
  return asSystem(() => {
    const db = app.get(DbContext);
    const run = () => app.get(NotificationService).notify({ userId, companyId, type, payload });
    return companyId === null ? db.transaction(run) : db.withTenant(companyId, run);
  });
}

const get = (token: string, url: string) => asSession(app, token, { method: 'GET', url });

describe('the notification list (PLT-04)', () => {
  it('needs a session', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/v1/notifications' });
    expect(response.statusCode).toBe(401);
  });

  it('lists newest first across companies, hides companies the user cannot open, and counts unread', async () => {
    const { user, token } = await member();
    const a = await insertCompany(testDb.db, { code: 'TNOTA01' });
    const b = await insertCompany(testDb.db, { code: 'TNOTB01' });
    await grantCompanyRole(testDb, a.id, user.id, 'hr_admin');
    const bRole = await grantCompanyRole(testDb, b.id, user.id, 'hr_admin');
    await notify(user.id, null, 1);
    await notify(user.id, a.id, 2);
    await notify(user.id, b.id, 3);
    await notify(user.id, a.id, 0, 'test.api_silent');

    const list = await get(token, '/api/v1/notifications');
    expect(list.statusCode, list.body).toBe(200);
    const body = list.json<{
      data: { title: string; url: string; company: { code: string } | null }[];
    }>();
    expect(body.data.map((item) => [item.title, item.url, item.company?.code ?? null])).toEqual([
      ['Ping 3', '/tnotb01/pings', 'TNOTB01'],
      ['Ping 2', '/tnota01/pings', 'TNOTA01'],
      ['Ping 1', '/pings', null],
    ]);
    expect((await get(token, '/api/v1/notifications/unread-count')).json()).toEqual({ count: 3 });

    // Company B can no longer be opened: its notification disappears from the list and the count.
    await asSystem(() =>
      testDb.dbContext.withTenant(b.id, (tx) =>
        tx.delete(companyRoleAssignments).where(eq(companyRoleAssignments.id, bRole)),
      ),
    );
    expect((await get(token, '/api/v1/notifications/unread-count')).json()).toEqual({ count: 2 });
    const page = await get(token, '/api/v1/notifications?limit=1');
    const first = page.json<{ data: { id: string; createdAt: string }[]; nextCursor: string }>();
    expect(first.data).toHaveLength(1);
    const next = await get(token, `/api/v1/notifications?limit=1&cursor=${first.nextCursor}`);
    expect(next.json<{ data: { title: string }[] }>().data.map((item) => item.title)).toEqual([
      'Ping 1',
    ]);
  });

  it('marks one read, then all up to the newest shown', async () => {
    const { user, token } = await member();
    await notify(user.id, null, 1);
    await notify(user.id, null, 2);
    const [newest, older] = (await get(token, '/api/v1/notifications?unread=true')).json<{
      data: { id: string; createdAt: string }[];
    }>().data;
    const read = await asSession(app, token, {
      method: 'POST',
      url: `/api/v1/notifications/${older?.id}/read`,
    });
    expect(read.statusCode).toBe(204);
    const again = await asSession(app, token, {
      method: 'POST',
      url: `/api/v1/notifications/${older?.id}/read`,
    });
    expect(again.statusCode).toBe(204);
    await notify(user.id, null, 3);
    const all = await asSession(app, token, {
      method: 'POST',
      url: '/api/v1/notifications/read-all',
      payload: { upTo: newest?.createdAt },
    });
    expect(all.json()).toEqual({ updated: 1 });
    const unread = (await get(token, '/api/v1/notifications?unread=true')).json<{
      data: { title: string }[];
    }>();
    expect(unread.data.map((item) => item.title)).toEqual(['Ping 3']);
  });

  it('answers 404 for someone else’s notification', async () => {
    const owner = await member();
    const other = await member();
    await notify(owner.user.id, null, 1);
    const [item] = (await get(owner.token, '/api/v1/notifications')).json<{
      data: { id: string }[];
    }>().data;
    const response = await asSession(app, other.token, {
      method: 'POST',
      url: `/api/v1/notifications/${item?.id}/read`,
    });
    expect(response.statusCode).toBe(404);
  });
});

describe('notification settings (PLT-04)', () => {
  it('lists the types with their defaults and saves changes with an audit entry', async () => {
    const { user, token } = await member();
    const before = (await get(token, '/api/v1/me/notification-preferences')).json<
      { type: string; email: { value: boolean; default: boolean }; push: { value: boolean } }[]
    >();
    expect(before.find((item) => item.type === 'attendance.clock_out_reminder')).toMatchObject({
      inApp: true,
      email: { value: true, default: true },
      push: { value: true, default: true },
    });
    const saved = await asSession(app, token, {
      method: 'PUT',
      url: '/api/v1/me/notification-preferences',
      payload: { items: [{ type: 'attendance.clock_out_reminder', email: false }] },
    });
    expect(saved.statusCode, saved.body).toBe(204);
    const after = (await get(token, '/api/v1/me/notification-preferences')).json<
      { type: string; email: { value: boolean }; push: { value: boolean } }[]
    >();
    expect(after.find((item) => item.type === 'attendance.clock_out_reminder')).toMatchObject({
      email: { value: false, default: true },
      push: { value: true },
    });
    const entries = await testDb.dbContext.transaction((tx) =>
      tx
        .select()
        .from(auditLogs)
        .where(
          and(eq(auditLogs.entityType, 'notification_preference'), eq(auditLogs.entityId, user.id)),
        ),
    );
    expect(entries).toEqual([]); // audit rows of group-level entries are read in the group context
    const visible = await asSystem(() =>
      testDb.dbContext.withGroupScope((tx) =>
        tx
          .select()
          .from(auditLogs)
          .where(
            and(
              eq(auditLogs.entityType, 'notification_preference'),
              eq(auditLogs.entityId, user.id),
            ),
          ),
      ),
    );
    expect(visible[0]).toMatchObject({
      action: 'update',
      changes: { email: { from: true, to: false } },
      metadata: { type: 'attendance.clock_out_reminder' },
    });
  });

  it('refuses an unknown type', async () => {
    const { token } = await member();
    const response = await asSession(app, token, {
      method: 'PUT',
      url: '/api/v1/me/notification-preferences',
      payload: { items: [{ type: 'nope.never', push: false }] },
    });
    expect(response.statusCode).toBe(422);
    expect(problem(response)).toMatchObject({
      code: 'NOTIFICATION_TYPE_UNKNOWN',
      errors: [{ path: 'items.0.type' }],
    });
  });

  it('shows the account.security email always on and refuses to turn it off (OPS-05)', async () => {
    const { token } = await member();
    const list = (await get(token, '/api/v1/me/notification-preferences')).json<
      { type: string; email: { value: boolean; locked: boolean }; push: { locked: boolean } }[]
    >();
    expect(list.find((item) => item.type === 'account.security')).toMatchObject({
      category: 'account',
      email: { value: true, default: true, locked: true },
      push: { value: false, default: false, locked: false },
    });
    expect(
      list.filter((item) => item.type !== 'account.security').every((item) => !item.email.locked),
    ).toBe(true);
    const response = await asSession(app, token, {
      method: 'PUT',
      url: '/api/v1/me/notification-preferences',
      payload: { items: [{ type: 'account.security', email: false }] },
    });
    expect(response.statusCode).toBe(422);
    expect(problem(response)).toMatchObject({
      code: 'NOTIFICATION_EMAIL_LOCKED',
      errors: [{ path: 'items.0.email' }],
    });
    const push = await asSession(app, token, {
      method: 'PUT',
      url: '/api/v1/me/notification-preferences',
      payload: { items: [{ type: 'account.security', push: true }] },
    });
    expect(push.statusCode).toBe(204);
  });
});

describe('push subscriptions (PLT-04)', () => {
  const subscription = (endpoint: string) => {
    const keys = newSubscriptionKeys();
    return { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } };
  };

  it('reports the configuration, and refuses everything while push is off', async () => {
    const { user, token } = await member();
    const on = await get(token, '/api/v1/push/config');
    expect(on.json()).toMatchObject({ enabled: true });
    expect(on.json<{ vapidPublicKey: string }>().vapidPublicKey).toMatch(/^[A-Za-z0-9_-]{87}$/);
    const offToken = await signIn(disabledApp, user.email);
    const off = await asSession(disabledApp, offToken, {
      method: 'GET',
      url: '/api/v1/push/config',
    });
    expect(off.json()).toEqual({ enabled: false, vapidPublicKey: null });
    const refused = await asSession(disabledApp, offToken, {
      method: 'PUT',
      url: '/api/v1/me/push-subscriptions',
      payload: subscription('https://fcm.googleapis.com/fcm/send/off'),
    });
    expect(refused.statusCode).toBe(409);
    expect(problem(refused).code).toBe('PUSH_DISABLED');
  });

  it.each([
    'http://fcm.googleapis.com/fcm/send/a',
    'https://10.0.0.1/fcm/send/a',
    'https://push.example.com/a',
  ])('refuses the endpoint %s', async (endpoint) => {
    const { token } = await member();
    const response = await asSession(app, token, {
      method: 'PUT',
      url: '/api/v1/me/push-subscriptions',
      payload: subscription(endpoint),
    });
    expect(response.statusCode).toBe(422);
    expect(problem(response).code).toBe('PUSH_ENDPOINT_NOT_ALLOWED');
  });

  it('stores one per endpoint for the session, keeps at most 10, and deletes own ones only', async () => {
    const { user, token } = await member();
    const endpoint = `https://fcm.googleapis.com/fcm/send/${user.id}`;
    const created = await asSession(app, token, {
      method: 'PUT',
      url: '/api/v1/me/push-subscriptions',
      payload: subscription(endpoint),
    });
    expect(created.statusCode, created.body).toBe(200);
    const { id } = created.json<{ id: string }>();
    const list = (await get(token, '/api/v1/me/push-subscriptions')).json<
      { id: string; current: boolean }[]
    >();
    expect(list).toEqual([expect.objectContaining({ id, current: true })]);

    // Another person signs in on the same browser and turns push on: the row moves to them.
    const other = await member();
    const moved = await asSession(app, other.token, {
      method: 'PUT',
      url: '/api/v1/me/push-subscriptions',
      payload: subscription(endpoint),
    });
    expect(moved.json()).toEqual({ id });
    expect((await get(token, '/api/v1/me/push-subscriptions')).json()).toEqual([]);

    // Ten older subscriptions of the other person: the eleventh removes the oldest.
    const [session] = await testDb.db
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.userId, other.user.id));
    for (let index = 0; index < 10; index++) {
      const keys = newSubscriptionKeys();
      await testDb.db.insert(pushSubscriptions).values({
        userId: other.user.id,
        sessionId: session?.id ?? '',
        endpoint: `https://fcm.googleapis.com/fcm/send/old-${other.user.id}-${index}`,
        p256dh: keys.p256dh,
        auth: keys.auth,
        vapidKeyId: 'old',
        device: { label: null, kind: 'unknown' },
        createdAt: new Date(Date.now() - (index + 1) * 60_000),
      });
    }
    await asSession(app, other.token, {
      method: 'PUT',
      url: '/api/v1/me/push-subscriptions',
      payload: subscription(`https://fcm.googleapis.com/fcm/send/new-${other.user.id}`),
    });
    const remaining = (await get(other.token, '/api/v1/me/push-subscriptions')).json<unknown[]>();
    expect(remaining).toHaveLength(10);

    const foreign = await asSession(app, token, {
      method: 'DELETE',
      url: `/api/v1/me/push-subscriptions/${id}`,
    });
    expect(foreign.statusCode).toBe(404);
    const own = await asSession(app, other.token, {
      method: 'DELETE',
      url: `/api/v1/me/push-subscriptions/${id}`,
    });
    expect(own.statusCode).toBe(204);
  });

  it('sends at most 5 test pushes an hour', async () => {
    const { user, token } = await member();
    const created = await asSession(app, token, {
      method: 'PUT',
      url: '/api/v1/me/push-subscriptions',
      payload: subscription(`https://fcm.googleapis.com/fcm/send/test-${user.id}`),
    });
    const { id } = created.json<{ id: string }>();
    const test = () =>
      asSession(app, token, { method: 'POST', url: `/api/v1/me/push-subscriptions/${id}/test` });
    for (let index = 0; index < 5; index++) {
      expect((await test()).statusCode).toBe(202);
    }
    const limited = await test();
    expect(limited.statusCode).toBe(429);
    expect(problem(limited).code).toBe('RATE_LIMITED');
    expect(limited.headers['retry-after']).toBeDefined();
  });
});
