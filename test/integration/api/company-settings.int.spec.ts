import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import { DbContext } from '../../../src/db/db-context';
import { auditLogs, companies, companySettings, groupSettings } from '../../../src/db/schema';
import { CompanySettingsService } from '../../../src/org/company-settings/company-settings.service';
import {
  asSession,
  createApiTestApp,
  type InjectResponse,
  insertUserWithPassword,
  signIn,
} from '../../support/api';
import {
  asSystem,
  asUser,
  createTestDb,
  grantCompanyRole,
  grantGroupRole,
  type TestDb,
  uniqueCompanyCode,
} from '../../support/db';
import { createIsolatedDatabase, type IsolatedDatabase } from '../../support/isolated-database';
import { expectTenantIsolation } from '../../support/tenant-isolation';

const URL = '/api/v1/company-settings';

let database: IsolatedDatabase;
let app: NestFastifyApplication;
let testDb: TestDb;
let superAdmin: { id: string; token: string };

beforeAll(async () => {
  // Own database: one test changes the group default locale.
  database = await createIsolatedDatabase();
  app = await createApiTestApp({ databaseUrl: database.appUrl });
  testDb = createTestDb(database.appUrl);
  const admin = await insertUserWithPassword(testDb.db, { fullName: 'Super Admin' });
  await grantGroupRole(testDb.db, admin.id);
  superAdmin = { id: admin.id, token: await signIn(app, admin.email) };
});

afterAll(async () => {
  await app.close();
  await testDb.close();
  await database.drop();
});

const problem = (response: InjectResponse) => problemSchema.parse(response.json());

/** A company created through the API (with its settings row) and a signed-in user per role. */
async function setUpCompany() {
  const code = uniqueCompanyCode();
  const created = await asSession(app, superAdmin.token, {
    method: 'POST',
    url: '/api/v1/group/companies',
    payload: { code, legalName: `PT ${code}`, displayName: code },
  });
  expect(created.statusCode, created.body).toBe(201);
  const companyId = created.json<{ id: string }>().id;
  const person = async (role: 'company_admin' | 'hr_admin' | null) => {
    const user = await insertUserWithPassword(testDb.db);
    if (role !== null) {
      await grantCompanyRole(testDb, companyId, user.id, role);
    }
    return { id: user.id, token: await signIn(app, user.email) };
  };
  return {
    companyId,
    admin: await person('company_admin'),
    hr: await person('hr_admin'),
    outsider: await person(null),
  };
}

function entriesOf(companyId: string, entityType: string) {
  return asSystem(() =>
    testDb.dbContext.withTenant(companyId, (tx) =>
      tx
        .select()
        .from(auditLogs)
        .where(and(eq(auditLogs.companyId, companyId), eq(auditLogs.entityType, entityType)))
        .orderBy(auditLogs.occurredAt, auditLogs.id),
    ),
  );
}

describe('company_settings row (ORG-07)', () => {
  it('is created with a new company: Monday to Friday and the group default locale', async () => {
    await testDb.db.update(groupSettings).set({ defaultLocale: 'en' });
    const { companyId, admin } = await setUpCompany();
    await testDb.db.update(groupSettings).set({ defaultLocale: 'id' });

    const response = await asSession(app, admin.token, {
      method: 'GET',
      url: URL,
      headers: { 'x-company-id': companyId },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      workWeek: [1, 2, 3, 4, 5],
      timezone: 'Asia/Jakarta',
      defaultLocale: 'en',
    });
    const created = await entriesOf(companyId, 'company_settings');
    expect(created).toEqual([
      expect.objectContaining({
        action: 'create',
        entityId: companyId,
        actorUserId: superAdmin.id,
        changes: { defaultLocale: 'en', workWeek: [1, 2, 3, 4, 5] },
      }),
    ]);
  });

  it('isolates tenants (ORG-03 isolation suite)', async () => {
    await expectTenantIsolation(
      testDb,
      companySettings,
      async (companyId, tx) => {
        await tx.insert(companySettings).values({ companyId });
        return companyId;
      },
      companySettings.companyId,
    );
  });
});

