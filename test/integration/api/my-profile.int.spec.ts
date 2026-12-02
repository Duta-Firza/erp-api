import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import { auditLogs, files, users } from '../../../src/db/schema';
import { PasswordHasher } from '../../../src/iam/passwords/password-hasher';
import {
  APP_ORIGIN,
  asSession,
  createApiTestApp,
  type InjectResponse,
  insertUserWithPassword,
  signIn,
  TEST_PASSWORD,
} from '../../support/api';
import { type CompanyFixture, type Member, setUpCompany } from '../../support/company-fixture';
import { asSystem, createTestDb, type TestDb, uniqueEmail, uniqueSuffix } from '../../support/db';
import { type Garage, startGarage } from '../../support/garage';

/** A 1×1 PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const PDF = Buffer.from('%PDF-1.4\n%test attachment\n');

let garage: Garage;
let app: NestFastifyApplication;
let testDb: TestDb;
let a: CompanyFixture;
let b: CompanyFixture;

beforeAll(async () => {
  garage = await startGarage();
  app = await createApiTestApp({ env: garage.env });
  testDb = createTestDb(inject('databaseUrl'));
  a = await setUpCompany(app, testDb);
  b = await setUpCompany(app, testDb);
});

afterAll(async () => {
  await app?.close();
  await testDb?.close();
  await garage?.stop();
});

const code = (response: InjectResponse) => problemSchema.parse(response.json()).code;

interface MeUser {
  id: string;
  email: string;
  fullName: string;
  locale: 'id' | 'en';
  avatarUrl: string | null;
  phone: string | null;
  showPhoneInDirectory: boolean;
}

function patchMe(who: { token: string }, payload: unknown): Promise<InjectResponse> {
  return asSession(app, who.token, { method: 'PATCH', url: '/api/v1/me', payload });
}

async function me(who: { token: string }): Promise<MeUser> {
  const response = await asSession(app, who.token, { method: 'GET', url: '/api/v1/me' });
  expect(response.statusCode, response.body).toBe(200);
  return response.json<{ user: MeUser }>().user;
}

async function newUser(fullName = 'Profile User'): Promise<Member> {
  const user = await insertUserWithPassword(testDb.db, { fullName });
  return { id: user.id, email: user.email, token: await signIn(app, user.email) };
}

/** Starts an upload, PUTs `body` like a browser and completes it. Returns the file ID. */
async function upload(
  who: { token: string },
  request: { purpose: string; mimeType: string; companyId?: string },
  body: Buffer,
): Promise<string> {
  const started = await asSession(app, who.token, {
    method: 'POST',
    url: '/api/v1/files/uploads',
    payload: { fileName: 'photo.png', sizeBytes: body.length, ...request },
  });
  expect(started.statusCode, started.body).toBe(201);
  const intent = started.json<{ uploadId: string; url: string; headers: Record<string, string> }>();
  expect((await fetch(intent.url, { method: 'PUT', headers: intent.headers, body })).status).toBe(
    200,
  );
  const completed = await asSession(app, who.token, {
    method: 'POST',
    url: `/api/v1/files/uploads/${intent.uploadId}/complete`,
  });
  expect(completed.statusCode, completed.body).toBe(201);
  return completed.json<{ id: string }>().id;
}

const avatar = (who: { token: string }) =>
  upload(who, { purpose: 'avatar', mimeType: 'image/png' }, PNG);

async function sharedFile(id: string) {
  const [row] = await testDb.db.select().from(files).where(eq(files.id, id));
  return row;
}

/** Group-level `user` entries of the user (PPL-05 audits without a company). */
function userEntries(userId: string, action: string) {
  return asSystem(() =>
    testDb.dbContext.withGroupScope((tx) =>
      tx
        .select()
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.entityType, 'user'),
            eq(auditLogs.entityId, userId),
            eq(auditLogs.action, action),
          ),
        )
        .orderBy(auditLogs.occurredAt, auditLogs.id),
    ),
  );
}

