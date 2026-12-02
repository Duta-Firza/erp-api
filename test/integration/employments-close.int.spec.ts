import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runWithContext, systemContext } from '../../src/common/context/request-context';
import { employees } from '../../src/db/schema';
import { CompaniesService } from '../../src/org/companies/companies.service';
import { EmployeesService } from '../../src/people/employees/employees.service';
import { localDate } from '../../src/people/employment-rules';
import { PeopleProcessor } from '../../src/people/jobs/people.processor';
import { createApiTestApp } from '../support/api';
import { setUpCompany } from '../support/company-fixture';
import { asSystem, createTestDb, type TestDb, uniqueEmail } from '../support/db';
import { createIsolatedDatabase, type IsolatedDatabase } from '../support/isolated-database';

const DAY = 24 * 60 * 60 * 1000;

describe('people.employments.close (PPL-01)', () => {
  let database: IsolatedDatabase;
  let app: NestFastifyApplication;
  let testDb: TestDb;

  beforeAll(async () => {
    // Own database: a run handles every company of a timezone.
    database = await createIsolatedDatabase();
    app = await createApiTestApp({ databaseUrl: database.appUrl });
    testDb = createTestDb(database.appUrl);
  });

  afterAll(async () => {
    await app.close();
    await testDb.close();
    await database.drop();
  });

  async function pendingEnd(timeZone: 'Asia/Jakarta' | 'Asia/Jayapura') {
    const fixture = await setUpCompany(app, testDb, { defaultTimezone: timeZone });
    const created = await fixture.call(fixture.hr, 'POST', '/api/v1/employees', {
      email: uniqueEmail('closing'),
      fullName: 'Closing Person',
      employeeNo: 'C-1',
      employmentType: 'contract',
      workArrangement: 'field',
      joinDate: '2026-01-05',
    });
    const id = created.json<{ id: string }>().id;
    const endDate = localDate(timeZone, new Date(Date.now() + DAY));
    const ended = await fixture.call(fixture.hr, 'POST', `/api/v1/employees/${id}/end`, {
      endDate,
      endReason: 'contract_ended',
    });
    expect(ended.json()).toMatchObject({ status: 'active', endDate });
    return { companyId: fixture.companyId, id };
  }

  const statusOf = async (companyId: string, id: string) =>
    asSystem(() =>
      testDb.dbContext.withTenant(companyId, async (tx) => {
        const [row] = await tx.select().from(employees).where(eq(employees.id, id));
        return row?.status;
      }),
    );

  it('closes due employments of the companies in the scheduled timezone only', async () => {
    const east = await pendingEnd('Asia/Jayapura');
    const west = await pendingEnd('Asia/Jakarta');
    const processor = new PeopleProcessor(app.get(CompaniesService), app.get(EmployeesService));
    const run = (now: Date) =>
      runWithContext(systemContext('test'), () =>
        processor.closeEmployments({ timeZone: 'Asia/Jayapura' }, now),
      );

    // On the end date itself nothing closes; the day after, the employment ends.
    expect(await run(new Date(Date.now() + DAY))).toMatchObject({ companies: 1, closed: 0 });
    expect(await statusOf(east.companyId, east.id)).toBe('active');
    expect(await run(new Date(Date.now() + 2 * DAY + 60_000))).toEqual({ companies: 1, closed: 1 });
    expect(await statusOf(east.companyId, east.id)).toBe('ended');
    expect(await statusOf(west.companyId, west.id)).toBe('active');

    // A run for one company, and an idempotent second run.
    const one = (now: Date) =>
      runWithContext(systemContext('test'), () =>
        processor.closeEmployments({ companyId: west.companyId }, now),
      );
    expect(await one(new Date(Date.now() + 2 * DAY + 60_000))).toEqual({ companies: 1, closed: 1 });
    expect(await one(new Date(Date.now() + 2 * DAY + 60_000))).toEqual({ companies: 1, closed: 0 });
    expect(await statusOf(west.companyId, west.id)).toBe('ended');
  });
});
