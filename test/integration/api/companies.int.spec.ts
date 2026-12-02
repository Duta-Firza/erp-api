import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import { auditLogs, companyRoleAssignments, groupSettings } from '../../../src/db/schema';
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
  grantGroupRole,
  insertCompany,
  insertUser,
  type TestDb,
  uniqueCompanyCode,
} from '../../support/db';
import { createIsolatedDatabase, type IsolatedDatabase } from '../../support/isolated-database';

const BASE = '/api/v1/group/companies';
const ZERO = '0190a6f0-0000-7000-8000-000000000000';

let database: IsolatedDatabase;
let app: NestFastifyApplication;
let testDb: TestDb;
let adminToken: string;
let adminId: string;
let companyAdminToken: string;

beforeAll(async () => {
  // Own database: lists and counts depend on every company in the group.
  database = await createIsolatedDatabase();
  app = await createApiTestApp({ databaseUrl: database.appUrl });
  testDb = createTestDb(database.appUrl);
  const admin = await insertUserWithPassword(testDb.db, { fullName: 'Super Admin' });
  adminId = admin.id;
  await grantGroupRole(testDb.db, admin.id);
  adminToken = await signIn(app, admin.email);

  // A Company Admin of some company, without any group role.
  const companyAdmin = await insertUserWithPassword(testDb.db, { fullName: 'Company Admin' });
  const home = await insertCompany(testDb.db);
  await grantCompanyRole(testDb, home.id, companyAdmin.id, 'company_admin');
  companyAdminToken = await signIn(app, companyAdmin.email);
});

afterAll(async () => {
  await app.close();
  await testDb.close();
  await database.drop();
});

const problem = (response: InjectResponse) => problemSchema.parse(response.json());

function create(payload: Record<string, unknown>) {
  return asSession(app, adminToken, { method: 'POST', url: BASE, payload });
}

async function createCompany(payload: Record<string, unknown> = {}) {
  const code = uniqueCompanyCode();
  const response = await create({ code, legalName: `PT ${code}`, displayName: code, ...payload });
  expect(response.statusCode, response.body).toBe(201);
  return response.json<{ id: string; code: string }>();
}

function groupEntries(entityId: string) {
  return asSystem(() =>
    testDb.dbContext.withGroupScope((tx) =>
      tx
        .select()
        .from(auditLogs)
        .where(and(eq(auditLogs.entityType, 'company'), eq(auditLogs.entityId, entityId)))
        .orderBy(auditLogs.occurredAt, auditLogs.id),
    ),
  );
}

describe('permissions', () => {
  it('returns 403 for a Company Admin on every group endpoint', async () => {
    const requests = [
      { method: 'GET', url: BASE },
      {
        method: 'POST',
        url: BASE,
        payload: { code: 'NOPE', legalName: 'PT Nope', displayName: 'Nope' },
      },
      { method: 'GET', url: `${BASE}/${ZERO}` },
      { method: 'PATCH', url: `${BASE}/${ZERO}`, payload: { displayName: 'Nope' } },
      { method: 'POST', url: `${BASE}/${ZERO}/archive`, payload: { confirmCode: 'NOPE' } },
      { method: 'POST', url: `${BASE}/${ZERO}/unarchive` },
      { method: 'GET', url: `${BASE}/${ZERO}/admins` },
      { method: 'POST', url: `${BASE}/${ZERO}/admins`, payload: { userId: ZERO } },
      { method: 'DELETE', url: `${BASE}/${ZERO}/admins/${ZERO}` },
      { method: 'GET', url: '/api/v1/group/users' },
    ] as const;
    for (const request of requests) {
      const response = await asSession(app, companyAdminToken, request);
      expect(response.statusCode, `${request.method} ${request.url}`).toBe(403);
      expect(problem(response).code).toBe('FORBIDDEN');
    }
  });
});

