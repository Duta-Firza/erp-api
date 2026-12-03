import { createHash, randomBytes } from 'node:crypto';
import type { INestApplicationContext } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { DbContext } from '../../src/db/db-context';
import {
  auditLogs,
  notificationPreferences,
  notifications,
  pushSubscriptions,
  sessions,
  users,
} from '../../src/db/schema';
import { NotificationService } from '../../src/platform/notifications/notification.service';
import {
  NotificationDelivery,
  PushRetryError,
} from '../../src/platform/notifications/notification-delivery';
import {
  type DeliverNotificationJob,
  NotificationJobs,
  type PushNotificationJob,
} from '../../src/platform/notifications/notification-jobs';
import {
  defineNotificationType,
  NotificationTypes,
} from '../../src/platform/notifications/notification-types';
import { NotificationsPurge } from '../../src/platform/notifications/notifications-purge';
import { newVapidKeys } from '../../src/platform/notifications/push/web-push-sender';
import {
  asSystem,
  asUser,
  createTestDb,
  insertCompany,
  insertUser,
  type TestDb,
} from '../support/db';
import { createIsolatedDatabase, type IsolatedDatabase } from '../support/isolated-database';
import { type Mailpit, startMailpit } from '../support/mailpit';
import { sqlStateOf } from '../support/pg';
import { type FakePushService, newSubscriptionKeys, startFakePushService } from '../support/push';
import { waitFor } from '../support/wait';
import { startTestWorker } from '../support/worker';

/** Own Redis database: the worker delivers to Mailpit and the fake push service. */
const REDIS_DB = 10;

const pingType = defineNotificationType({
  type: 'test.ping',
  category: 'account',
  inApp: true,
  email: true,
  push: true,
  schema: z.strictObject({ name: z.string(), secret: z.string().optional() }),
  render: (locale, payload, variant) => ({
    title: locale === 'en' ? 'Ping' : 'Halo',
    body:
      variant === 'full' && payload.secret !== undefined
        ? `${payload.name}: ${payload.secret}`
        : payload.name,
    path: 'pings',
  }),
  tag: (payload) => `ping:${payload.name}`,
});

let database: IsolatedDatabase;
let worker: INestApplicationContext;
let testDb: TestDb;
let mailpit: Mailpit;
let push: FakePushService;

beforeAll(async () => {
  database = await createIsolatedDatabase();
  mailpit = await startMailpit();
  push = await startFakePushService();
  const keys = newVapidKeys();
  worker = await startTestWorker(REDIS_DB, {
    DATABASE_URL: database.appUrl,
    SMTP_HOST: mailpit.host,
    SMTP_PORT: mailpit.smtpPort,
    WEB_PUSH_VAPID_PUBLIC_KEY: keys.publicKey,
    WEB_PUSH_VAPID_PRIVATE_KEY: keys.privateKey,
    WEB_PUSH_SUBJECT: 'mailto:ops@example.test',
  });
  worker.get(NotificationTypes).register(pingType);
  testDb = createTestDb(database.appUrl);
}, 120_000);

afterAll(async () => {
  await worker?.close();
  await testDb?.close();
  await push?.close();
  await mailpit?.stop();
  await database?.drop();
});

beforeEach(() => {
  push.received.length = 0;
});

/** A NotificationService whose delivery jobs are recorded instead of queued. */
function recordingService(): { service: NotificationService; queued: DeliverNotificationJob[] } {
  const db = worker.get(DbContext);
  const jobs = new NotificationJobs(db);
  const queued: DeliverNotificationJob[] = [];
  jobs.register({
    deliver: async (job) => {
      queued.push(job);
    },
    push: async () => undefined,
  });
  return { service: new NotificationService(db, worker.get(NotificationTypes), jobs), queued };
}

async function insertSession(userId: string, expiresInMs = 3600_000): Promise<string> {
  const [row] = await testDb.db
    .insert(sessions)
    .values({
      userId,
      tokenHash: createHash('sha256').update(randomBytes(32)).digest(),
      expiresAt: new Date(Date.now() + expiresInMs),
      absoluteExpiresAt: new Date(Date.now() + 2 * expiresInMs),
    })
    .returning({ id: sessions.id });
  return row?.id ?? '';
}

async function insertSubscription(userId: string, sessionId: string) {
  const keys = newSubscriptionKeys();
  const [row] = await testDb.db
    .insert(pushSubscriptions)
    .values({
      userId,
      sessionId,
      endpoint: push.url(`/push/${randomBytes(8).toString('hex')}`),
      p256dh: keys.p256dh,
      auth: keys.auth,
      vapidKeyId: 'test',
      device: { label: 'Chrome · Android', kind: 'mobile' },
    })
    .returning();
  if (row === undefined) {
    throw new Error('no subscription');
  }
  return { row, keys };
}

