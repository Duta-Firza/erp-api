import { GetBucketCorsCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import type { INestApplicationContext } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runStorageSetup } from '../../../src/cli/commands/storage-setup.command';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import type { AppEnv } from '../../../src/config/env';
import { auditLogs, files } from '../../../src/db/schema';
import { EmailService } from '../../../src/platform/email/email.service';
import { FilesCleanup } from '../../../src/platform/storage/jobs/files-cleanup';
import {
  APP_ORIGIN,
  asSession,
  createApiTestApp,
  type InjectResponse,
  insertUserWithPassword,
  signIn,
} from '../../support/api';
import { type CompanyFixture, type Member, setUpCompany } from '../../support/company-fixture';
import {
  asSystem,
  asUser,
  createTestDb,
  grantGroupRole,
  insertUser,
  type TestDb,
  uniqueEmail,
} from '../../support/db';
import { type Garage, startGarage } from '../../support/garage';
import { createIsolatedDatabase, type IsolatedDatabase } from '../../support/isolated-database';
import { type Mailpit, startMailpit } from '../../support/mailpit';
import { sqlStateOf } from '../../support/pg';
import { expectTenantIsolation } from '../../support/tenant-isolation';
import { redisUrlWithDb, startTestWorker } from '../../support/worker';

/** A 1×1 PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const PDF = Buffer.from('%PDF-1.4\n%test attachment\n');
const REDIS_DB = 9;

let database: IsolatedDatabase;
let garage: Garage;
let env: Partial<AppEnv>;
let app: NestFastifyApplication;
let testDb: TestDb;
let superAdmin: Member;
let a: CompanyFixture;
let b: CompanyFixture;

beforeAll(async () => {
  // Own database: these tests change the group logo.
  database = await createIsolatedDatabase();
  garage = await startGarage();
  env = { ...garage.env, REDIS_URL: redisUrlWithDb(REDIS_DB) };
  app = await createApiTestApp({ databaseUrl: database.appUrl, env });
  testDb = createTestDb(database.appUrl);
  const admin = await insertUserWithPassword(testDb.db, { fullName: 'Super Admin' });
  await grantGroupRole(testDb.db, admin.id);
  superAdmin = { id: admin.id, email: admin.email, token: await signIn(app, admin.email) };
  a = await setUpCompany(app, testDb);
  b = await setUpCompany(app, testDb);
});

afterAll(async () => {
  await app?.close();
  await testDb?.close();
  await garage?.stop();
  await database?.drop();
});

const code = (response: InjectResponse) => problemSchema.parse(response.json()).code;

function post(who: { token: string }, url: string, payload?: object) {
  return asSession(app, who.token, {
    method: 'POST',
    url,
    ...(payload === undefined ? {} : { payload }),
  });
}

interface Upload {
  uploadId: string;
  url: string;
  headers: Record<string, string>;
}

/** Starts an upload, PUTs `body` to storage like a browser, and completes it. */
async function upload(
  who: { token: string },
  request: { purpose: string; mimeType: string; fileName?: string; companyId?: string },
  body: Buffer,
): Promise<InjectResponse> {
  const started = await post(who, '/api/v1/files/uploads', {
    fileName: 'file.bin',
    sizeBytes: body.length,
    ...request,
  });
  expect(started.statusCode, started.body).toBe(201);
  const { uploadId, url, headers } = started.json<Upload>();
  const put = await fetch(url, { method: 'PUT', headers, body });
  expect(put.status, await put.text()).toBe(200);
  return post(who, `/api/v1/files/uploads/${uploadId}/complete`);
}

async function uploadId(response: InjectResponse): Promise<string> {
  expect(response.statusCode, response.body).toBe(201);
  return response.json<{ id: string }>().id;
}

async function objectExists(key: string): Promise<boolean> {
  try {
    await garage.client.send(new HeadObjectCommand({ Bucket: garage.env.S3_BUCKET, Key: key }));
    return true;
  } catch {
    return false;
  }
}