describe('POST /api/v1/group/companies', () => {
  it('creates an active company with the group default timezone, audited', async () => {
    await testDb.db.update(groupSettings).set({ defaultTimezone: 'Asia/Jayapura' });
    const code = uniqueCompanyCode();
    const response = await create({
      code,
      legalName: ' PT Duta Firza Mulia ',
      displayName: 'Duta Firza',
      brandColor: '#1a2b3c',
      address: 'Jl. Sudirman 1, Jakarta',
      taxId: '01.234.567.8-901.000',
    });
    await testDb.db.update(groupSettings).set({ defaultTimezone: 'Asia/Jakarta' });
    expect(response.statusCode).toBe(201);
    const company = response.json<{ id: string }>();
    expect(response.json()).toMatchObject({
      code,
      legalName: 'PT Duta Firza Mulia',
      displayName: 'Duta Firza',
      brandColor: '#1A2B3C',
      defaultTimezone: 'Asia/Jayapura',
      taxId: '012345678901000',
      status: 'active',
      parent: null,
      children: [],
      createdBy: adminId,
      logoUrl: null,
    });
    const entries = await groupEntries(company.id);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      entityType: 'company',
      action: 'create',
      companyId: company.id,
      actorUserId: adminId,
      changes: expect.objectContaining({ code, taxId: '012345678901000', status: 'active' }),
    });
  });

  it.each([
    ['taken', () => 'TAKEN1', 'COMPANY_CODE_TAKEN'],
    ['reserved', () => 'ADMIN', 'COMPANY_CODE_RESERVED'],
    ['lower case', () => 'df18x', 'COMPANY_CODE_INVALID'],
    ['malformed', () => '1-BAD', 'COMPANY_CODE_INVALID'],
    ['too long', () => 'ABCDEFGHIJK', 'COMPANY_CODE_INVALID'],
  ])('refuses a %s code with 422 and a field error on code', async (label, codeOf, expected) => {
    if (label === 'taken') {
      await insertCompany(testDb.db, { code: 'TAKEN1' });
    }
    const response = await create({
      code: codeOf(),
      legalName: 'PT Something',
      displayName: 'Something',
    });
    expect(response.statusCode).toBe(422);
    expect(problem(response)).toMatchObject({
      code: expected,
      errors: [{ path: 'code', code: expected }],
    });
  });

  it('refuses an unknown parent, a taken NPWP and a malformed NPWP', async () => {
    const unknownParent = await create({
      code: uniqueCompanyCode(),
      legalName: 'PT Orphan',
      displayName: 'Orphan',
      parentCompanyId: ZERO,
    });
    expect(problem(unknownParent)).toMatchObject({
      code: 'COMPANY_PARENT_NOT_FOUND',
      errors: [{ path: 'parentCompanyId' }],
    });

    await createCompany({ taxId: '0987654321098765' });
    const taken = await create({
      code: uniqueCompanyCode(),
      legalName: 'PT Copy',
      displayName: 'Copy',
      taxId: '0987-6543-2109-8765',
    });
    expect(problem(taken)).toMatchObject({
      code: 'COMPANY_TAX_ID_TAKEN',
      errors: [{ path: 'taxId' }],
    });

    const malformed = await create({
      code: uniqueCompanyCode(),
      legalName: 'PT Bad',
      displayName: 'Bad',
      taxId: '12.345',
    });
    expect(problem(malformed)).toMatchObject({
      code: 'VALIDATION_FAILED',
      errors: [{ path: 'taxId' }],
    });
  });

  it('returns 422 with field paths for invalid input', async () => {
    const response = await create({
      code: 'OKAY1',
      legalName: 'P',
      displayName: '',
      logoFileId: ZERO,
    });
    expect(response.statusCode).toBe(422);
    expect(
      problem(response)
        .errors?.map((error) => error.path)
        .sort(),
    ).toEqual(['displayName', 'legalName', 'logoFileId']);
  });
});