function ownNotifications(userId: string) {
  return asUser(userId, () =>
    testDb.dbContext.withSelf((tx) =>
      tx.select().from(notifications).where(eq(notifications.userId, userId)),
    ),
  );
}

describe('NotificationService.notify (PLT-04)', () => {
  it('stores in the caller’s transaction and queues delivery only after the commit', async () => {
    const user = await insertUser(testDb.db);
    const company = await insertCompany(testDb.db);
    const { service, queued } = recordingService();
    const id = await asSystem(() =>
      worker.get(DbContext).withTenant(company.id, async () => {
        const created = await service.notify({
          userId: user.id,
          companyId: company.id,
          type: 'test.ping',
          payload: { name: 'satu' },
        });
        expect(queued).toEqual([]);
        return created;
      }),
    );
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ notificationId: id, userId: user.id, type: 'test.ping' });
    expect(await ownNotifications(user.id)).toHaveLength(1);
  });

  it('leaves nothing and queues nothing when the caller rolls back', async () => {
    const user = await insertUser(testDb.db);
    const company = await insertCompany(testDb.db);
    const { service, queued } = recordingService();
    await expect(
      asSystem(() =>
        worker.get(DbContext).withTenant(company.id, async () => {
          await service.notify({
            userId: user.id,
            companyId: company.id,
            type: 'test.ping',
            payload: { name: 'dua' },
          });
          throw new Error('roll back');
        }),
      ),
    ).rejects.toThrow('roll back');
    expect(queued).toEqual([]);
    expect(await ownNotifications(user.id)).toEqual([]);
  });

  it('refuses unknown types and bad payloads before storing, and skips disabled accounts', async () => {
    const user = await insertUser(testDb.db);
    const disabled = await insertUser(testDb.db, { status: 'disabled' });
    const { service, queued } = recordingService();
    const inTransaction = <T>(fn: () => Promise<T>) =>
      asSystem(() => worker.get(DbContext).transaction(fn));
    await expect(
      inTransaction(() => service.notify({ userId: user.id, type: 'test.nope', payload: {} })),
    ).rejects.toThrow('Unknown notification type');
    await expect(
      inTransaction(() =>
        service.notify({ userId: user.id, type: 'test.ping', payload: { name: 3 } }),
      ),
    ).rejects.toThrow();
    expect(
      await inTransaction(() =>
        service.notify({ userId: disabled.id, type: 'test.ping', payload: { name: 'x' } }),
      ),
    ).toBeNull();
    expect(queued).toEqual([]);
  });

  it('ignores a second notification with the same dedupe key', async () => {
    const user = await insertUser(testDb.db);
    const { service } = recordingService();
    const send = () =>
      asSystem(() =>
        worker.get(DbContext).transaction(() =>
          service.notify({
            userId: user.id,
            type: 'test.ping',
            payload: { name: 'once' },
            dedupeKey: 'day-1',
          }),
        ),
      );
    expect(await send()).not.toBeNull();
    expect(await send()).toBeNull();
    expect(await ownNotifications(user.id)).toHaveLength(1);
  });
});

