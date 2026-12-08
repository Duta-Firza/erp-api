import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import { auditLogs, feedback, files } from '../../../src/db/schema';
import { FeedbackPurge } from '../../../src/platform/feedback/feedback-purge';
import {
  asSession,
  createApiTestApp,
  type InjectResponse,
  insertUserWithPassword,
  signIn,
} from '../../support/api';
import { type CompanyFixture, setUpCompany } from '../../support/company-fixture';
import { asSystem, asUser, createTestDb, grantGroupRole, type TestDb } from '../../support/db';
import { type Garage, startGarage } from '../../support/garage';
import { createIsolatedDatabase, type IsolatedDatabase } from '../../support/isolated-database';
import { withClient } from '../../support/pg';

/** A 1×1 PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const ANDROID =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36';
const MESSAGE = 'Tombol absen tidak muncul setelah saya login dari HP Andi.\nMohon dicek.';

interface Person {
  readonly id: string;
  readonly email: string;
  readonly token: string;
}

let database: IsolatedDatabase;
let garage: Garage;
let app: NestFastifyApplication;
let testDb: TestDb;
let company: CompanyFixture;
let reporter: Person;
let other: Person;
/** Two Group Super Admins, and a third who also sends feedback. */
let adminA: Person;
let adminB: Person;
let adminReporter: Person;

async function person(fullName: string, superAdmin = false): Promise<Person> {
  const user = await insertUserWithPassword(testDb.db, { fullName });
  if (superAdmin) {
    await grantGroupRole(testDb.db, user.id);
  }
  return { id: user.id, email: user.email, token: await signIn(app, user.email) };
}

beforeAll(async () => {
  // Own database: the notifications go to every Group Super Admin, so their number must be known.
  database = await createIsolatedDatabase();
  garage = await startGarage();
  app = await createApiTestApp({ databaseUrl: database.appUrl, env: garage.env });
  testDb = createTestDb(database.appUrl);
  company = await setUpCompany(app, testDb);
  reporter = { id: company.admin.id, email: company.admin.email, token: company.admin.token };
  other = await person('Other Person');
  adminA = await person('Admin A', true);
  adminB = await person('Admin B', true);
  adminReporter = await person('Admin Reporter', true);
});

afterAll(async () => {
  await app?.close();
  await testDb?.close();
  await garage?.stop();
  await database?.drop();
});

const code = (response: InjectResponse) => problemSchema.parse(response.json()).code;

function context(values: Record<string, unknown> = {}) {
  return {
    route: '/df/attendance',
    appVersion: '0.4.0',
    appRelease: 'abc123def456',
    viewport: { width: 390, height: 844 },
    displayMode: 'standalone',
    language: 'id',
    timezone: 'Asia/Jakarta',
    online: true,
    ...values,
  };
}

function send(who: { token: string }, body: Record<string, unknown>) {
  return asSession(app, who.token, {
    method: 'POST',
    url: '/api/v1/feedback',
    payload: body,
    headers: { 'user-agent': ANDROID },
  });
}

async function uploadScreenshot(who: { token: string }): Promise<string> {
  const started = await asSession(app, who.token, {
    method: 'POST',
    url: '/api/v1/files/uploads',
    payload: {
      purpose: 'feedback_attachment',
      fileName: 'tangkapan-layar.png',
      mimeType: 'image/png',
      sizeBytes: PNG.length,
    },
  });
  expect(started.statusCode, started.body).toBe(201);
  const { uploadId, url, headers } = started.json<{
    uploadId: string;
    url: string;
    headers: Record<string, string>;
  }>();
  const put = await fetch(url, { method: 'PUT', headers, body: PNG });
  expect(put.status).toBe(200);
  const completed = await asSession(app, who.token, {
    method: 'POST',
    url: `/api/v1/files/uploads/${uploadId}/complete`,
  });
  expect(completed.statusCode, completed.body).toBe(201);
  return completed.json<{ id: string }>().id;
}