describe('GET and PATCH /api/v1/me (PPL-05)', () => {
  it('returns the profile fields on /me', async () => {
    const user = await newUser('Fresh Profile');
    expect(await me(user)).toEqual({
      id: user.id,
      email: user.email,
      fullName: 'Fresh Profile',
      locale: 'id',
      avatarUrl: null,
      phone: null,
      showPhoneInDirectory: false,
    });
  });

  it('updates the name, phone, language and directory setting, audited with the diff', async () => {
    const user = await newUser('Before Name');
    const response = await patchMe(user, {
      fullName: '  After Name ',
      phone: '0812-3456-7890',
      locale: 'en',
      showPhoneInDirectory: true,
    });
    expect(response.statusCode, response.body).toBe(200);
    const expected = {
      id: user.id,
      email: user.email,
      fullName: 'After Name',
      locale: 'en',
      avatarUrl: null,
      phone: '+6281234567890',
      showPhoneInDirectory: true,
    };
    expect(response.json()).toEqual(expected);
    expect(await me(user)).toEqual(expected);

    const [entry] = await userEntries(user.id, 'update');
    expect(entry).toMatchObject({
      companyId: null,
      actorType: 'user',
      actorUserId: user.id,
      changes: {
        fullName: { from: 'Before Name', to: 'After Name' },
        phone: { from: null, to: '+6281234567890' },
        locale: { from: 'id', to: 'en' },
        showPhoneInDirectory: { from: false, to: true },
      },
    });

    // Clearing the phone with null; a no-op patch writes nothing.
    const cleared = await patchMe(user, { phone: null });
    expect(cleared.json<MeUser>().phone).toBeNull();
    const noop = await patchMe(user, { locale: 'en', showPhoneInDirectory: true });
    expect(noop.statusCode).toBe(200);
    expect(await userEntries(user.id, 'update')).toHaveLength(2);
  });

  it('refuses an empty body, unknown fields and invalid values', async () => {
    const user = await newUser();
    for (const payload of [
      {},
      { email: uniqueEmail() },
      { fullName: 'A' },
      { phone: '12345' },
      { locale: 'fr' },
      { avatarFileId: 'nope' },
      { showPhoneInDirectory: 'yes' },
    ]) {
      const response = await patchMe(user, payload);
      expect(response.statusCode, JSON.stringify(payload)).toBe(422);
      expect(code(response)).toBe('VALIDATION_FAILED');
    }
    expect(await userEntries(user.id, 'update')).toHaveLength(0);
  });

  it('needs a session and the app Origin', async () => {
    const user = await newUser();
    const anonymous = await app.inject({
      method: 'PATCH',
      url: '/api/v1/me',
      headers: { origin: APP_ORIGIN },
      payload: { locale: 'en' },
    });
    expect(anonymous.statusCode).toBe(401);
    const foreign = await app.inject({
      method: 'PATCH',
      url: '/api/v1/me',
      cookies: { erp_session: user.token },
      headers: { origin: 'https://evil.example' },
      payload: { locale: 'en' },
    });
    expect(foreign.statusCode).toBe(403);
    expect(code(foreign)).toBe('ORIGIN_NOT_ALLOWED');
  });
});