async function fileRow(id: string, companyId: string | null) {
  const [row] =
    companyId === null
      ? await testDb.db.select().from(files).where(eq(files.id, id))
      : await asSystem(() =>
          testDb.dbContext.withTenant(companyId, (tx) =>
            tx.select().from(files).where(eq(files.id, id)),
          ),
        );
  return row;
}

describe('uploads (PLT-02)', () => {
  it('uploads the group logo through a presigned PUT, then shows it everywhere', async () => {
    const started = await post(superAdmin, '/api/v1/files/uploads', {
      purpose: 'group_logo',
      fileName: 'Logo Grup.png',
      mimeType: 'image/png',
      sizeBytes: PNG.length,
    });
    expect(started.statusCode).toBe(201);
    const intent = started.json<Upload & { expiresAt: string }>();
    expect(intent.headers).toEqual({ 'Content-Type': 'image/png' });
    expect(new Date(intent.expiresAt).getTime() - Date.now()).toBeGreaterThan(9 * 60_000);
    expect(intent.url).toContain(`/tmp/${intent.uploadId}`);
    expect(
      (await fetch(intent.url, { method: 'PUT', headers: intent.headers, body: PNG })).status,
    ).toBe(200);

    const completed = await post(superAdmin, `/api/v1/files/uploads/${intent.uploadId}/complete`);
    expect(completed.statusCode, completed.body).toBe(201);
    const { id, url } = completed.json<{ id: string; url: string }>();
    const downloaded = await fetch(url);
    expect(Buffer.from(await downloaded.arrayBuffer()).equals(PNG)).toBe(true);
    expect(downloaded.headers.get('content-type')).toBe('image/png');

    const row = await fileRow(id, null);
    expect(row).toMatchObject({
      purpose: 'group_logo',
      companyId: null,
      ownerUserId: superAdmin.id,
      storageKey: `shared/group_logo/${id}`,
      originalName: 'Logo Grup.png',
      mimeType: 'image/png',
      sizeBytes: PNG.length,
    });
    expect(await objectExists(`tmp/${intent.uploadId}`)).toBe(false);

    const saved = await asSession(app, superAdmin.token, {
      method: 'PATCH',
      url: '/api/v1/group/settings',
      payload: { logoFileId: id },
    });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json()).toMatchObject({ logoFileId: id, logoUrl: expect.any(String) });
    const branding = await app.inject({ method: 'GET', url: '/api/v1/branding' });
    const logoUrl = branding.json<{ logoUrl: string }>().logoUrl;
    expect(Buffer.from(await (await fetch(logoUrl)).arrayBuffer()).equals(PNG)).toBe(true);

    // Replacing the logo soft-deletes the previous file.
    const second = await uploadId(
      await upload(superAdmin, { purpose: 'group_logo', mimeType: 'image/png' }, PNG),
    );
    await asSession(app, superAdmin.token, {
      method: 'PATCH',
      url: '/api/v1/group/settings',
      payload: { logoFileId: second },
    });
    expect((await fileRow(id, null))?.deletedAt).toBeInstanceOf(Date);
    const audit = await asSystem(() =>
      testDb.dbContext.withGroupScope((tx) =>
        tx
          .select({ action: auditLogs.action, entityId: auditLogs.entityId })
          .from(auditLogs)
          .where(eq(auditLogs.entityType, 'file'))
          .orderBy(auditLogs.occurredAt, auditLogs.id),
      ),
    );
    expect(audit.filter((entry) => entry.entityId === id).map((entry) => entry.action)).toEqual([
      'create',
      'delete',
    ]);
    const settingsAudit = await asSystem(() =>
      testDb.dbContext.withGroupScope((tx) =>
        tx
          .select({ changes: auditLogs.changes })
          .from(auditLogs)
          .where(and(eq(auditLogs.entityType, 'group_settings'), eq(auditLogs.action, 'update')))
          .orderBy(auditLogs.occurredAt, auditLogs.id),
      ),
    );
    expect(settingsAudit.at(-1)?.changes).toEqual({ logoFileId: { from: id, to: second } });

    // A stale or wrong file is refused; null removes the logo.
    const stale = await asSession(app, superAdmin.token, {
      method: 'PATCH',
      url: '/api/v1/group/settings',
      payload: { logoFileId: id },
    });
    expect(stale.statusCode).toBe(422);
    expect(code(stale)).toBe('FILE_NOT_FOUND');
    const removed = await asSession(app, superAdmin.token, {
      method: 'PATCH',
      url: '/api/v1/group/settings',
      payload: { logoFileId: null },
    });
    expect(removed.json()).toMatchObject({ logoFileId: null, logoUrl: null });
    await asSession(app, superAdmin.token, {
      method: 'PATCH',
      url: '/api/v1/group/settings',
      payload: {
        logoFileId: await uploadId(
          await upload(superAdmin, { purpose: 'group_logo', mimeType: 'image/png' }, PNG),
        ),
      },
    });
  });

  it('refuses a disallowed type or size before any upload', async () => {
    const tooLarge = await post(superAdmin, '/api/v1/files/uploads', {
      purpose: 'group_logo',
      fileName: 'big.png',
      mimeType: 'image/png',
      sizeBytes: 2 * 1024 * 1024 + 1,
    });
    expect(tooLarge.statusCode).toBe(422);
    expect(tooLarge.json()).toMatchObject({
      code: 'FILE_TOO_LARGE',
      errors: [{ path: 'sizeBytes' }],
    });
    const wrongType = await post(superAdmin, '/api/v1/files/uploads', {
      purpose: 'group_logo',
      fileName: 'doc.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 100,
    });
    expect(wrongType.json()).toMatchObject({
      code: 'FILE_TYPE_NOT_ALLOWED',
      errors: [{ path: 'mimeType' }],
    });
    const svg = await post(superAdmin, '/api/v1/files/uploads', {
      purpose: 'avatar',
      fileName: 'x.svg',
      mimeType: 'image/svg+xml',
      sizeBytes: 100,
    });
    expect(code(svg)).toBe('VALIDATION_FAILED');
  });

  it('deletes an upload whose content or size does not match', async () => {
    const started = await post(a.hr, '/api/v1/files/uploads', {
      purpose: 'attachment',
      companyId: a.companyId,
      fileName: 'surat.pdf',
      mimeType: 'application/pdf',
      sizeBytes: PNG.length,
    });
    const intent = started.json<Upload>();
    await fetch(intent.url, { method: 'PUT', headers: intent.headers, body: PNG });
    const mismatch = await post(a.hr, `/api/v1/files/uploads/${intent.uploadId}/complete`);
    expect(mismatch.statusCode).toBe(422);
    expect(code(mismatch)).toBe('FILE_CONTENT_MISMATCH');
    expect(await objectExists(`tmp/${intent.uploadId}`)).toBe(false);
    // The intent is gone too.
    expect(code(await post(a.hr, `/api/v1/files/uploads/${intent.uploadId}/complete`))).toBe(
      'UPLOAD_NOT_FOUND',
    );

    const sized = await post(a.hr, '/api/v1/files/uploads', {
      purpose: 'attachment',
      companyId: a.companyId,
      fileName: 'surat.pdf',
      mimeType: 'application/pdf',
      sizeBytes: PDF.length + 10,
    });
    const sizedIntent = sized.json<Upload>();
    await fetch(sizedIntent.url, { method: 'PUT', headers: sizedIntent.headers, body: PDF });
    expect(code(await post(a.hr, `/api/v1/files/uploads/${sizedIntent.uploadId}/complete`))).toBe(
      'FILE_CONTENT_MISMATCH',
    );
  });

  it('needs the upload in storage and only completes your own', async () => {
    const started = await post(a.hr, '/api/v1/files/uploads', {
      purpose: 'avatar',
      fileName: 'me.png',
      mimeType: 'image/png',
      sizeBytes: PNG.length,
    });
    const intent = started.json<Upload>();
    const early = await post(a.hr, `/api/v1/files/uploads/${intent.uploadId}/complete`);
    expect(early.statusCode).toBe(422);
    expect(code(early)).toBe('UPLOAD_INCOMPLETE');
    await fetch(intent.url, { method: 'PUT', headers: intent.headers, body: PNG });
    const stolen = await post(a.admin, `/api/v1/files/uploads/${intent.uploadId}/complete`);
    expect(stolen.statusCode).toBe(404);
    expect(code(stolen)).toBe('UPLOAD_NOT_FOUND');
    expect((await post(a.hr, `/api/v1/files/uploads/${intent.uploadId}/complete`)).statusCode).toBe(
      201,
    );
  });

  it('checks the right for each purpose', async () => {
    const start = (who: Member, payload: object) =>
      post(who, '/api/v1/files/uploads', {
        fileName: 'f.png',
        mimeType: 'image/png',
        sizeBytes: 10,
        ...payload,
      });
    // Group logo and company logos need group permissions.
    expect(code(await start(a.admin, { purpose: 'group_logo' }))).toBe('FORBIDDEN');
    expect(code(await start(a.admin, { purpose: 'company_logo', companyId: a.companyId }))).toBe(
      'FORBIDDEN',
    );
    expect(
      (await start(superAdmin, { purpose: 'company_logo', companyId: a.companyId })).statusCode,
    ).toBe(201);
    expect(code(await start(superAdmin, { purpose: 'company_logo' }))).toBe('COMPANY_REQUIRED');
    // Attachments need membership of the company.
    expect((await start(a.hr, { purpose: 'attachment', companyId: a.companyId })).statusCode).toBe(
      201,
    );
    expect(code(await start(a.outsider, { purpose: 'attachment', companyId: a.companyId }))).toBe(
      'FORBIDDEN',
    );
    expect(code(await start(b.hr, { purpose: 'attachment', companyId: a.companyId }))).toBe(
      'FORBIDDEN',
    );
    // Avatars need a session only.
    expect((await start(a.outsider, { purpose: 'avatar' })).statusCode).toBe(201);
    const anonymous = await app.inject({
      method: 'POST',
      url: '/api/v1/files/uploads',
      headers: { origin: APP_ORIGIN },
      payload: { purpose: 'avatar', fileName: 'f.png', mimeType: 'image/png', sizeBytes: 10 },
    });
    expect(anonymous.statusCode).toBe(401);
  });
});

