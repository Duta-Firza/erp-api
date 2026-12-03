import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { localDateOf } from '../../../src/attendance/time/local-time';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import { MIGRATIONS_FOLDER } from '../../../src/db/migrator';
import { attendancePolicies, auditLogs } from '../../../src/db/schema';
import {
  createApiTestApp,
  type InjectResponse,
  insertUserWithPassword,
  signIn,
} from '../../support/api';
import {
  type CompanyFixture,
  setUpCompany,
  setUpCompanyViaApi,
} from '../../support/company-fixture';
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

const URL = '/api/v1/attendance-policy';

let database: IsolatedDatabase;
let app: NestFastifyApplication;
let testDb: TestDb;
let a: CompanyFixture;

const DEFAULTS = {
  requireLocation: true,
  locationMode: 'flag',
  flaggedArrangements: ['office'],
  noteRequiredWhenFlagged: false,
  accuracyThresholdM: 100,
  clockInEarlyMinutes: 120,
  maxShiftHours: 16,
  allowOffline: true,
  offlineMaxAgeHours: 72,
  locationRetentionDays: 365,
  clockOutReminderMinutes: 60,
  correctionWindowDays: 7,
  correctionMonthlyLimit: null,
};

beforeAll(async () => {
  // Own database: companies are created through the API, and the backfill runs over all of them.
  database = await createIsolatedDatabase();
  app = await createApiTestApp({ databaseUrl: database.appUrl });
  testDb = createTestDb(database.appUrl);
  const admin = await insertUserWithPassword(testDb.db, { fullName: 'Super Admin' });
  await grantGroupRole(testDb.db, admin.id);
  a = await setUpCompanyViaApi(app, testDb, await signIn(app, admin.email));
});

afterAll(async () => {
  await app.close();
  await testDb.close();
  await database.drop();
});

const problem = (response: InjectResponse) => problemSchema.parse(response.json());

function entriesOf(companyId: string) {
  return asSystem(() =>
    testDb.dbContext.withTenant(companyId, (tx) =>
      tx
        .select()
        .from(auditLogs)
        .where(
          and(eq(auditLogs.entityType, 'attendance_policy'), eq(auditLogs.entityId, companyId)),
        )
        .orderBy(auditLogs.occurredAt, auditLogs.id),
    ),
  );
}

describe('GET /api/v1/attendance-policy', () => {
  it('has the defaults, created with the company and audited', async () => {
    const response = await a.call(a.hr, 'GET', URL);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({
      ...DEFAULTS,
      attendanceStartDate: localDateOf('Asia/Jakarta', new Date()),
      updatedAt: expect.any(String),
    });
    expect((await entriesOf(a.companyId)).map((entry) => entry.action)).toEqual(['create']);
  });

  it('falls back to the defaults when the row is missing', async () => {
    const bare = await setUpCompany(app, testDb);
    const response = await bare.call(bare.admin, 'GET', URL);
    // ATT-07: the start date falls back to the company's local creation date.
    expect(response.json()).toEqual({
      ...DEFAULTS,
      attendanceStartDate: localDateOf('Asia/Jakarta', new Date()),
      updatedAt: null,
    });
  });
});

