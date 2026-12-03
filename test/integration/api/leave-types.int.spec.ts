import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import { auditLogs, leavePolicies, leaveSettings, leaveTypes } from '../../../src/db/schema';
import { LEAVE_TYPE_TEMPLATES } from '../../../src/leave/types/leave-type-templates';
import { toPolicy } from '../../../src/leave/types/leave-types.service';
import {
  createApiTestApp,
  type InjectResponse,
  insertUserWithPassword,
  signIn,
} from '../../support/api';
import { type CompanyFixture, setUpCompanyViaApi } from '../../support/company-fixture';
import {
  asSystem,
  createTestDb,
  grantGroupRole,
  insertCompany,
  type TestDb,
} from '../../support/db';
import { createIsolatedDatabase, type IsolatedDatabase } from '../../support/isolated-database';
import { hireEmployee } from '../../support/people';
import { withClient } from '../../support/pg';
import { expectTenantIsolation } from '../../support/tenant-isolation';

let database: IsolatedDatabase;
let app: NestFastifyApplication;
let testDb: TestDb;
let superToken: string;

const problem = (response: InjectResponse) => problemSchema.parse(response.json());

/** The DO block of the migration that seeds existing companies. */
function backfillSql(): string {
  const sql = readFileSync(join(__dirname, '../../../migrations/0048_leave_types_rls.sql'), 'utf8');
  return sql.slice(sql.indexOf('DO $$'));
}

beforeAll(async () => {
  database = await createIsolatedDatabase();
  app = await createApiTestApp({ databaseUrl: database.appUrl });
  testDb = createTestDb(database.appUrl);
  const admin = await insertUserWithPassword(testDb.db, { fullName: 'Super Admin' });
  await grantGroupRole(testDb.db, admin.id);
  superToken = await signIn(app, admin.email);
}, 120_000);

afterAll(async () => {
  await app?.close();
  await testDb?.close();
  await database?.drop();
});

function typesOf(companyId: string) {
  return asSystem(() =>
    testDb.dbContext.withTenant(companyId, (tx) =>
      tx
        .select({ type: leaveTypes, policy: leavePolicies })
        .from(leaveTypes)
        .innerJoin(leavePolicies, eq(leavePolicies.leaveTypeId, leaveTypes.id))
        .where(eq(leaveTypes.companyId, companyId)),
    ),
  );
}

describe('seeding leave types (LEV-01)', () => {
  it('backfills an existing company once, with the template values, audited by the system', async () => {
    const company = await insertCompany(testDb.db);
    await withClient(database.ownerUrl, async (client) => {
      await client.query('begin');
      await client.query(backfillSql());
      await client.query(backfillSql());
      await client.query('commit');
    });
    const rows = await typesOf(company.id);
    expect(rows).toHaveLength(LEAVE_TYPE_TEMPLATES.length);
    for (const template of LEAVE_TYPE_TEMPLATES) {
      const row = rows.find((item) => item.type.code === template.code);
      expect(row?.type).toMatchObject({
        name: template.name,
        category: template.category,
        color: template.color,
        paid: template.paid,
        description: template.description,
        templateCode: template.code,
        reviewedAt: null,
      });
      expect(row === undefined ? undefined : toPolicy(row.policy)).toEqual(template.policy);
    }
    const audits = await asSystem(() =>
      testDb.dbContext.withTenant(company.id, (tx) =>
        tx
          .select()
          .from(auditLogs)
          .where(and(eq(auditLogs.companyId, company.id), eq(auditLogs.entityType, 'leave_type'))),
      ),
    );
    expect(audits).toHaveLength(LEAVE_TYPE_TEMPLATES.length);
    expect(audits[0]).toMatchObject({ actorType: 'system', action: 'create' });
    const [settings] = await asSystem(() =>
      testDb.dbContext.withTenant(company.id, (tx) =>
        tx.select().from(leaveSettings).where(eq(leaveSettings.companyId, company.id)),
      ),
    );
    expect(settings).toMatchObject({ leaveYearBasis: 'calendar', expiryWarningDays: 30 });
  });

  it('gives a new company its types and settings in its creation transaction', async () => {
    const company = await setUpCompanyViaApi(app, testDb, superToken);
    expect(await typesOf(company.companyId)).toHaveLength(LEAVE_TYPE_TEMPLATES.length);
    const settings = await company.call(company.hr, 'GET', '/api/v1/leave-settings');
    expect(settings.json()).toMatchObject({
      leaveYearBasis: 'calendar',
      basisLocked: false,
      startDateLocked: false,
    });
  });
});

