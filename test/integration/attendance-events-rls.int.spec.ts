import { randomBytes } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { Transaction } from '../../src/db/db-context';
import { attendanceConsents, attendanceEvents, employees } from '../../src/db/schema';
import {
  asSystem,
  createTestDb,
  insertCompany,
  insertUser,
  type TestDb,
  uniqueSuffix,
} from '../support/db';
import { sqlStateOf } from '../support/pg';
import { expectTenantIsolation } from '../support/tenant-isolation';

const INSUFFICIENT_PRIVILEGE = '42501';

let testDb: TestDb;

beforeAll(() => {
  testDb = createTestDb(inject('databaseUrl'));
});

afterAll(async () => {
  await testDb.close();
});

async function insertEmployee(companyId: string, tx: Transaction): Promise<string> {
  const user = await insertUser(tx);
  const [row] = await tx
    .insert(employees)
    .values({
      companyId,
      userId: user.id,
      employeeNo: `E-${uniqueSuffix(6)}`,
      employmentType: 'permanent',
      workArrangement: 'office',
      joinDate: '2026-01-05',
    })
    .returning({ id: employees.id });
  return row?.id ?? '';
}

async function insertEvent(companyId: string, tx: Transaction): Promise<string> {
  const [row] = await tx
    .insert(attendanceEvents)
    .values({
      companyId,
      employeeId: await insertEmployee(companyId, tx),
      kind: 'in',
      occurredAt: new Date(),
      localDate: '2026-12-03',
      timezone: 'Asia/Jakarta',
      latitude: -6.2,
      longitude: 106.8,
      accuracyM: 12,
      flags: [],
      device: { label: 'Chrome · Android', kind: 'mobile' },
      idempotencyKey: `key-${uniqueSuffix()}`,
      requestHash: randomBytes(32),
    })
    .returning({ id: attendanceEvents.id });
  return row?.id ?? '';
}

describe('attendance_events (append-only tenant table, ATT-04)', () => {
  it('isolates events between companies', async () => {
    await expectTenantIsolation(testDb, attendanceEvents, insertEvent);
  });

  it('lets erp_app change only the anonymization and geocoding columns, and delete nothing', async () => {
    const company = await insertCompany(testDb.db);
    await asSystem(() =>
      testDb.dbContext.withTenant(company.id, async (tx) => {
        const id = await insertEvent(company.id, tx);
        const byId = eq(attendanceEvents.id, id);
        await tx.execute(sql.raw('savepoint probe'));
        const rewrites: [string, Partial<typeof attendanceEvents.$inferInsert>][] = [
          ['kind', { kind: 'out' }],
          ['occurred_at', { occurredAt: new Date(0) }],
          ['local_date', { localDate: '2026-01-01' }],
          ['within_location', { withinLocation: true }],
          ['flags', { flags: ['offline'] }],
          ['note', { note: 'Rewritten' }],
          ['company_id', { companyId: company.id }],
        ];
        for (const [name, set] of rewrites) {
          expect(
            await sqlStateOf(tx.update(attendanceEvents).set(set).where(byId)),
            `${name} is not updatable`,
          ).toBe(INSUFFICIENT_PRIVILEGE);
          await tx.execute(sql.raw('rollback to savepoint probe'));
        }
        expect(await sqlStateOf(tx.delete(attendanceEvents).where(byId))).toBe(
          INSUFFICIENT_PRIVILEGE,
        );
        await tx.execute(sql.raw('rollback to savepoint probe'));
        const anonymized = await tx
          .update(attendanceEvents)
          .set({
            latitude: null,
            longitude: null,
            accuracyM: null,
            distanceM: null,
            device: null,
            address: 'Jl. Sudirman',
            addressResolvedAt: new Date(),
            anonymizedAt: new Date(),
          })
          .where(byId)
          .returning({ id: attendanceEvents.id });
        expect(anonymized).toEqual([{ id }]);
      }),
    );
  });

  it('keeps the idempotency key unique per employee', async () => {
    const company = await insertCompany(testDb.db);
    const state = await sqlStateOf(
      asSystem(() =>
        testDb.dbContext.withTenant(company.id, async (tx) => {
          const employeeId = await insertEmployee(company.id, tx);
          const values = {
            companyId: company.id,
            employeeId,
            kind: 'in' as const,
            occurredAt: new Date(),
            localDate: '2026-12-03',
            timezone: 'Asia/Jakarta' as const,
            flags: [],
            idempotencyKey: 'same-key',
            requestHash: randomBytes(32),
          };
          await tx.insert(attendanceEvents).values(values);
          await tx.insert(attendanceEvents).values(values);
        }),
      ),
    );
    expect(state).toBe('23505');
  });
});

describe('attendance_consents (tenant table, ATT-04)', () => {
  it('isolates consents between companies, and they are never rewritten', async () => {
    await expectTenantIsolation(testDb, attendanceConsents, async (companyId, tx) => {
      const [row] = await tx
        .insert(attendanceConsents)
        .values({ companyId, employeeId: await insertEmployee(companyId, tx), version: 1 })
        .returning({ id: attendanceConsents.id });
      return row?.id ?? '';
    });
    const company = await insertCompany(testDb.db);
    const update = asSystem(() =>
      testDb.dbContext.withTenant(company.id, async (tx) => {
        const [row] = await tx
          .insert(attendanceConsents)
          .values({
            companyId: company.id,
            employeeId: await insertEmployee(company.id, tx),
            version: 1,
          })
          .returning({ id: attendanceConsents.id });
        await tx
          .update(attendanceConsents)
          .set({ version: 2 })
          .where(eq(attendanceConsents.id, row?.id ?? ''));
      }),
    );
    expect(await sqlStateOf(update)).toBe(INSUFFICIENT_PRIVILEGE);
  });
});