describe('company logos and download URLs (PLT-02)', () => {
  it('sets a company logo and shows it in company responses and /me', async () => {
    const logo = await uploadId(
      await upload(
        superAdmin,
        { purpose: 'company_logo', companyId: a.companyId, mimeType: 'image/png' },
        PNG,
      ),
    );
    expect((await fileRow(logo, a.companyId))?.storageKey).toBe(
      `company/${a.companyId}/company_logo/${logo}`,
    );
    const wrongCompany = await asSession(app, superAdmin.token, {
      method: 'PATCH',
      url: `/api/v1/group/companies/${b.companyId}`,
      payload: { logoFileId: logo },
    });
    expect(wrongCompany.statusCode).toBe(422);
    expect(code(wrongCompany)).toBe('FILE_NOT_FOUND');

    const saved = await asSession(app, superAdmin.token, {
      method: 'PATCH',
      url: `/api/v1/group/companies/${a.companyId}`,
      payload: { logoFileId: logo },
    });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json()).toMatchObject({ logoFileId: logo, logoUrl: expect.any(String) });
    const listed = await asSession(app, superAdmin.token, {
      method: 'GET',
      url: '/api/v1/group/companies?limit=100',
    });
    const inList = listed
      .json<{ data: { id: string; logoUrl: string | null }[] }>()
      .data.find((company) => company.id === a.companyId);
    expect(Buffer.from(await (await fetch(inList?.logoUrl ?? '')).arrayBuffer()).equals(PNG)).toBe(
      true,
    );
    const me = await asSession(app, a.hr.token, { method: 'GET', url: '/api/v1/me' });
    expect(
      me
        .json<{ companies: { id: string; logoUrl: string | null }[] }>()
        .companies.find((company) => company.id === a.companyId)?.logoUrl,
    ).toEqual(expect.any(String));
    const own = await a.call(a.hr, 'GET', '/api/v1/company');
    expect(own.json()).toMatchObject({ logoFileId: logo, logoUrl: expect.any(String) });
  });

  it('gives company files to members only, and shared images to anyone signed in', async () => {
    const attachment = await uploadId(
      await upload(
        a.hr,
        {
          purpose: 'attachment',
          companyId: a.companyId,
          mimeType: 'application/pdf',
          fileName: 'Surat cuti.pdf',
        },
        PDF,
      ),
    );
    const member = await asSession(app, a.admin.token, {
      method: 'GET',
      url: `/api/v1/files/${attachment}/url`,
    });
    expect(member.statusCode).toBe(200);
    const download = await fetch(member.json<{ url: string }>().url);
    expect(download.headers.get('content-disposition')).toContain(
      "filename*=UTF-8''Surat%20cuti.pdf",
    );
    expect(download.headers.get('content-disposition')).toMatch(/^attachment;/);
    expect(Buffer.from(await download.arrayBuffer()).equals(PDF)).toBe(true);
    // Super admins can open every company.
    expect(
      (
        await asSession(app, superAdmin.token, {
          method: 'GET',
          url: `/api/v1/files/${attachment}/url`,
        })
      ).statusCode,
    ).toBe(200);
    for (const who of [a.outsider, b.hr]) {
      const refused = await asSession(app, who.token, {
        method: 'GET',
        url: `/api/v1/files/${attachment}/url`,
      });
      expect(refused.statusCode).toBe(404);
    }

    const avatar = await uploadId(
      await upload(a.outsider, { purpose: 'avatar', mimeType: 'image/png' }, PNG),
    );
    const shared = await asSession(app, b.hr.token, {
      method: 'GET',
      url: `/api/v1/files/${avatar}/url`,
    });
    expect(shared.statusCode).toBe(200);
  });
});