describe('PATCH /api/v1/attendance-policy', () => {
  it('updates fields with a diff, and skips no-op saves', async () => {
    const response = await a.call(a.admin, 'PATCH', URL, {
      noteRequiredWhenFlagged: true,
      flaggedArrangements: ['field', 'office', 'field'],
      clockInEarlyMinutes: null,
      locationRetentionDays: 180,
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      noteRequiredWhenFlagged: true,
      flaggedArrangements: ['office', 'field'],
      clockInEarlyMinutes: null,
      locationRetentionDays: 180,
    });
    await a.call(a.hr, 'PATCH', URL, { noteRequiredWhenFlagged: true });
    const entries = await entriesOf(a.companyId);
    expect(entries.map((entry) => entry.action)).toEqual(['create', 'update']);
    expect(entries[1]).toMatchObject({
      actorUserId: a.admin.id,
      changes: {
        clockInEarlyMinutes: { from: 120, to: null },
        flaggedArrangements: { from: ['office'], to: ['office', 'field'] },
        locationRetentionDays: { from: 365, to: 180 },
        noteRequiredWhenFlagged: { from: false, to: true },
      },
    });
  });

  it('sets the correction window and the monthly limit (ATT-12)', async () => {
    const response = await a.call(a.hr, 'PATCH', URL, {
      correctionWindowDays: 14,
      correctionMonthlyLimit: 3,
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ correctionWindowDays: 14, correctionMonthlyLimit: 3 });
    const cleared = await a.call(a.hr, 'PATCH', URL, { correctionMonthlyLimit: null });
    expect(cleared.json()).toMatchObject({ correctionMonthlyLimit: null });
    for (const payload of [
      { correctionWindowDays: 0 },
      { correctionWindowDays: 61 },
      { correctionMonthlyLimit: 32 },
    ]) {
      expect(problem(await a.call(a.hr, 'PATCH', URL, payload)).code).toBe('VALIDATION_FAILED');
    }
    await a.call(a.hr, 'PATCH', URL, { correctionWindowDays: 7 });
  });

  it('refuses enforce and values out of range', async () => {
    const enforce = await a.call(a.admin, 'PATCH', URL, { locationMode: 'enforce' });
    expect(enforce.statusCode).toBe(422);
    expect(problem(enforce)).toMatchObject({
      code: 'LOCATION_MODE_NOT_AVAILABLE',
      errors: [{ path: 'locationMode' }],
    });
    const outOfRange = await a.call(a.admin, 'PATCH', URL, {
      accuracyThresholdM: 5,
      locationRetentionDays: 30,
    });
    expect(problem(outOfRange).code).toBe('VALIDATION_FAILED');
    expect((await a.call(a.admin, 'GET', URL)).json()).toMatchObject({ locationMode: 'flag' });
  });

  it('creates the row of a company that had none', async () => {
    const bare = await setUpCompany(app, testDb);
    const response = await bare.call(bare.hr, 'PATCH', URL, { requireLocation: false });
    expect(response.json()).toMatchObject({ ...DEFAULTS, requireLocation: false });
    expect((await entriesOf(bare.companyId)).map((entry) => entry.action)).toEqual([
      'create',
      'update',
    ]);
  });

  it('applies the permission matrix: Company and HR Admins only', async () => {
    const employee = await hireEmployee(app, testDb, a);
    for (const [method, payload] of [
      ['GET', undefined],
      ['PATCH', { maxShiftHours: 12 }],
    ] as const) {
      const response = await a.call(employee, method, URL, payload);
      expect(response.statusCode, method).toBe(403);
      expect(problem(response).code).toBe('FORBIDDEN');
    }
    expect(problem(await a.call(a.outsider, 'GET', URL)).code).toBe('TENANT_FORBIDDEN');
  });
});

describe('attendance_policies (tenant table)', () => {
  it('isolates the policy between companies, and it is never deleted', async () => {
    await expectTenantIsolation(
      testDb,
      attendancePolicies,
      async (companyId, tx) => {
        await tx.insert(attendancePolicies).values({ companyId });
        return companyId;
      },
      attendancePolicies.companyId,
    );
  });

  it('is backfilled for existing companies by the migration, once', async () => {
    const company = await insertCompany(testDb.db);
    const migration = readFileSync(
      join(MIGRATIONS_FOLDER, '0035_attendance_policies_rls.sql'),
      'utf8',
    );
    const backfill = migration
      .slice(migration.indexOf('-- backfill:start'), migration.indexOf('-- backfill:end'))
      .replaceAll('--> statement-breakpoint', '');
    await withClient(database.ownerUrl, (owner) => owner.query(backfill));
    await withClient(database.ownerUrl, (owner) => owner.query(backfill));
    const rows = await asSystem(() =>
      testDb.dbContext.withTenant(company.id, (tx) =>
        tx.select().from(attendancePolicies).where(eq(attendancePolicies.companyId, company.id)),
      ),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      locationMode: 'flag',
      flaggedArrangements: ['office'],
      clockInEarlyMinutes: 120,
      locationRetentionDays: 365,
    });
  });
});