describe('notifications RLS (PLT-04)', () => {
  async function seed() {
    const owner = await insertUser(testDb.db);
    const other = await insertUser(testDb.db);
    const companyA = await insertCompany(testDb.db);
    const companyB = await insertCompany(testDb.db);
    const id = uuidv7();
    await asSystem(() =>
      testDb.dbContext.withTenant(companyA.id, (tx) =>
        tx.insert(notifications).values({
          id,
          userId: owner.id,
          companyId: companyA.id,
          type: 'test.ping',
          payload: { name: 'rls' },
        }),
      ),
    );
    return { owner, other, companyA, companyB, id };
  }

  it('lets only the person read their rows; a company context can insert but not read', async () => {
    const { owner, other, companyA, id } = await seed();
    const byId = (tx: Parameters<Parameters<DbContext['withSelf']>[0]>[0]) =>
      tx.select({ id: notifications.id }).from(notifications).where(eq(notifications.id, id));
    expect(await asUser(owner.id, () => testDb.dbContext.withSelf(byId))).toEqual([{ id }]);
    expect(await asUser(other.id, () => testDb.dbContext.withSelf(byId))).toEqual([]);
    expect(await asSystem(() => testDb.dbContext.withTenant(companyA.id, byId))).toEqual([]);
    expect(await asUser(other.id, () => testDb.dbContext.withTenant(companyA.id, byId))).toEqual(
      [],
    );
    expect(await testDb.dbContext.transaction(byId)).toEqual([]);
  });

  it('refuses a notification about another company', async () => {
    const { owner, companyA, companyB } = await seed();
    const insert = asSystem(() =>
      testDb.dbContext.withTenant(companyB.id, (tx) =>
        tx.insert(notifications).values({
          id: uuidv7(),
          userId: owner.id,
          companyId: companyA.id,
          type: 'test.ping',
          payload: {},
        }),
      ),
    );
    expect(await sqlStateOf(insert)).toBe('42501');
  });

  it('lets the person change read_at only, and nobody but the group context delete', async () => {
    const { owner, other, companyA, id } = await seed();
    const updatePayload = asUser(owner.id, () =>
      testDb.dbContext.withSelf((tx) =>
        tx
          .update(notifications)
          .set({ payload: { name: 'forged' } })
          .where(eq(notifications.id, id)),
      ),
    );
    expect(await sqlStateOf(updatePayload)).toBe('42501');
    const otherRead = await asUser(other.id, () =>
      testDb.dbContext.withSelf((tx) =>
        tx
          .update(notifications)
          .set({ readAt: new Date() })
          .where(eq(notifications.id, id))
          .returning({ id: notifications.id }),
      ),
    );
    expect(otherRead).toEqual([]);
    const ownRead = await asUser(owner.id, () =>
      testDb.dbContext.withSelf((tx) =>
        tx
          .update(notifications)
          .set({ readAt: new Date() })
          .where(eq(notifications.id, id))
          .returning({ id: notifications.id }),
      ),
    );
    expect(ownRead).toEqual([{ id }]);
    for (const attempt of [
      () =>
        asUser(owner.id, () =>
          testDb.dbContext.withSelf((tx) =>
            tx.delete(notifications).where(eq(notifications.id, id)),
          ),
        ),
      () =>
        asSystem(() =>
          testDb.dbContext.withTenant(companyA.id, (tx) =>
            tx.delete(notifications).where(eq(notifications.id, id)),
          ),
        ),
    ]) {
      await attempt();
      expect(await ownNotifications(owner.id)).toHaveLength(1);
    }
    await asSystem(() =>
      testDb.dbContext.withGroupScope((tx) =>
        tx.delete(notifications).where(eq(notifications.id, id)),
      ),
    );
    expect(await ownNotifications(owner.id)).toEqual([]);
  });
});