describe('files RLS (PLT-02)', () => {
  it('isolates company rows between tenants', async () => {
    await expectTenantIsolation(testDb, files, async (companyId, tx) => {
      const [row] = await tx
        .insert(files)
        .values({
          companyId,
          purpose: 'attachment',
          storageKey: `company/${companyId}/attachment/${crypto.randomUUID()}`,
          originalName: 'x.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 1,
        })
        .returning({ id: files.id });
      return row?.id ?? '';
    });
  });

  it('lets anyone read shared rows, and only the owner or the group context update them', async () => {
    const owner = await insertUser(testDb.db, { email: uniqueEmail('owner') });
    const other = await insertUser(testDb.db, { email: uniqueEmail('other') });
    const [row] = await asUser(owner.id, () =>
      testDb.dbContext.transaction((tx) =>
        tx
          .insert(files)
          .values({
            ownerUserId: owner.id,
            purpose: 'avatar',
            storageKey: `shared/avatar/${crypto.randomUUID()}`,
            originalName: 'me.png',
            mimeType: 'image/png',
            sizeBytes: 1,
          })
          .returning({ id: files.id }),
      ),
    );
    const id = row?.id ?? '';
    const softDelete = (tx: Parameters<Parameters<TestDb['dbContext']['transaction']>[0]>[0]) =>
      tx
        .update(files)
        .set({ deletedAt: new Date() })
        .where(eq(files.id, id))
        .returning({ id: files.id });

    expect(
      await asUser(other.id, () =>
        testDb.dbContext.withSelf((tx) =>
          tx.select({ id: files.id }).from(files).where(eq(files.id, id)),
        ),
      ),
    ).toEqual([{ id }]);
    expect(await asUser(other.id, () => testDb.dbContext.withSelf(softDelete))).toEqual([]);
    expect(
      await asUser(other.id, () => testDb.dbContext.withTenant(a.companyId, softDelete)),
    ).toEqual([]);
    // The owner, in the self context, may soft-delete it (an avatar, PPL-05).
    expect(await asUser(owner.id, () => testDb.dbContext.withSelf(softDelete))).toEqual([{ id }]);
    expect(await asSystem(() => testDb.dbContext.withGroupScope(softDelete))).toEqual([{ id }]);
    const remove = asSystem(() =>
      testDb.dbContext.withGroupScope((tx) => tx.delete(files).where(eq(files.id, id))),
    );
    expect(await sqlStateOf(remove)).toBe('42501');
  });
});

