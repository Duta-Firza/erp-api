import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { Transaction } from '../../src/db/db-context';
import { employeeImportRows, employeeImports, files } from '../../src/db/schema';
import { asUser, createTestDb, insertCompany, insertUser, type TestDb } from '../support/db';
import { sqlStateOf } from '../support/pg';
import { expectTenantIsolation } from '../support/tenant-isolation';

let testDb: TestDb;

beforeAll(() => {
  testDb = createTestDb(inject('databaseUrl'));
});

afterAll(async () => {
  await testDb.close();
});

/** An import of the company, with its `import` file. */
async function insertImport(tx: Transaction, companyId: string, status = 'validated' as const) {
  const fileId = randomUUID();
  await tx.insert(files).values({
    id: fileId,
    companyId,
    purpose: 'import',
    storageKey: `company/${companyId}/import/${fileId}`,
    originalName: 'pegawai.xlsx',
    mimeType: 'text/csv',
    sizeBytes: 10,
  });
  const [row] = await tx
    .insert(employeeImports)
    .values({ companyId, fileId, format: 'csv', status })
    .returning({ id: employeeImports.id });
  return row?.id ?? '';
}

describe('employee import tables RLS (PPL-04)', () => {
  it('isolates employee_imports', async () => {
    await expectTenantIsolation(testDb, employeeImports, (companyId, tx) =>
      insertImport(tx, companyId),
    );
  });

  it('isolates employee_import_rows', async () => {
    await expectTenantIsolation(testDb, employeeImportRows, async (companyId, tx) => {
      const importId = await insertImport(tx, companyId);
      const [row] = await tx
        .insert(employeeImportRows)
        .values({
          companyId,
          importId,
          rowNo: 2,
          data: { cells: ['x'], values: {} },
          status: 'invalid',
          errors: [{ field: 'email', code: 'required' }],
        })
        .returning({ id: employeeImportRows.id });
      return row?.id ?? '';
    });
  });

  it('allows one running import per company', async () => {
    const actor = await insertUser(testDb.db);
    const company = await insertCompany(testDb.db);
    await asUser(actor.id, async () => {
      await testDb.dbContext.withTenant(company.id, (tx) =>
        insertImport(tx, company.id, 'validating' as 'validated'),
      );
      const second = testDb.dbContext.withTenant(company.id, (tx) =>
        insertImport(tx, company.id, 'importing' as 'validated'),
      );
      expect(await sqlStateOf(second)).toBe('23505');
      // Finished imports do not count.
      await testDb.dbContext.withTenant(company.id, (tx) => insertImport(tx, company.id));
    });
  });
});