describe('managing leave types (LEV-01)', () => {
  let company: CompanyFixture;

  beforeAll(async () => {
    company = await setUpCompanyViaApi(app, testDb, superToken);
  });

  it('lists the types grouped by category, unreviewed, with their policies', async () => {
    const response = await company.call(company.hr, 'GET', '/api/v1/leave-types');
    expect(response.statusCode, response.body).toBe(200);
    const types =
      response.json<{ code: string; category: string; reviewed: boolean; ruleLine: string }[]>();
    expect(types.map((type) => type.code).slice(0, 3)).toEqual(['ANNUAL', 'SICK', 'MENSTRUAL']);
    expect(types.every((type) => !type.reviewed)).toBe(true);
    expect(types[0]?.ruleLine).toBe(
      '12 hari/tahun · setelah 12 bulan · Diajukan 3 hari sebelumnya',
    );
  });

  it('creates a custom type with the defaults, refuses a taken code, archives, restores and reviews', async () => {
    const created = await company.call(company.admin, 'POST', '/api/v1/leave-types', {
      code: 'STUDY',
      name: 'Cuti belajar',
      category: 'other',
      color: 'teal',
      paid: false,
      policy: { maxDaysPerRequest: 5 },
    });
    expect(created.statusCode, created.body).toBe(201);
    const type = created.json<{ id: string; policy: Record<string, unknown> }>();
    expect(type.policy).toMatchObject({
      counting: 'working_days',
      maxDaysPerRequest: 5,
      attachmentMode: 'optional',
    });
    const taken = await company.call(company.admin, 'POST', '/api/v1/leave-types', {
      code: 'STUDY',
      name: 'Lagi',
      category: 'other',
      color: 'teal',
      paid: false,
    });
    expect(problem(taken).code).toBe('LEAVE_TYPE_CODE_TAKEN');
    const archived = await company.call(
      company.admin,
      'POST',
      `/api/v1/leave-types/${type.id}/archive`,
    );
    expect(archived.json()).toMatchObject({ archived: true });
    const again = await company.call(
      company.admin,
      'POST',
      `/api/v1/leave-types/${type.id}/archive`,
    );
    expect(problem(again).code).toBe('LEAVE_TYPE_ALREADY_ARCHIVED');
    const restored = await company.call(
      company.admin,
      'POST',
      `/api/v1/leave-types/${type.id}/restore`,
    );
    expect(restored.json()).toMatchObject({ archived: false });
    const notArchived = await company.call(
      company.admin,
      'POST',
      `/api/v1/leave-types/${type.id}/restore`,
    );
    expect(problem(notArchived).code).toBe('LEAVE_TYPE_NOT_ARCHIVED');
    const reviewed = await company.call(
      company.hr,
      'POST',
      `/api/v1/leave-types/${type.id}/mark-reviewed`,
    );
    expect(reviewed.json()).toMatchObject({ reviewed: true });
    const edited = await company.call(company.hr, 'PATCH', `/api/v1/leave-types/${type.id}`, {
      name: 'Cuti studi',
    });
    expect(edited.json()).toMatchObject({ name: 'Cuti studi', reviewed: true });
  });

  it('offers archived templates for "Pulihkan" and missing ones to add', async () => {
    const types = (await company.call(company.hr, 'GET', '/api/v1/leave-types')).json<
      { id: string; code: string }[]
    >();
    const pilgrimage = types.find((type) => type.code === 'PILGRIMAGE');
    expect((await company.call(company.hr, 'GET', '/api/v1/leave-type-templates')).json()).toEqual(
      [],
    );
    await company.call(company.admin, 'POST', `/api/v1/leave-types/${pilgrimage?.id}/archive`);
    const templates = await company.call(company.hr, 'GET', '/api/v1/leave-type-templates');
    expect(templates.json()).toEqual([
      expect.objectContaining({ templateCode: 'PILGRIMAGE', archivedTypeId: pilgrimage?.id }),
    ]);
    const fromTemplate = await company.call(company.admin, 'POST', '/api/v1/leave-types', {
      templateCode: 'PILGRIMAGE',
    });
    expect(problem(fromTemplate).code).toBe('LEAVE_TYPE_CODE_TAKEN');
    const hidden = (await company.call(company.hr, 'GET', '/api/v1/leave-types')).json<
      { code: string }[]
    >();
    expect(hidden.map((type) => type.code)).not.toContain('PILGRIMAGE');
    const all = (
      await company.call(company.hr, 'GET', '/api/v1/leave-types?includeArchived=true')
    ).json<{ code: string }[]>();
    expect(all.map((type) => type.code)).toContain('PILGRIMAGE');
  });

  it('validates policies with one error per field', async () => {
    const types = (await company.call(company.hr, 'GET', '/api/v1/leave-types')).json<
      { id: string; code: string }[]
    >();
    const sick = types.find((type) => type.code === 'SICK');
    const invalid = await company.call(
      company.admin,
      'PATCH',
      `/api/v1/leave-types/${sick?.id}/policy`,
      {
        minNoticeDays: 2,
        attachmentMode: 'required',
      },
    );
    expect(invalid.statusCode).toBe(422);
    expect(
      problem(invalid)
        .errors?.map((error) => error.code)
        .sort(),
    ).toEqual(['attachment_threshold_mode', 'notice_and_backdate']);
    const saved = await company.call(
      company.admin,
      'PATCH',
      `/api/v1/leave-types/${sick?.id}/policy`,
      {
        attachmentRequiredFromDays: 3,
      },
    );
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json()).toMatchObject({
      ruleLine: expect.stringContaining('Lampiran wajib mulai 3 hari'),
    });
  });

  it('changes the settings and refuses a start date more than a year away', async () => {
    const saved = await company.call(company.admin, 'PATCH', '/api/v1/leave-settings', {
      leaveYearBasis: 'anniversary',
      expiryWarningDays: 14,
    });
    expect(saved.json()).toMatchObject({ leaveYearBasis: 'anniversary', expiryWarningDays: 14 });
    const far = await company.call(company.admin, 'PATCH', '/api/v1/leave-settings', {
      leaveStartDate: '2020-01-01',
    });
    expect(problem(far).code).toBe('LEAVE_START_DATE_INVALID');
  });

  it('enforces the permissions', async () => {
    const employee = await hireEmployee(app, testDb, company);
    expect((await company.call(employee, 'GET', '/api/v1/leave-types')).statusCode).toBe(403);
    expect((await company.call(company.outsider, 'GET', '/api/v1/leave-settings')).statusCode).toBe(
      403,
    );
    expect(
      (await company.call(employee, 'PATCH', '/api/v1/leave-settings', { expiryWarningDays: 1 }))
        .statusCode,
    ).toBe(403);
  });
});

describe('leave tables isolation (LEV-01, LEV-02)', () => {
  it('isolates leave types, policies and settings', async () => {
    const createType = async (
      companyId: string,
      tx: Parameters<Parameters<TestDb['dbContext']['withTenant']>[1]>[0],
    ) => {
      const [row] = await tx
        .insert(leaveTypes)
        .values({
          companyId,
          code: 'ISO',
          name: 'Isolasi',
          category: 'other',
          color: 'gray',
          paid: true,
        })
        .returning({ id: leaveTypes.id });
      return row?.id ?? '';
    };
    await expectTenantIsolation(testDb, leaveTypes, createType);
    await expectTenantIsolation(testDb, leavePolicies, async (companyId, tx) => {
      const typeId = await createType(companyId, tx);
      const [row] = await tx
        .insert(leavePolicies)
        .values({ companyId, leaveTypeId: typeId })
        .returning({ id: leavePolicies.id });
      return row?.id ?? '';
    });
    await expectTenantIsolation(
      testDb,
      leaveSettings,
      async (companyId, tx) => {
        await tx.insert(leaveSettings).values({ companyId });
        return companyId;
      },
      leaveSettings.companyId,
    );
  });
});