describe('PATCH /api/v1/group/companies/{id}', () => {
  it('refuses any change of the code', async () => {
    const company = await createCompany();
    for (const code of [company.code, 'NEWCODE']) {
      const response = await asSession(app, adminToken, {
        method: 'PATCH',
        url: `${BASE}/${company.id}`,
        payload: { code },
      });
      expect(response.statusCode).toBe(422);
      expect(problem(response)).toMatchObject({
        code: 'COMPANY_CODE_IMMUTABLE',
        errors: [{ path: 'code', code: 'COMPANY_CODE_IMMUTABLE' }],
      });
    }
  });

  it('refuses a parent that is the company itself or creates a cycle', async () => {
    const a = await createCompany();
    const b = await createCompany({ parentCompanyId: a.id });
    const c = await createCompany({ parentCompanyId: b.id });
    for (const [target, parent] of [
      [a.id, a.id],
      [a.id, b.id],
      [a.id, c.id],
    ]) {
      const response = await asSession(app, adminToken, {
        method: 'PATCH',
        url: `${BASE}/${target}`,
        payload: { parentCompanyId: parent },
      });
      expect(response.statusCode).toBe(422);
      expect(problem(response)).toMatchObject({
        code: 'COMPANY_PARENT_CYCLE',
        errors: [{ path: 'parentCompanyId' }],
      });
    }
    const detail = await asSession(app, adminToken, { method: 'GET', url: `${BASE}/${b.id}` });
    expect(detail.json()).toMatchObject({
      parent: { id: a.id, code: a.code, status: 'active' },
      children: [{ id: c.id, code: c.code }],
    });
  });

  it('updates fields with a diff in the audit log, and skips no-op saves', async () => {
    const company = await createCompany({ address: 'Old address' });
    const response = await asSession(app, adminToken, {
      method: 'PATCH',
      url: `${BASE}/${company.id}`,
      payload: { displayName: 'Renamed', address: null, defaultTimezone: 'Asia/Makassar' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      displayName: 'Renamed',
      address: null,
      defaultTimezone: 'Asia/Makassar',
      updatedBy: adminId,
    });
    await asSession(app, adminToken, {
      method: 'PATCH',
      url: `${BASE}/${company.id}`,
      payload: { displayName: 'Renamed' },
    });
    const entries = await groupEntries(company.id);
    expect(entries.map((entry) => entry.action)).toEqual(['create', 'update']);
    expect(entries[1]?.changes).toEqual({
      address: { from: 'Old address', to: null },
      defaultTimezone: { from: 'Asia/Jakarta', to: 'Asia/Makassar' },
      displayName: { from: company.code, to: 'Renamed' },
    });
  });

  it('answers 404 for an unknown company', async () => {
    const response = await asSession(app, adminToken, {
      method: 'PATCH',
      url: `${BASE}/${ZERO}`,
      payload: { displayName: 'Ghost' },
    });
    expect(response.statusCode).toBe(404);
  });
});

describe('archive and unarchive', () => {
  it('archives after the code is confirmed and unarchives, with audit entries', async () => {
    const company = await createCompany();
    const url = `${BASE}/${company.id}`;
    const mismatch = await asSession(app, adminToken, {
      method: 'POST',
      url: `${url}/archive`,
      payload: { confirmCode: 'WRONG' },
    });
    expect(problem(mismatch)).toMatchObject({
      code: 'COMPANY_CONFIRM_CODE_MISMATCH',
      errors: [{ path: 'confirmCode' }],
    });

    const archived = await asSession(app, adminToken, {
      method: 'POST',
      url: `${url}/archive`,
      payload: { confirmCode: company.code.toLowerCase() },
    });
    expect(archived.statusCode).toBe(200);
    expect(archived.json()).toMatchObject({ status: 'archived', archivedBy: adminId });

    const again = await asSession(app, adminToken, {
      method: 'POST',
      url: `${url}/archive`,
      payload: { confirmCode: company.code },
    });
    expect(again.statusCode).toBe(409);
    expect(problem(again).code).toBe('COMPANY_ALREADY_ARCHIVED');

    const restored = await asSession(app, adminToken, { method: 'POST', url: `${url}/unarchive` });
    expect(restored.json()).toMatchObject({ status: 'active', archivedAt: null, archivedBy: null });
    const notArchived = await asSession(app, adminToken, {
      method: 'POST',
      url: `${url}/unarchive`,
    });
    expect(notArchived.statusCode).toBe(409);
    expect(problem(notArchived).code).toBe('COMPANY_NOT_ARCHIVED');

    const entries = await groupEntries(company.id);
    expect(entries.map((entry) => entry.action)).toEqual(['create', 'archive', 'unarchive']);
    expect(entries[1]?.changes).toMatchObject({ status: { from: 'active', to: 'archived' } });
    expect(entries.every((entry) => entry.companyId === company.id)).toBe(true);
  });

  it('keeps child companies active and shows the archived parent', async () => {
    const parent = await createCompany();
    const child = await createCompany({ parentCompanyId: parent.id });
    await asSession(app, adminToken, {
      method: 'POST',
      url: `${BASE}/${parent.id}/archive`,
      payload: { confirmCode: parent.code },
    });
    const detail = await asSession(app, adminToken, { method: 'GET', url: `${BASE}/${child.id}` });
    expect(detail.json()).toMatchObject({
      status: 'active',
      parent: { id: parent.id, status: 'archived' },
    });
  });
});

describe('company profile events in the audit logs (PLT-01 owner decision)', () => {
  it("shows profile changes in the company's own log and in the group log", async () => {
    const company = await createCompany();
    const companyAdmin = await insertUserWithPassword(testDb.db, { fullName: 'Profile Watcher' });
    await grantCompanyRole(testDb, company.id, companyAdmin.id, 'company_admin');
    const watcherToken = await signIn(app, companyAdmin.email);
    const other = await createCompany();

    await asSession(app, adminToken, {
      method: 'PATCH',
      url: `${BASE}/${company.id}`,
      payload: { displayName: 'Profile Renamed' },
    });
    await asSession(app, adminToken, {
      method: 'PATCH',
      url: `${BASE}/${other.id}`,
      payload: { displayName: 'Other Renamed' },
    });

    const companyLog = await asSession(app, watcherToken, {
      method: 'GET',
      url: '/api/v1/audit-logs?entityType=company',
      headers: { 'x-company-id': company.id },
    });
    expect(companyLog.statusCode).toBe(200);
    const companyEntries = companyLog.json<{
      data: { entityId: string; action: string; changes: unknown; company: { id: string } }[];
    }>().data;
    expect(companyEntries.map((row) => [row.entityId, row.action])).toEqual([
      [company.id, 'update'],
      [company.id, 'create'],
    ]);
    expect(companyEntries[0]).toMatchObject({
      company: { id: company.id },
      changes: { displayName: { from: company.code, to: 'Profile Renamed' } },
    });

    const groupLog = await asSession(app, adminToken, {
      method: 'GET',
      url: `/api/v1/group/audit-logs?entityType=company&companyId=${company.id}`,
    });
    expect(groupLog.statusCode).toBe(200);
    expect(
      groupLog
        .json<{ data: { entityId: string; action: string }[] }>()
        .data.map((row) => [row.entityId, row.action]),
    ).toEqual([
      [company.id, 'update'],
      [company.id, 'create'],
    ]);
  });
});

describe('GET /api/v1/group/companies', () => {
  it('searches, filters by status and paginates by code', async () => {
    const marker = `Zebra${Date.now()}`;
    const first = await createCompany({ legalName: `PT ${marker} One` });
    const second = await createCompany({ displayName: `${marker} Two` });
    await asSession(app, adminToken, {
      method: 'POST',
      url: `${BASE}/${second.id}/archive`,
      payload: { confirmCode: second.code },
    });

    const found = await asSession(app, adminToken, {
      method: 'GET',
      url: `${BASE}?query=${marker}`,
    });
    expect(
      found
        .json<{ data: { id: string }[] }>()
        .data.map((row) => row.id)
        .sort(),
    ).toEqual([first.id, second.id].sort());
    const archivedOnly = await asSession(app, adminToken, {
      method: 'GET',
      url: `${BASE}?query=${marker}&status=archived`,
    });
    expect(archivedOnly.json<{ data: { id: string }[] }>().data.map((row) => row.id)).toEqual([
      second.id,
    ]);
    // LIKE wildcards in the query match literally.
    const wildcard = await asSession(app, adminToken, { method: 'GET', url: `${BASE}?query=%25` });
    expect(wildcard.json<{ data: unknown[] }>().data).toEqual([]);

    const codes: string[] = [];
    let cursor: string | null = null;
    do {
      const page: InjectResponse = await asSession(app, adminToken, {
        method: 'GET',
        url: `${BASE}?limit=2${cursor ? `&cursor=${cursor}` : ''}`,
      });
      const body = page.json<{ data: { code: string }[]; nextCursor: string | null }>();
      codes.push(...body.data.map((row) => row.code));
      cursor = body.nextCursor;
    } while (cursor !== null);
    expect(codes).toEqual([...codes].sort());
    expect(new Set(codes).size).toBe(codes.length);
  });
});

describe('Company Admins', () => {
  it('assigns, lists and removes Company Admins, audited with the company', async () => {
    const company = await createCompany();
    const user = await insertUser(testDb.db, { fullName: 'Admin To Be' });
    const url = `${BASE}/${company.id}/admins`;

    const assigned = await asSession(app, adminToken, {
      method: 'POST',
      url,
      payload: { userId: user.id },
    });
    expect(assigned.statusCode).toBe(201);
    expect(assigned.json()).toMatchObject({
      user: { id: user.id, fullName: 'Admin To Be' },
      createdBy: adminId,
    });

    const duplicate = await asSession(app, adminToken, {
      method: 'POST',
      url,
      payload: { userId: user.id },
    });
    expect(problem(duplicate).code).toBe('ROLE_ALREADY_ASSIGNED');
    const unknown = await asSession(app, adminToken, {
      method: 'POST',
      url,
      payload: { userId: ZERO },
    });
    expect(problem(unknown)).toMatchObject({
      code: 'USER_NOT_FOUND',
      errors: [{ path: 'userId' }],
    });
    const noCompany = await asSession(app, adminToken, {
      method: 'POST',
      url: `${BASE}/${ZERO}/admins`,
      payload: { userId: user.id },
    });
    expect(noCompany.statusCode).toBe(404);

    const list = await asSession(app, adminToken, { method: 'GET', url });
    expect(
      list.json<{ data: { user: { id: string } }[] }>().data.map((row) => row.user.id),
    ).toEqual([user.id]);

    // The super admin may remove the last Company Admin.
    const removed = await asSession(app, adminToken, {
      method: 'DELETE',
      url: `${url}/${user.id}`,
    });
    expect(removed.statusCode).toBe(204);
    const gone = await asSession(app, adminToken, { method: 'DELETE', url: `${url}/${user.id}` });
    expect(gone.statusCode).toBe(404);

    const entries = await asSystem(() =>
      testDb.dbContext.withTenant(company.id, (tx) =>
        tx
          .select()
          .from(auditLogs)
          .where(
            and(eq(auditLogs.entityType, 'role_assignment'), eq(auditLogs.companyId, company.id)),
          )
          .orderBy(auditLogs.occurredAt, auditLogs.id),
      ),
    );
    expect(entries.map((entry) => [entry.action, entry.actorUserId])).toEqual([
      ['create', adminId],
      ['delete', adminId],
    ]);
    const remaining = await asSystem(() =>
      testDb.dbContext.withTenant(company.id, (tx) =>
        tx
          .select()
          .from(companyRoleAssignments)
          .where(eq(companyRoleAssignments.companyId, company.id)),
      ),
    );
    expect(remaining).toEqual([]);
  });

  it('works on an archived company too', async () => {
    const company = await createCompany();
    await asSession(app, adminToken, {
      method: 'POST',
      url: `${BASE}/${company.id}/archive`,
      payload: { confirmCode: company.code },
    });
    const user = await insertUser(testDb.db);
    const response = await asSession(app, adminToken, {
      method: 'POST',
      url: `${BASE}/${company.id}/admins`,
      payload: { userId: user.id },
    });
    expect(response.statusCode).toBe(201);
  });
});

describe('GET /api/v1/group/users', () => {
  it('searches by name or email, ordered by name', async () => {
    const tag = `qz${Date.now()}`;
    await insertUser(testDb.db, { fullName: `Bima ${tag}`, email: `bima.${tag}@example.test` });
    await insertUser(testDb.db, { fullName: 'Ayu Lestari', email: `ayu.${tag}@example.test` });
    const response = await asSession(app, adminToken, {
      method: 'GET',
      url: `/api/v1/group/users?query=${tag}`,
    });
    expect(response.statusCode).toBe(200);
    expect(
      response.json<{ data: { fullName: string }[] }>().data.map((row) => row.fullName),
    ).toEqual(['Ayu Lestari', `Bima ${tag}`]);
  });
});
