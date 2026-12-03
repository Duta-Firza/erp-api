import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runLeaveReconcile } from '../../../src/cli/commands/leave-reconcile.command';
import {
  companies,
  leaveLedger,
  leaveReconciliationRuns,
  leaveSettings,
  leaveTypes,
} from '../../../src/db/schema';
import { LeaveAccrualTick } from '../../../src/leave/ledger/leave-accrual-tick';
import { LeaveReconciliationService } from '../../../src/leave/ledger/leave-reconciliation.service';
import { createApiTestApp, insertUserWithPassword, signIn } from '../../support/api';
import { type CompanyFixture, setUpCompanyViaApi } from '../../support/company-fixture';
import { asSystem, createTestDb, grantGroupRole, type TestDb } from '../../support/db';
import { createIsolatedDatabase, type IsolatedDatabase } from '../../support/isolated-database';
import { type Hired, hireEmployee } from '../../support/people';
import { sqlStateOf, withClient } from '../../support/pg';
import { expectTenantIsolation } from '../../support/tenant-isolation';

let database: IsolatedDatabase;
let app: NestFastifyApplication;
let testDb: TestDb;
let superToken: string;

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

async function companyStartingOn(startDate: string, timezone?: 'Asia/Makassar' | 'Asia/Jayapura') {
  const company = await setUpCompanyViaApi(
    app,
    testDb,
    superToken,
    timezone === undefined ? {} : { defaultTimezone: timezone },
  );
  await asSystem(() =>
    testDb.dbContext.withTenant(company.companyId, (tx) =>
      tx
        .update(leaveSettings)
        .set({ leaveStartDate: startDate })
        .where(eq(leaveSettings.companyId, company.companyId)),
    ),
  );
  return company;
}

async function typeId(company: CompanyFixture, code: string): Promise<string> {
  const [row] = await asSystem(() =>
    testDb.dbContext.withTenant(company.companyId, (tx) =>
      tx
        .select({ id: leaveTypes.id })
        .from(leaveTypes)
        .where(and(eq(leaveTypes.companyId, company.companyId), eq(leaveTypes.code, code))),
    ),
  );
  return row?.id ?? '';
}

function ledgerOf(company: CompanyFixture, person: Hired, leaveTypeId: string) {
  return asSystem(() =>
    testDb.dbContext.withTenant(company.companyId, (tx) =>
      tx
        .select()
        .from(leaveLedger)
        .where(
          and(
            eq(leaveLedger.employeeId, person.employeeId),
            eq(leaveLedger.leaveTypeId, leaveTypeId),
          ),
        ),
    ),
  );
}

const tick = (company: CompanyFixture, iso: string) =>
  asSystem(() => app.get(LeaveAccrualTick).runCompany(company.companyId, new Date(iso)));

const summarize = (rows: Awaited<ReturnType<typeof ledgerOf>>) =>
  rows
    .map((row) => [row.entryType, row.days, row.periodStart, row.expiresOn])
    .sort(
      (a, b) =>
        String(a[2]).localeCompare(String(b[2])) ||
        String(a[0]).localeCompare(String(b[0])) ||
        Number(a[1]) - Number(b[1]),
    );