describe('storage housekeeping (PLT-02)', () => {
  let worker: INestApplicationContext;
  let mailpit: Mailpit;

  beforeAll(async () => {
    mailpit = await startMailpit();
    worker = await startTestWorker(REDIS_DB, {
      ...env,
      DATABASE_URL: database.appUrl,
      SMTP_HOST: mailpit.host,
      SMTP_PORT: mailpit.smtpPort,
    });
  });

  afterAll(async () => {
    await worker?.close();
    await mailpit?.stop();
  });

  it('deletes stale temporary uploads and purges files deleted 30 days ago', async () => {
    const started = await post(a.hr, '/api/v1/files/uploads', {
      purpose: 'avatar',
      fileName: 'never.png',
      mimeType: 'image/png',
      sizeBytes: PNG.length,
    });
    const intent = started.json<Upload>();
    await fetch(intent.url, { method: 'PUT', headers: intent.headers, body: PNG });
    const deleted = await uploadId(
      await upload(
        a.hr,
        { purpose: 'attachment', companyId: a.companyId, mimeType: 'application/pdf' },
        PDF,
      ),
    );
    const row = await fileRow(deleted, a.companyId);
    await asSystem(() =>
      testDb.dbContext.withTenant(a.companyId, (tx) =>
        tx
          .update(files)
          .set({ deletedAt: new Date(Date.now() - 31 * 24 * 3600_000) })
          .where(eq(files.id, deleted)),
      ),
    );

    const cleanup = worker.get(FilesCleanup);
    // Today: the temporary object is younger than 24 hours and stays.
    await asSystem(() => cleanup.run());
    expect(await objectExists(`tmp/${intent.uploadId}`)).toBe(true);
    expect(await objectExists(row?.storageKey ?? '')).toBe(false);
    expect((await fileRow(deleted, a.companyId))?.purgedAt).toBeInstanceOf(Date);
    // A day later it is gone.
    const result = await asSystem(() => cleanup.run(new Date(Date.now() + 25 * 3600_000)));
    expect(result.temporaryDeleted).toBeGreaterThanOrEqual(1);
    expect(await objectExists(`tmp/${intent.uploadId}`)).toBe(false);
  });

  it('embeds the group logo inline in emails', async () => {
    const to = uniqueEmail('logo');
    await worker.get(EmailService).send({ template: 'email_test', to, locale: 'en', data: {} });
    const message = await mailpit.waitForMessage(to);
    expect(message.HTML).toContain('src="cid:group-logo"');
    expect(message.Inline).toEqual([
      expect.objectContaining({ ContentID: 'group-logo', ContentType: 'image/png' }),
    ]);
  });

  it('sets the bucket CORS rule for the app origin (storage:setup)', async () => {
    const lines: string[] = [];
    await runStorageSetup(
      worker,
      { APP_ORIGIN, S3_BUCKET: garage.env.S3_BUCKET },
      {
        out: (line) => lines.push(line),
      },
    );
    await runStorageSetup(
      worker,
      { APP_ORIGIN, S3_BUCKET: garage.env.S3_BUCKET },
      {
        out: (line) => lines.push(line),
      },
    );
    expect(lines).toHaveLength(2);
    const cors = await garage.client.send(
      new GetBucketCorsCommand({ Bucket: garage.env.S3_BUCKET }),
    );
    expect(cors.CORSRules).toEqual([
      expect.objectContaining({ AllowedOrigins: [APP_ORIGIN], AllowedMethods: ['PUT', 'GET'] }),
    ]);
  });
});