describe('delivery (PLT-04)', () => {
  it('emails in the recipient’s language and pushes an encrypted, public payload', async () => {
    const user = await insertUser(testDb.db, { locale: 'en', fullName: 'Rina Wijaya' });
    const company = await insertCompany(testDb.db, { code: 'TPUSH01' });
    const sessionId = await insertSession(user.id);
    const { keys } = await insertSubscription(user.id, sessionId);
    const id = await asSystem(() =>
      worker.get(DbContext).withTenant(company.id, () =>
        worker.get(NotificationService).notify({
          userId: user.id,
          companyId: company.id,
          type: 'test.ping',
          payload: { name: 'Budi', secret: 'sick leave' },
        }),
      ),
    );
    const message = await mailpit.waitForMessage(user.email);
    expect(message.Subject).toBe('Ping');
    expect(message.Text).toContain('Open in the app:');
    expect(message.Text).toContain('/tpush01/pings');
    expect(message.Text).not.toContain('sick leave');
    await waitFor(async () => (push.received.length === 1 ? true : undefined), {
      what: 'the push',
    });
    const [received] = push.received;
    expect(received?.headers).toMatchObject({
      ttl: '86400',
      urgency: 'normal',
      'content-encoding': 'aes128gcm',
    });
    expect(received?.headers.topic).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(received?.headers.authorization).toMatch(/^vapid t=.+, k=.+$/);
    const payload = JSON.parse(keys.decrypt(received?.body ?? Buffer.alloc(0)));
    expect(payload).toEqual({
      v: 1,
      id,
      title: 'Ping',
      body: 'Budi',
      url: '/tpush01/pings',
      tag: 'ping:Budi',
    });
  });

  function pushJob(subscriptionId: string, userId: string): PushNotificationJob {
    return {
      subscriptionId,
      userId,
      type: 'test.ping',
      ttlSeconds: 60,
      message: { v: 1, id: null, title: 't', body: 'b', url: '/x', tag: 't' },
    };
  }

  it('deletes a subscription the push service no longer knows (410)', async () => {
    const user = await insertUser(testDb.db);
    const { row } = await insertSubscription(user.id, await insertSession(user.id));
    push.answerWith({ status: 410 });
    const result = await asSystem(() =>
      worker.get(NotificationDelivery).push(pushJob(row.id, user.id)),
    );
    expect(result).toBe('removed');
    expect(
      await testDb.db.select().from(pushSubscriptions).where(eq(pushSubscriptions.id, row.id)),
    ).toEqual([]);
    const [entry] = await asSystem(() =>
      testDb.dbContext.withGroupScope((tx) =>
        tx
          .select()
          .from(auditLogs)
          .where(
            and(eq(auditLogs.entityType, 'push_subscription'), eq(auditLogs.entityId, row.id)),
          ),
      ),
    );
    expect(entry).toMatchObject({
      action: 'delete',
      actorType: 'system',
      metadata: { reason: 'gone', userId: user.id },
    });
  });

  it('retries on 429 with the Retry-After of the push service', async () => {
    const user = await insertUser(testDb.db);
    const { row } = await insertSubscription(user.id, await insertSession(user.id));
    push.answerWith({ status: 429, retryAfter: '120' });
    const failure = await asSystem(() =>
      worker.get(NotificationDelivery).push(pushJob(row.id, user.id)),
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(PushRetryError);
    expect((failure as PushRetryError).retryAfterSeconds).toBe(120);
    const [after] = await testDb.db
      .select()
      .from(pushSubscriptions)
      .where(eq(pushSubscriptions.id, row.id));
    expect(after?.failureCount).toBe(1);
  });

  it('sends nothing to the subscription of an ended session, and removes it', async () => {
    const user = await insertUser(testDb.db);
    const sessionId = await insertSession(user.id);
    const { row } = await insertSubscription(user.id, sessionId);
    await testDb.db
      .update(sessions)
      .set({ revokedAt: new Date(), revokedReason: 'logout' })
      .where(eq(sessions.id, sessionId));
    const result = await asSystem(() =>
      worker.get(NotificationDelivery).deliver({
        notificationId: uuidv7(),
        userId: user.id,
        type: 'test.ping',
        companyId: null,
        payload: { name: 'x' },
        channels: ['push'],
      }),
    );
    expect(result).toEqual({ email: false, pushes: 0 });
    expect(push.received).toEqual([]);
    expect(
      await testDb.db.select().from(pushSubscriptions).where(eq(pushSubscriptions.id, row.id)),
    ).toEqual([]);
  });

  it('skips disabled accounts and honours the person’s settings and the caller’s channels', async () => {
    const user = await insertUser(testDb.db);
    await insertSubscription(user.id, await insertSession(user.id));
    const job = (channels: DeliverNotificationJob['channels']): DeliverNotificationJob => ({
      notificationId: uuidv7(),
      userId: user.id,
      type: 'test.ping',
      companyId: null,
      payload: { name: 'x' },
      channels,
    });
    const deliver = (input: DeliverNotificationJob) =>
      asSystem(() => worker.get(NotificationDelivery).deliver(input));
    await testDb.db
      .insert(notificationPreferences)
      .values({ userId: user.id, type: 'test.ping', email: false, push: false });
    expect(await deliver(job(null))).toEqual({ email: false, pushes: 0 });
    await testDb.db
      .update(notificationPreferences)
      .set({ email: null, push: null })
      .where(eq(notificationPreferences.userId, user.id));
    expect(await deliver(job(['in_app']))).toEqual({ email: false, pushes: 0 });
    expect(await deliver(job(['push']))).toEqual({ email: false, pushes: 1 });
    await testDb.db.update(users).set({ status: 'disabled' }).where(eq(users.id, user.id));
    expect(await deliver(job(null))).toEqual({ email: false, pushes: 0, skipped: 'user_inactive' });
  });
});

describe('the purge (PLT-04)', () => {
  it('deletes notifications older than 180 days in the group context, audited once', async () => {
    const user = await insertUser(testDb.db);
    const old = uuidv7();
    const recent = uuidv7();
    await asSystem(() =>
      testDb.dbContext.transaction((tx) =>
        tx.insert(notifications).values([
          {
            id: old,
            userId: user.id,
            type: 'test.ping',
            payload: {},
            createdAt: new Date(Date.now() - 181 * 24 * 3600_000),
          },
          { id: recent, userId: user.id, type: 'test.ping', payload: {} },
        ]),
      ),
    );
    const result = await asSystem(() => worker.get(NotificationsPurge).run());
    expect(result.purged).toBeGreaterThanOrEqual(1);
    expect((await ownNotifications(user.id)).map((row) => row.id)).toEqual([recent]);
    const entries = await asSystem(() =>
      testDb.dbContext.withGroupScope((tx) =>
        tx
          .select()
          .from(auditLogs)
          .where(and(eq(auditLogs.entityType, 'notification'), eq(auditLogs.action, 'purge'))),
      ),
    );
    expect(entries.length).toBeGreaterThanOrEqual(1);
    expect(entries[0]?.actorType).toBe('system');
  });
});