describe('the accrual tick (LEV-03)', () => {
  it('grants, closes with carry-over and expiry, expires carried days, and is idempotent', async () => {
    const company = await companyStartingOn('2025-01-01');
    const budi = await hireEmployee(app, testDb, company, { joinDate: '2024-01-08' });
    const annual = await typeId(company, 'ANNUAL');
    // A missed year is caught up in one run.
    await tick(company, '2026-03-01T00:30:00+07:00');
    expect(summarize(await ledgerOf(company, budi, annual))).toEqual([
      ['carry_over', -6, '2025-01-01', null],
      ['expiry', -6, '2025-01-01', null],
      ['grant', 12, '2025-01-01', null],
      ['carry_over', 6, '2026-01-01', '2026-06-30'],
      ['grant', 12, '2026-01-01', null],
    ]);
    expect(await tick(company, '2026-03-01T00:30:00+07:00')).toEqual({});
    await tick(company, '2026-07-01T00:30:00+07:00');
    const rows = await ledgerOf(company, budi, annual);
    expect(
      rows.filter((row) => row.entryType === 'expiry' && row.periodStart === '2026-01-01'),
    ).toEqual([expect.objectContaining({ days: -6, effectiveDate: '2026-06-30' })]);
    const balance = rows
      .filter((row) => row.periodStart === '2026-01-01')
      .reduce((sum, row) => sum + row.days, 0);
    expect(balance).toBe(12);
  });

  it('runs only for the companies at local midnight', async () => {
    const jakarta = await companyStartingOn('2026-01-01');
    const makassar = await companyStartingOn('2026-01-01', 'Asia/Makassar');
    const jayapura = await companyStartingOn('2026-01-01', 'Asia/Jayapura');
    const due = (iso: string) =>
      asSystem(() => app.get(LeaveAccrualTick).dueCompanies(new Date(iso)));
    expect(await due('2026-12-03T17:00:00Z')).toContain(jakarta.companyId);
    expect(await due('2026-12-03T17:00:00Z')).not.toContain(makassar.companyId);
    expect(await due('2026-12-03T16:00:00Z')).toContain(makassar.companyId);
    expect(await due('2026-12-03T15:00:00Z')).toContain(jayapura.companyId);
  });
});

describe('the ledger is append-only (LEV-03)', () => {
  it('refuses updates and deletes by erp_app', async () => {
    const company = await companyStartingOn('2025-01-01');
    const budi = await hireEmployee(app, testDb, company, { joinDate: '2024-01-08' });
    await tick(company, '2025-06-01T00:30:00+07:00');
    const [row] = await ledgerOf(company, budi, await typeId(company, 'ANNUAL'));
    const update = asSystem(() =>
      testDb.dbContext.withTenant(company.companyId, (tx) =>
        tx
          .update(leaveLedger)
          .set({ days: 99 })
          .where(eq(leaveLedger.id, row?.id ?? '')),
      ),
    );
    expect(await sqlStateOf(update)).toBe('42501');
    const remove = asSystem(() =>
      testDb.dbContext.withTenant(company.companyId, (tx) =>
        tx.delete(leaveLedger).where(eq(leaveLedger.id, row?.id ?? '')),
      ),
    );
    expect(await sqlStateOf(remove)).toBe('42501');
  });
});

describe('the reconciliation (LEV-03)', () => {
  it('finds a forged row, stores the run and fails the CLI', async () => {
    const company = await companyStartingOn('2025-01-01');
    const budi = await hireEmployee(app, testDb, company, { joinDate: '2024-01-08' });
    const annual = await typeId(company, 'ANNUAL');
    await tick(company, '2025-06-01T00:30:00+07:00');
    const clean = await asSystem(() =>
      app
        .get(LeaveReconciliationService)
        .run(company.companyId, 'schedule', undefined, new Date('2025-06-01T03:00:00+07:00')),
    );
    expect(clean).toMatchObject({ status: 'completed', errorCount: 0, checkedCount: 1 });
    // The owner forges a usage row without a request.
    await withClient(database.ownerUrl, async (client) => {
      await client.query('begin');
      await client.query(`select set_config('app.company_id', $1, true)`, [company.companyId]);
      await client.query(
        `insert into leave_ledger (company_id, employee_id, leave_type_id, period_start, period_end, entry_type, days, effective_date, idempotency_key)
         values ($1, $2, $3, '2025-01-01', '2025-12-31', 'usage', -1, '2025-05-05', 'forged')`,
        [company.companyId, budi.employeeId, annual],
      );
      await client.query('commit');
    });
    const lines: string[] = [];
    const [{ code: companyCode } = { code: '' }] = await testDb.db
      .select({ code: companies.code })
      .from(companies)
      .where(eq(companies.id, company.companyId));
    const errors = await runLeaveReconcile(
      app,
      { company: companyCode },
      { out: (line) => lines.push(line) },
    );
    expect(errors).toBeGreaterThan(0);
    expect(lines.join('\n')).toContain('missing_request');
    const latest = await company.call(company.hr, 'GET', '/api/v1/leave/reconciliation');
    expect(latest.json()).toMatchObject({ latest: { trigger: 'cli', errorCount: errors } });
  });

  it('queues a run on demand for leave.balance.adjust', async () => {
    const company = await companyStartingOn('2025-01-01');
    const employee = await hireEmployee(app, testDb, company);
    expect(
      (await company.call(employee, 'POST', '/api/v1/leave/reconciliation/run')).statusCode,
    ).toBe(403);
    const started = await company.call(company.hr, 'POST', '/api/v1/leave/reconciliation/run');
    expect(started.statusCode, started.body).toBe(202);
    const runs = await asSystem(() =>
      testDb.dbContext.withTenant(company.companyId, (tx) =>
        tx.select().from(leaveReconciliationRuns),
      ),
    );
    expect(runs).toEqual([
      expect.objectContaining({ id: started.json<{ runId: string }>().runId, status: 'running' }),
    ]);
  });
});