describe('PATCH /api/v1/company-settings', () => {
  it('updates the work week, timezone and locale, audited in the company log', async () => {
    const { companyId, admin } = await setUpCompany();
    const response = await asSession(app, admin.token, {
      method: 'PATCH',
      url: URL,
      headers: { 'x-company-id': companyId },
      payload: { workWeek: [6, 1, 1, 2], timezone: 'Asia/Makassar', defaultLocale: 'en' },
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({
      workWeek: [1, 2, 6],
      timezone: 'Asia/Makassar',
      defaultLocale: 'en',
    });

    const [company] = await testDb.db.select().from(companies).where(eq(companies.id, companyId));
    expect(company?.defaultTimezone).toBe('Asia/Makassar');
    const settings = await entriesOf(companyId, 'company_settings');
    expect(settings.at(-1)).toMatchObject({
      action: 'update',
      actorUserId: admin.id,
      changes: {
        workWeek: { from: [1, 2, 3, 4, 5], to: [1, 2, 6] },
        defaultLocale: { from: 'id', to: 'en' },
      },
    });
    const companyEntries = await entriesOf(companyId, 'company');
    expect(companyEntries.at(-1)).toMatchObject({
      action: 'update',
      actorUserId: admin.id,
      changes: { defaultTimezone: { from: 'Asia/Jakarta', to: 'Asia/Makassar' } },
    });

    // A save without changes writes nothing.
    const before = (await entriesOf(companyId, 'company_settings')).length;
    await asSession(app, admin.token, {
      method: 'PATCH',
      url: URL,
      headers: { 'x-company-id': companyId },
      payload: { workWeek: [1, 2, 6], timezone: 'Asia/Makassar' },
    });
    expect((await entriesOf(companyId, 'company_settings')).length).toBe(before);
    expect((await entriesOf(companyId, 'company')).length).toBe(companyEntries.length);
  });

  it('refuses an empty work week with WORK_WEEK_EMPTY, and invalid input with 422', async () => {
    const { companyId, admin } = await setUpCompany();
    const send = (payload: Record<string, unknown>) =>
      asSession(app, admin.token, {
        method: 'PATCH',
        url: URL,
        headers: { 'x-company-id': companyId },
        payload,
      });
    const empty = await send({ workWeek: [] });
    expect(empty.statusCode).toBe(422);
    expect(problem(empty)).toMatchObject({
      code: 'WORK_WEEK_EMPTY',
      errors: [{ path: 'workWeek', code: 'WORK_WEEK_EMPTY' }],
    });
    for (const payload of [
      { workWeek: [0] },
      { workWeek: [8] },
      { timezone: 'Europe/Paris' },
      { defaultLocale: 'fr' },
      { companyId },
    ]) {
      const response = await send(payload);
      expect(response.statusCode, JSON.stringify(payload)).toBe(422);
      expect(problem(response).code).toBe('VALIDATION_FAILED');
    }
  });

  it('writes both tables in one transaction', async () => {
    const { companyId, admin } = await setUpCompany();
    const service = app.get(CompanySettingsService);
    const db = app.get(DbContext);
    await expect(
      asUser(admin.id, () =>
        db.withTenant(companyId, async () => {
          await service.update(companyId, { timezone: 'Asia/Jayapura', workWeek: [1, 2, 3] });
          throw new Error('roll back');
        }),
      ),
    ).rejects.toThrow('roll back');
    const settings = await asUser(admin.id, () => service.get(companyId));
    expect(settings).toMatchObject({ timezone: 'Asia/Jakarta', workWeek: [1, 2, 3, 4, 5] });
  });
});

describe('permissions', () => {
  it('lets Company Admins and super admins update, HR Admins only read', async () => {
    const { companyId, admin, hr, outsider } = await setUpCompany();
    const call = (token: string, method: 'GET' | 'PATCH') =>
      asSession(app, token, {
        method,
        url: URL,
        headers: { 'x-company-id': companyId },
        ...(method === 'PATCH' ? { payload: { workWeek: [1, 2, 3, 4] } } : {}),
      });
    expect((await call(hr.token, 'GET')).statusCode).toBe(200);
    const hrPatch = await call(hr.token, 'PATCH');
    expect(hrPatch.statusCode).toBe(403);
    expect(problem(hrPatch).code).toBe('FORBIDDEN');
    expect((await call(admin.token, 'PATCH')).statusCode).toBe(200);
    expect((await call(superAdmin.token, 'PATCH')).statusCode).toBe(200);
    expect(problem(await call(outsider.token, 'GET')).code).toBe('TENANT_FORBIDDEN');
    const noTenant = await asSession(app, admin.token, { method: 'GET', url: URL });
    expect(problem(noTenant).code).toBe('TENANT_REQUIRED');
  });
});