async function created(response: InjectResponse): Promise<string> {
  expect(response.statusCode, response.body).toBe(201);
  return response.json<{ id: string }>().id;
}

/** Direct SQL as the superuser, past RLS: back-dating rows, reading every notification. */
function asSuperuser<T>(
  fn: (
    query: (text: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>,
  ) => Promise<T>,
) {
  return withClient(database.superuserUrl, (client) =>
    fn(async (text, values) => client.query(text, values)),
  );
}

/** The notifications of a type about one feedback item, for every recipient. */
async function sentAbout(type: string, feedbackId: string) {
  return asSuperuser(async (query) => {
    const result = await query(
      "select user_id, payload from notifications where type = $1 and payload->>'feedbackId' = $2",
      [type, feedbackId],
    );
    return result.rows.map((row) => ({
      userId: String(row.user_id),
      payload: row.payload as Record<string, unknown>,
    }));
  });
}

describe('POST /api/v1/feedback', () => {
  it('stores an item with its context and notifies the other Group Super Admins', async () => {
    const id = await created(
      await send(reporter, {
        category: 'bug',
        message: `  ${MESSAGE}  `,
        context: context({
          companyId: company.companyId,
          requestId: 'req-123',
          errorEventId: 'evt-9',
        }),
      }),
    );
    const [row] = await testDb.db.select().from(feedback).where(eq(feedback.id, id));
    expect(row).toMatchObject({
      reporterUserId: reporter.id,
      category: 'bug',
      message: MESSAGE,
      status: 'new',
      contextCompanyId: company.companyId,
      route: '/df/attendance',
      appVersion: '0.4.0',
      appRelease: 'abc123def456',
      userAgent: ANDROID,
      client: {
        viewport: { width: 390, height: 844 },
        displayMode: 'standalone',
        language: 'id',
        timezone: 'Asia/Jakarta',
        online: true,
        requestId: 'req-123',
        errorEventId: 'evt-9',
      },
      attachmentFileId: null,
      resolvedAt: null,
    });

    const audit = await asSystem(() =>
      testDb.dbContext.withGroupScope((tx) =>
        tx
          .select()
          .from(auditLogs)
          .where(and(eq(auditLogs.entityType, 'feedback'), eq(auditLogs.entityId, id))),
      ),
    );
    expect(audit).toEqual([
      expect.objectContaining({
        action: 'create',
        actorUserId: reporter.id,
        companyId: null,
        metadata: { category: 'bug', hasAttachment: false },
      }),
    ]);
    expect(JSON.stringify(audit)).not.toContain('Tombol absen');

    const forThis = await sentAbout('feedback.received', id);
    expect(forThis.map((item) => item.userId).sort()).toEqual(
      [adminA.id, adminB.id, adminReporter.id].sort(),
    );
    expect(forThis[0]?.payload).toEqual({
      feedbackId: id,
      category: 'bug',
      reporterName: 'Company Admin',
    });
    expect(JSON.stringify(forThis)).not.toContain('Tombol absen');
  });

  it('does not notify a reporter who is a Group Super Admin, and drops a company they cannot open', async () => {
    const id = await created(
      await send(adminReporter, {
        category: 'suggestion',
        message: 'Tolong tambahkan mode gelap di laporan.',
        context: context({ companyId: '0193a5f0-0000-7000-8000-0000000000ff' }),
      }),
    );
    expect((await sentAbout('feedback.received', id)).map((item) => item.userId).sort()).toEqual(
      [adminA.id, adminB.id].sort(),
    );
    const [row] = await testDb.db.select().from(feedback).where(eq(feedback.id, id));
    expect(row?.contextCompanyId).toBeNull();
  });

  it('refuses unknown fields and a route with a query string or fragment', async () => {
    const unknownField = await send(reporter, {
      category: 'bug',
      message: 'Pesan yang cukup panjang.',
      context: context(),
      extra: true,
    });
    expect(unknownField.statusCode).toBe(422);
    expect(code(unknownField)).toBe('VALIDATION_FAILED');
    for (const route of ['/df/employees?search=Andi', '/activate#token=abc']) {
      const response = await send(reporter, {
        category: 'bug',
        message: 'Pesan yang cukup panjang.',
        context: context({ route }),
      });
      expect(response.statusCode).toBe(422);
      expect(code(response)).toBe('VALIDATION_FAILED');
    }
    const short = await send(reporter, {
      category: 'bug',
      message: '  pendek  ',
      context: context(),
    });
    expect(code(short)).toBe('VALIDATION_FAILED');
  });

  it('accepts a screenshot of the reporter and keeps it out of the shared images', async () => {
    const fileId = await uploadScreenshot(reporter);
    const id = await created(
      await send(reporter, {
        category: 'bug',
        message: 'Lihat tangkapan layar ini, ya.',
        attachmentFileId: fileId,
        context: context(),
      }),
    );
    const [row] = await testDb.db.select().from(feedback).where(eq(feedback.id, id));
    expect(row?.attachmentFileId).toBe(fileId);

    // Never downloadable as a file, not even by its uploader.
    for (const who of [reporter, other, adminA]) {
      const url = await asSession(app, who.token, {
        method: 'GET',
        url: `/api/v1/files/${fileId}/url`,
      });
      expect(url.statusCode).toBe(404);
    }

    // RLS: invisible without a context (shared_read) and to another user, visible to the
    // uploader in the self context and in the group context.
    expect(await testDb.db.select().from(files).where(eq(files.id, fileId))).toEqual([]);
    const selfRows = (userId: string) =>
      asUser(userId, () =>
        testDb.dbContext.withSelf((tx) => tx.select().from(files).where(eq(files.id, fileId))),
      );
    expect(await selfRows(other.id)).toEqual([]);
    expect(await selfRows(reporter.id)).toHaveLength(1);
    const groupRows = await asSystem(() =>
      testDb.dbContext.withGroupScope((tx) => tx.select().from(files).where(eq(files.id, fileId))),
    );
    expect(groupRows).toEqual([
      expect.objectContaining({ purpose: 'feedback_attachment', companyId: null }),
    ]);
    expect(groupRows[0]?.storageKey).toBe(`group/feedback_attachment/${fileId}`);
  });

  it('refuses another user’s screenshot, a reused one and one older than an hour', async () => {
    const othersFile = await uploadScreenshot(other);
    const foreign = await send(reporter, {
      category: 'bug',
      message: 'Pakai file orang lain.',
      attachmentFileId: othersFile,
      context: context(),
    });
    expect(foreign.statusCode).toBe(422);
    expect(code(foreign)).toBe('FEEDBACK_ATTACHMENT_INVALID');

    const once = await uploadScreenshot(reporter);
    await created(
      await send(reporter, {
        category: 'bug',
        message: 'Pertama kali.',
        attachmentFileId: once,
        context: context(),
      }),
    );
    const reused = await send(reporter, {
      category: 'bug',
      message: 'Kedua kali, file yang sama.',
      attachmentFileId: once,
      context: context(),
    });
    expect(code(reused)).toBe('FEEDBACK_ATTACHMENT_INVALID');

    const old = await uploadScreenshot(other);
    await asSuperuser((query) =>
      query("update files set created_at = now() - interval '61 minutes' where id = $1", [old]),
    );
    const late = await send(other, {
      category: 'question',
      message: 'File ini sudah lama.',
      attachmentFileId: old,
      context: context(),
    });
    expect(code(late)).toBe('FEEDBACK_ATTACHMENT_INVALID');
  });

  it('allows 5 items an hour per user, then 429 with Retry-After', async () => {
    const sender = await person('Rajin Lapor');
    for (let index = 0; index < 5; index++) {
      await created(
        await send(sender, {
          category: 'question',
          message: `Pertanyaan nomor ${index + 1}.`,
          context: context(),
        }),
      );
    }
    const sixth = await send(sender, {
      category: 'question',
      message: 'Pertanyaan keenam.',
      context: context(),
    });
    expect(sixth.statusCode).toBe(429);
    expect(code(sixth)).toBe('RATE_LIMITED');
    expect(Number(sixth.headers['retry-after'])).toBeGreaterThan(3000);
    // A refused or invalid item does not count.
    const other2 = await person('Lain Lagi');
    const invalid = await send(other2, {
      category: 'bug',
      message: 'Lampiran salah.',
      attachmentFileId: '0193a5f0-0000-7000-8000-0000000000aa',
      context: context(),
    });
    expect(code(invalid)).toBe('FEEDBACK_ATTACHMENT_INVALID');
    for (let index = 0; index < 5; index++) {
      await created(
        await send(other2, {
          category: 'bug',
          message: `Laporan ke-${index + 1}.`,
          context: context(),
        }),
      );
    }
  });
});

describe('GET /api/v1/me/feedback', () => {
  it('lists the reporter’s own items without the internal note', async () => {
    const response = await asSession(app, reporter.token, {
      method: 'GET',
      url: '/api/v1/me/feedback?limit=2',
    });
    expect(response.statusCode, response.body).toBe(200);
    const body = response.json<{ data: Record<string, unknown>[]; nextCursor: string | null }>();
    expect(body.data).toHaveLength(2);
    expect(body.nextCursor).not.toBeNull();
    expect(Object.keys(body.data[0] ?? {}).sort()).toEqual(
      ['category', 'createdAt', 'excerpt', 'id', 'resolvedAt', 'status'].sort(),
    );
    const next = await asSession(app, reporter.token, {
      method: 'GET',
      url: `/api/v1/me/feedback?limit=50&cursor=${body.nextCursor}`,
    });
    const all = [...body.data, ...next.json<{ data: { excerpt: string }[] }>().data];
    expect(
      all.some(
        (item) => item.excerpt === 'Tombol absen tidak muncul setelah saya login dari HP Andi.',
      ),
    ).toBe(true);
    const theirs = await asSession(app, other.token, { method: 'GET', url: '/api/v1/me/feedback' });
    expect(theirs.statusCode).toBe(200);
    expect(JSON.stringify(theirs.json())).not.toContain('Tombol absen');
  });
});

describe('the group feedback inbox', () => {
  it('needs platform.feedback.read or .manage from a group role', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/v1/group/feedback' })).statusCode).toBe(
      401,
    );
    for (const url of ['/api/v1/group/feedback', '/api/v1/group/feedback/summary']) {
      for (const member of [company.admin, company.hr, other]) {
        const response = await asSession(app, member.token, { method: 'GET', url });
        expect(response.statusCode).toBe(403);
        expect(code(response)).toBe('FORBIDDEN');
      }
    }
    const patch = await asSession(app, company.admin.token, {
      method: 'PATCH',
      url: '/api/v1/group/feedback/0193a5f0-0000-7000-8000-0000000000aa',
      payload: { status: 'done' },
    });
    expect(patch.statusCode).toBe(403);
  });

  it('lists the open items newest first, with filters and counts', async () => {
    const list = await asSession(app, adminA.token, {
      method: 'GET',
      url: '/api/v1/group/feedback?limit=100',
    });
    expect(list.statusCode, list.body).toBe(200);
    const items = list.json<{
      data: {
        status: string;
        createdAt: string;
        reporter: { fullName: string };
        company: unknown;
        excerpt: string;
        hasAttachment: boolean;
      }[];
    }>().data;
    expect(items.length).toBeGreaterThan(5);
    expect(items.every((item) => item.status === 'new')).toBe(true);
    const times = items.map((item) => item.createdAt);
    expect([...times].sort().reverse()).toEqual(times);
    const first = items.find((item) => item.excerpt.startsWith('Tombol absen'));
    expect(first).toMatchObject({
      reporter: { fullName: 'Company Admin' },
      company: { id: company.companyId },
      excerpt: 'Tombol absen tidak muncul setelah saya login dari HP Andi. Mohon dicek.',
    });
    expect(items.some((item) => item.hasAttachment)).toBe(true);

    const byCompany = await asSession(app, adminA.token, {
      method: 'GET',
      url: `/api/v1/group/feedback?companyId=${company.companyId}`,
    });
    expect(byCompany.json<{ data: unknown[] }>().data).toHaveLength(1);
    const suggestions = await asSession(app, adminA.token, {
      method: 'GET',
      url: '/api/v1/group/feedback?category=suggestion',
    });
    expect(
      suggestions
        .json<{ data: { category: string }[] }>()
        .data.every((item) => item.category === 'suggestion'),
    ).toBe(true);
    const done = await asSession(app, adminA.token, {
      method: 'GET',
      url: '/api/v1/group/feedback?status=done',
    });
    expect(done.json<{ data: unknown[] }>().data).toEqual([]);

    const summary = await asSession(app, adminA.token, {
      method: 'GET',
      url: '/api/v1/group/feedback/summary',
    });
    expect(summary.json()).toEqual({ new: items.length, inReview: 0 });
  });

  it('refuses a reversed date range and one longer than a year', async () => {
    for (const query of [
      'from=2026-12-02T00:00:00Z&to=2026-12-01T00:00:00Z',
      'from=2025-01-01T00:00:00Z&to=2026-12-01T00:00:00Z',
    ]) {
      const response = await asSession(app, adminA.token, {
        method: 'GET',
        url: `/api/v1/group/feedback?${query}`,
      });
      expect(response.statusCode).toBe(422);
      expect(code(response)).toBe('VALIDATION_FAILED');
      expect(response.json()).toMatchObject({ errors: [{ path: 'from' }] });
    }
  });

  it('shows the detail with the reporter, the device and a screenshot URL', async () => {
    const fileId = await uploadScreenshot(reporter);
    const id = await created(
      await send(reporter, {
        category: 'bug',
        message: 'Detail dengan gambar.',
        attachmentFileId: fileId,
        context: context(),
      }),
    );
    const detail = await asSession(app, adminB.token, {
      method: 'GET',
      url: `/api/v1/group/feedback/${id}`,
    });
    expect(detail.statusCode, detail.body).toBe(200);
    const body = detail.json<{ attachment: { url: string } }>();
    expect(body).toMatchObject({
      id,
      message: 'Detail dengan gambar.',
      adminNote: null,
      reporter: { id: reporter.id, email: reporter.email, fullName: 'Company Admin' },
      context: {
        route: '/df/attendance',
        device: { label: 'Chrome · Android', browser: 'Chrome', os: 'Android', kind: 'mobile' },
        displayMode: 'standalone',
        requestId: null,
      },
      attachment: { id: fileId, mimeType: 'image/png', sizeBytes: PNG.length },
      statusChangedBy: null,
    });
    const image = await fetch(body.attachment.url);
    expect(image.status).toBe(200);
    expect(Buffer.from(await image.arrayBuffer())).toEqual(PNG);
    const missing = await asSession(app, adminB.token, {
      method: 'GET',
      url: '/api/v1/group/feedback/0193a5f0-0000-7000-8000-0000000000aa',
    });
    expect(missing.statusCode).toBe(404);
  });

  it('changes the status and the note, notifies the reporter once, and audits without the note', async () => {
    const id = await created(
      await send(reporter, {
        category: 'bug',
        message: 'Status akan berubah.',
        context: context(),
      }),
    );
    const patch = (body: Record<string, unknown>) =>
      asSession(app, adminA.token, {
        method: 'PATCH',
        url: `/api/v1/group/feedback/${id}`,
        payload: body,
      });

    const reviewing = await patch({
      status: 'in_review',
      adminNote: 'Sedang dicek tim, kontak Budi.',
    });
    expect(reviewing.statusCode, reviewing.body).toBe(200);
    expect(reviewing.json()).toMatchObject({
      status: 'in_review',
      adminNote: 'Sedang dicek tim, kontak Budi.',
      statusChangedBy: { id: adminA.id, fullName: 'Admin A' },
      resolvedAt: null,
    });
    const doneOnce = await patch({ status: 'done' });
    expect(doneOnce.json()).toMatchObject({ status: 'done', resolvedAt: expect.any(String) });
    const reopened = await patch({ status: 'in_review' });
    expect(reopened.json()).toMatchObject({ status: 'in_review', resolvedAt: null });
    await patch({ status: 'done', adminNote: '' });
    expect((await patch({ adminNote: null })).statusCode).toBe(200);
    expect((await patch({})).statusCode).toBe(422);

    expect(await sentAbout('feedback.resolved', id)).toEqual([
      { userId: reporter.id, payload: { feedbackId: id, category: 'bug' } },
    ]);

    const audit = await asSystem(() =>
      testDb.dbContext.withGroupScope((tx) =>
        tx
          .select()
          .from(auditLogs)
          .where(and(eq(auditLogs.entityId, id), eq(auditLogs.action, 'update')))
          .orderBy(auditLogs.occurredAt),
      ),
    );
    expect(audit[0]).toMatchObject({
      changes: { status: { from: 'new', to: 'in_review' } },
      metadata: { adminNoteChanged: true },
    });
    expect(audit.map((entry) => entry.changes)).toEqual([
      { status: { from: 'new', to: 'in_review' } },
      { status: { from: 'in_review', to: 'done' } },
      { status: { from: 'done', to: 'in_review' } },
      { status: { from: 'in_review', to: 'done' } },
    ]);
    expect(JSON.stringify(audit)).not.toContain('kontak Budi');
  });
});