describe('reading the ledger (LEV-03)', () => {
  it('shows my own rows with labels and a running balance, and anyone’s to HR only', async () => {
    const company = await companyStartingOn('2025-01-01');
    const budi = await hireEmployee(app, testDb, company, { joinDate: '2024-01-08' });
    const annual = await typeId(company, 'ANNUAL');
    await tick(company, '2026-03-01T00:30:00+07:00');
    const mine = await company.call(
      budi,
      'GET',
      `/api/v1/me/leave/ledger?leaveTypeId=${annual}&periodStart=2025-06-01`,
    );
    expect(mine.statusCode, mine.body).toBe(200);
    expect(mine.json()).toMatchObject({
      period: { start: '2025-01-01', end: '2025-12-31' },
      entries: [
        { entryType: 'grant', label: 'Hak cuti 2025', runningBalance: 12 },
        { entryType: 'carry_over', label: 'Sisa dibawa ke 2026', runningBalance: 6 },
        { entryType: 'expiry', label: 'Hangus', runningBalance: 0 },
      ],
    });
    expect(
      (await company.call(company.outsider, 'GET', `/api/v1/me/leave/ledger?leaveTypeId=${annual}`))
        .statusCode,
    ).toBe(403);
    const other = await hireEmployee(app, testDb, company);
    expect(
      (
        await company.call(
          other,
          'GET',
          `/api/v1/leave/employees/${budi.employeeId}/ledger?leaveTypeId=${annual}`,
        )
      ).statusCode,
    ).toBe(403);
    const hr = await company.call(
      company.hr,
      'GET',
      `/api/v1/leave/employees/${budi.employeeId}/ledger?leaveTypeId=${annual}&periodStart=2026-02-01`,
    );
    expect(hr.json<{ entries: unknown[] }>().entries).toHaveLength(2);
  });
});

describe('ledger isolation (LEV-03)', () => {
  it('isolates the runs, and keeps one company’s ledger out of another', async () => {
    await expectTenantIsolation(testDb, leaveReconciliationRuns, async (companyId, tx) => {
      const [row] = await tx
        .insert(leaveReconciliationRuns)
        .values({ companyId, trigger: 'manual' })
        .returning({ id: leaveReconciliationRuns.id });
      return row?.id ?? '';
    });
    const a = await companyStartingOn('2025-01-01');
    const b = await companyStartingOn('2025-01-01');
    const budi = await hireEmployee(app, testDb, a, { joinDate: '2024-01-08' });
    await tick(a, '2025-06-01T00:30:00+07:00');
    const fromB = await asSystem(() =>
      testDb.dbContext.withTenant(b.companyId, (tx) =>
        tx.select().from(leaveLedger).where(eq(leaveLedger.employeeId, budi.employeeId)),
      ),
    );
    expect(fromB).toEqual([]);
    const forged = asSystem(() =>
      testDb.dbContext.withTenant(b.companyId, (tx) =>
        tx.insert(leaveLedger).values({
          companyId: a.companyId,
          employeeId: budi.employeeId,
          leaveTypeId: budi.employeeId,
          periodStart: '2025-01-01',
          periodEnd: '2025-12-31',
          entryType: 'grant',
          days: 1,
          effectiveDate: '2025-01-01',
          idempotencyKey: 'cross',
        }),
      ),
    );
    expect(await sqlStateOf(forged)).toBe('42501');
  });
});