describe('the profile photo (PPL-05)', () => {
  it('sets, replaces and removes the photo, soft-deleting the old file', async () => {
    const user = await newUser();
    const first = await avatar(user);
    const set = await patchMe(user, { avatarFileId: first });
    expect(set.statusCode, set.body).toBe(200);
    const avatarUrl = set.json<MeUser>().avatarUrl;
    expect(avatarUrl).toEqual(expect.any(String));
    expect(Buffer.from(await (await fetch(avatarUrl ?? '')).arrayBuffer()).equals(PNG)).toBe(true);
    expect((await me(user)).avatarUrl).toEqual(expect.any(String));

    const second = await avatar(user);
    const replaced = await patchMe(user, { avatarFileId: second });
    expect(replaced.statusCode, replaced.body).toBe(200);
    expect((await sharedFile(first))?.deletedAt).toBeInstanceOf(Date);
    expect((await sharedFile(second))?.deletedAt).toBeNull();

    const removed = await patchMe(user, { avatarFileId: null });
    expect(removed.json<MeUser>().avatarUrl).toBeNull();
    expect((await sharedFile(second))?.deletedAt).toBeInstanceOf(Date);

    const updates = await userEntries(user.id, 'update');
    expect(updates.map((entry) => entry.changes)).toEqual([
      { avatarFileId: { from: null, to: first } },
      { avatarFileId: { from: first, to: second } },
      { avatarFileId: { from: second, to: null } },
    ]);
    const deletes = await asSystem(() =>
      testDb.dbContext.withGroupScope((tx) =>
        tx
          .select({ entityId: auditLogs.entityId, metadata: auditLogs.metadata })
          .from(auditLogs)
          .where(and(eq(auditLogs.entityType, 'file'), eq(auditLogs.action, 'delete')))
          .orderBy(auditLogs.occurredAt, auditLogs.id),
      ),
    );
    expect(deletes).toEqual(
      expect.arrayContaining([
        { entityId: first, metadata: { purpose: 'avatar', reason: 'avatar_replaced' } },
        { entityId: second, metadata: { purpose: 'avatar', reason: 'avatar_removed' } },
      ]),
    );
  });

  it('refuses files that are not an unused avatar upload of the same user', async () => {
    const user = await newUser();
    const other = await newUser();
    const othersAvatar = await avatar(other);

    // A removed (soft-deleted) photo cannot come back.
    const removedPhoto = await avatar(user);
    await patchMe(user, { avatarFileId: removedPhoto });
    await patchMe(user, { avatarFileId: null });

    // A company file of the user (an attachment in a company they belong to).
    const hr = await a.call(a.hr, 'POST', '/api/v1/employees', {
      email: user.email,
      fullName: 'Ignored',
      employeeNo: `E-${uniqueSuffix(6)}`,
      employmentType: 'permanent',
      workArrangement: 'office',
      joinDate: '2026-01-05',
    });
    expect(hr.statusCode, hr.body).toBe(201);
    const attachment = await upload(
      user,
      { purpose: 'attachment', mimeType: 'application/pdf', companyId: a.companyId },
      PDF,
    );

    // An avatar of the user that another account uses already.
    const taken = await avatar(user);
    await testDb.db.update(users).set({ avatarFileId: taken }).where(eq(users.id, other.id));

    for (const fileId of [
      othersAvatar,
      removedPhoto,
      attachment,
      taken,
      '0190a6f0-0000-7000-8000-000000000000',
    ]) {
      const response = await patchMe(user, { avatarFileId: fileId });
      expect(response.statusCode, fileId).toBe(422);
      expect(response.json()).toMatchObject({
        code: 'FILE_NOT_FOUND',
        errors: [{ path: 'avatarFileId', code: 'FILE_NOT_FOUND' }],
      });
    }
    expect((await me(user)).avatarUrl).toBeNull();
  });
});

describe('one profile in every company (PPL-05)', () => {
  it('shows the name, phone and photo in both companies’ employee records', async () => {
    const email = uniqueEmail('two.companies');
    const ids: Record<'a' | 'b', string> = { a: '', b: '' };
    for (const [key, fixture] of [
      ['a', a],
      ['b', b],
    ] as const) {
      const created = await fixture.call(fixture.hr, 'POST', '/api/v1/employees', {
        email,
        fullName: 'Two Companies',
        employeeNo: `E-${uniqueSuffix(6)}`,
        employmentType: 'permanent',
        workArrangement: 'office',
        joinDate: '2026-01-05',
      });
      expect(created.statusCode, created.body).toBe(201);
      ids[key] = created.json<{ id: string }>().id;
    }
    const [account] = await testDb.db.select().from(users).where(eq(users.email, email));
    await testDb.db
      .update(users)
      .set({ passwordHash: await new PasswordHasher().hash(TEST_PASSWORD) })
      .where(eq(users.email, email));
    const person = { token: await signIn(app, email) };

    const photo = await avatar(person);
    const response = await patchMe(person, {
      fullName: 'Renamed Person',
      phone: '+62 811 0000 2222',
      avatarFileId: photo,
    });
    expect(response.statusCode, response.body).toBe(200);

    for (const [key, fixture] of [
      ['a', a],
      ['b', b],
    ] as const) {
      const detail = await fixture.call(fixture.hr, 'GET', `/api/v1/employees/${ids[key]}`);
      expect(detail.json()).toMatchObject({
        person: {
          id: account?.id,
          fullName: 'Renamed Person',
          phone: '+6281100002222',
          avatarUrl: expect.any(String),
        },
      });
      const list = await fixture.call(
        fixture.hr,
        'GET',
        `/api/v1/employees?query=${encodeURIComponent(email)}`,
      );
      expect(list.json<{ data: unknown[] }>().data).toEqual([
        expect.objectContaining({
          person: {
            id: account?.id,
            email,
            fullName: 'Renamed Person',
            avatarUrl: expect.any(String),
          },
        }),
      ]);
    }
  });
});