describe('the 12-month purge', () => {
  it('deletes items resolved more than 12 months ago and soft-deletes their screenshots', async () => {
    const fileId = await uploadScreenshot(other);
    const oldId = await created(
      await send(other, {
        category: 'bug',
        message: 'Laporan lama sekali.',
        attachmentFileId: fileId,
        context: context(),
      }),
    );
    const recentId = await created(
      await send(other, {
        category: 'bug',
        message: 'Laporan yang baru selesai.',
        context: context(),
      }),
    );
    await asSuperuser(async (query) => {
      await query(
        "update feedback set status = 'done', resolved_at = now() - interval '13 months' where id = $1",
        [oldId],
      );
      await query(
        "update feedback set status = 'done', resolved_at = now() - interval '11 months' where id = $1",
        [recentId],
      );
    });

    const result = await asSystem(() => app.get(FeedbackPurge).run());
    expect(result).toEqual({ deleted: 1, screenshots: 1 });
    expect(await testDb.db.select().from(feedback).where(eq(feedback.id, oldId))).toEqual([]);
    expect(await testDb.db.select().from(feedback).where(eq(feedback.id, recentId))).toHaveLength(
      1,
    );
    const [file] = await asSystem(() =>
      testDb.dbContext.withGroupScope((tx) => tx.select().from(files).where(eq(files.id, fileId))),
    );
    expect(file?.deletedAt).not.toBeNull();
    const purges = await asSystem(() =>
      testDb.dbContext.withGroupScope((tx) =>
        tx
          .select()
          .from(auditLogs)
          .where(and(eq(auditLogs.entityType, 'feedback'), eq(auditLogs.action, 'purge'))),
      ),
    );
    expect(purges).toEqual([
      expect.objectContaining({
        actorType: 'system',
        metadata: expect.objectContaining({ count: 1, screenshots: 1 }),
      }),
    ]);
  });
});
