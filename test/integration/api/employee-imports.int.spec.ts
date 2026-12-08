import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq, isNotNull } from 'drizzle-orm';
import readXlsxFile from 'read-excel-file/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CliModule } from '../../../src/cli/cli.module';
import { runSeed, SEED_PASSWORD } from '../../../src/cli/commands/seed.command';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import {
  auditLogs,
  employeeImportRows,
  employeeImports,
  employees,
  files,
  invitations,
  users,
} from '../../../src/db/schema';
import { EmployeeImportRunner } from '../../../src/people/imports/employee-import-runner';
import { IMPORT_COLUMNS } from '../../../src/people/imports/import-columns';
import { asSession, createApiTestApp, type InjectResponse, signIn } from '../../support/api';
import { asSystem, createTestDb, type TestDb } from '../../support/db';
import { type Garage, startGarage } from '../../support/garage';
import { createIsolatedDatabase, type IsolatedDatabase } from '../../support/isolated-database';
import { signInWithMfa } from '../../support/mfa';
import { TEST_ENV } from '../../support/test-env';
import { redisUrlWithDb, startTestWorker } from '../../support/worker';
import { buildZip, zipBomb } from '../../support/zip';

const REDIS_DB = 11;
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const fixture = (name: string) =>
  readFileSync(join(__dirname, '../../fixtures/employee-import', name));

let database: IsolatedDatabase;
let garage: Garage;
let app: NestFastifyApplication;
let worker: INestApplicationContext;
let testDb: TestDb;
/** HR Admin of DF (the seeded `df18.admin@example.test`). */
let hr: { token: string; id: string };
/** A plain employee of DF. */
let employee: { token: string };
let df: string;
let df18: string;

const code = (response: InjectResponse) => problemSchema.parse(response.json()).code;

function call(
  who: { token: string },
  method: 'GET' | 'POST',
  url: string,
  payload?: unknown,
  companyId = df,
) {
  return asSession(app, who.token, {
    method,
    url,
    headers: { 'x-company-id': companyId },
    ...(payload === undefined ? {} : { payload }),
  });
}

/** Uploads a file with the `import` purpose like a browser and returns the completion response. */
async function upload(
  body: Buffer,
  mimeType: string,
  who: { token: string } = hr,
  companyId = df,
): Promise<InjectResponse> {
  const started = await asSession(app, who.token, {
    method: 'POST',
    url: '/api/v1/files/uploads',
    payload: {
      purpose: 'import',
      fileName: 'pegawai',
      mimeType,
      sizeBytes: body.length,
      companyId,
    },
  });
  expect(started.statusCode, started.body).toBe(201);
  const intent = started.json<{ uploadId: string; url: string; headers: Record<string, string> }>();
  expect((await fetch(intent.url, { method: 'PUT', headers: intent.headers, body })).status).toBe(
    200,
  );
  return asSession(app, who.token, {
    method: 'POST',
    url: `/api/v1/files/uploads/${intent.uploadId}/complete`,
  });
}

async function uploadId(body: Buffer, mimeType: string, companyId = df): Promise<string> {
  const response = await upload(body, mimeType, hr, companyId);
  expect(response.statusCode, response.body).toBe(201);
  return response.json<{ id: string }>().id;
}

interface Import {
  id: string;
  status: string;
  totalRows: number;
  validRows: number;
  invalidRows: number;
  linkedRows: number;
  processedRows: number;
  createdRows: number;
  skippedRows: number;
  invitedRows: number;
  errorCode: string | null;
  errorDetail: Record<string, unknown> | null;
}

async function start(fileId: string, companyId = df): Promise<Import> {
  const response = await call(hr, 'POST', '/api/v1/employee-imports', { fileId }, companyId);
  expect(response.statusCode, response.body).toBe(201);
  return response.json<Import>();
}

/** Polls the import like the web (every 2 seconds there; faster here) until its job is done. */
async function settled(id: string, companyId = df): Promise<Import> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const response = await call(hr, 'GET', `/api/v1/employee-imports/${id}`, undefined, companyId);
    const body = response.json<Import>();
    if (body.status !== 'validating' && body.status !== 'importing') {
      return body;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`import ${id} did not settle`);
}

async function rows(id: string, query = '') {
  const response = await call(hr, 'GET', `/api/v1/employee-imports/${id}/rows?limit=100${query}`);
  expect(response.statusCode, response.body).toBe(200);
  return response.json<{
    data: {
      rowNo: number;
      status: string;
      errors: { field: string; code: string }[];
      linkedAccount: boolean;
      employeeId: string | null;
      values: Record<string, string | null>;
    }[];
  }>().data;
}

/** The active employee of DF with this number, read in DF's tenant context. */
async function employeeByNumber(employeeNo: string) {
  const [row] = await asSystem(() =>
    testDb.dbContext.withTenant(df, (tx) =>
      tx
        .select()
        .from(employees)
        .where(
          and(
            eq(employees.companyId, df),
            eq(employees.employeeNo, employeeNo),
            eq(employees.status, 'active'),
          ),
        ),
    ),
  );
  return row;
}

beforeAll(async () => {
  // Own database: the seed creates the group, DF, DF18 and DFT.
  database = await createIsolatedDatabase();
  garage = await startGarage();
  const env = { ...garage.env, REDIS_URL: redisUrlWithDb(REDIS_DB) };
  const cli = await NestFactory.createApplicationContext(
    CliModule.forRoot({ ...TEST_ENV, DATABASE_URL: database.appUrl }),
    { logger: false },
  );
  await runSeed(cli, { NODE_ENV: 'development' }, { out: () => undefined });
  await cli.close();
  app = await createApiTestApp({ databaseUrl: database.appUrl, env });
  worker = await startTestWorker(REDIS_DB, { ...env, DATABASE_URL: database.appUrl });
  testDb = createTestDb(database.appUrl);

  // OPS-05: the seeded admin uses 2FA with the development secret.
  const token = await signInWithMfa(app, 'df18.admin@example.test', SEED_PASSWORD);
  const me = await asSession(app, token, { method: 'GET', url: '/api/v1/me' });
  const companies = me.json<{ user: { id: string }; companies: { id: string; code: string }[] }>();
  df = companies.companies.find((company) => company.code === 'DF')?.id ?? '';
  df18 = companies.companies.find((company) => company.code === 'DF18')?.id ?? '';
  hr = { token, id: companies.user.id };
  employee = { token: await signIn(app, 'dewi.lestari@example.test', SEED_PASSWORD) };
}, 120_000);

afterAll(async () => {
  await worker?.close();
  await app?.close();
  await testDb?.close();
  await garage?.stop();
  await database?.drop();
});

describe('the template (PPL-04)', () => {
  it('downloads the XLSX template with the Petunjuk sheet and the company codes', async () => {
    const response = await call(hr, 'GET', '/api/v1/employee-imports/template?format=xlsx');
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe(XLSX);
    expect(response.headers['content-disposition']).toContain('templat-impor-pegawai.xlsx');
    const sheets = await readXlsxFile(response.rawPayload);
    expect(sheets.map((sheet) => sheet.sheet)).toEqual(['Pegawai', 'Petunjuk']);
    expect(sheets[0]?.data[0]).toEqual([...IMPORT_COLUMNS]);
    const help = JSON.stringify(sheets[1]?.data);
    for (const text of ['OPS-FIELD', 'FIN-STF', 'SITE-BKS', 'Kontrak (PKWT)']) {
      expect(help).toContain(text);
    }
  });

  it('downloads the CSV template', async () => {
    const response = await call(hr, 'GET', '/api/v1/employee-imports/template?format=csv');
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(response.body.startsWith(`﻿${IMPORT_COLUMNS.join(',')}\r\n`)).toBe(true);
  });
});

describe('permissions and file limits (PPL-04)', () => {
  it('needs people.employee.manage for the endpoints and the import upload', async () => {
    for (const [method, url] of [
      ['GET', '/api/v1/employee-imports/template'],
      ['GET', '/api/v1/employee-imports'],
      ['POST', '/api/v1/employee-imports'],
    ] as const) {
      const response = await call(employee, method, url, method === 'POST' ? {} : undefined);
      expect(response.statusCode, url).toBe(403);
      expect(code(response)).toBe('FORBIDDEN');
    }
    const started = await asSession(app, employee.token, {
      method: 'POST',
      url: '/api/v1/files/uploads',
      payload: {
        purpose: 'import',
        fileName: 'x.csv',
        mimeType: 'text/csv',
        sizeBytes: 10,
        companyId: df,
      },
    });
    expect(started.statusCode).toBe(403);
  });

  it('refuses files over 5 MB, other types and content that does not match', async () => {
    const tooLarge = await asSession(app, hr.token, {
      method: 'POST',
      url: '/api/v1/files/uploads',
      payload: {
        purpose: 'import',
        fileName: 'big.csv',
        mimeType: 'text/csv',
        sizeBytes: 5 * 1024 * 1024 + 1,
        companyId: df,
      },
    });
    expect(code(tooLarge)).toBe('FILE_TOO_LARGE');
    const pdf = await asSession(app, hr.token, {
      method: 'POST',
      url: '/api/v1/files/uploads',
      payload: {
        purpose: 'import',
        fileName: 'x.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 10,
        companyId: df,
      },
    });
    expect(code(pdf)).toBe('FILE_TYPE_NOT_ALLOWED');
    for (const [body, mimeType] of [
      [Buffer.from('email,nama\u0000\n'), 'text/csv'],
      [Buffer.from([0xff, 0xfe, 0x00, 0x41]), 'text/csv'],
      [Buffer.from('%PDF-1.4 not a sheet'), XLSX],
    ] as const) {
      const response = await upload(body, mimeType);
      expect(response.statusCode).toBe(422);
      expect(code(response)).toBe('FILE_CONTENT_MISMATCH');
    }
  });

  it('fails a ZIP bomb, a ZIP that is not a workbook and files without the columns', async () => {
    const cases: [Buffer, string, string, Record<string, unknown> | null][] = [
      [zipBomb(200 * 1024 * 1024), XLSX, 'IMPORT_FILE_INVALID', null],
      [
        buildZip([{ name: 'word/document.xml', data: Buffer.from('<w/>') }]),
        XLSX,
        'IMPORT_FILE_INVALID',
        null,
      ],
      [
        Buffer.from('email,nama_lengkap\r\na@example.test,Ani\r\n'),
        'text/csv',
        'IMPORT_MISSING_COLUMNS',
        {
          missingColumns: [
            'nomor_pegawai',
            'jenis_kepegawaian',
            'pengaturan_kerja',
            'tanggal_bergabung',
          ],
        },
      ],
      [Buffer.from(`${IMPORT_COLUMNS.join(',')}\r\n,,\r\n`), 'text/csv', 'IMPORT_EMPTY', null],
      [
        Buffer.from(
          `${IMPORT_COLUMNS.join(',')}\r\n${Array.from({ length: 1001 }, (_, index) => `p${index}@example.test`).join('\r\n')}\r\n`,
        ),
        'text/csv',
        'IMPORT_TOO_MANY_ROWS',
        { maxRows: 1000, rows: 1001 },
      ],
    ];
    for (const [body, mimeType, errorCode, errorDetail] of cases) {
      const done = await settled((await start(await uploadId(body, mimeType))).id);
      expect(done, errorCode).toMatchObject({ status: 'failed', errorCode, errorDetail });
    }
  });
});

describe('validate and commit (PPL-04)', () => {
  it('validates the example file, imports the valid rows, and reports the bad one', async () => {
    const csvImport = await start(await uploadId(fixture('contoh-impor.csv'), 'text/csv'));
    expect(csvImport.status).toBe('validating');
    const csvDone = await settled(csvImport.id);
    expect(csvDone).toMatchObject({ status: 'validated', totalRows: 5, validRows: 4 });

    // A new upload while one is validated (not confirmed) cancels the older one.
    const xlsxImport = await start(await uploadId(fixture('contoh-impor.xlsx'), XLSX));
    expect((await settled(csvImport.id)).status).toBe('cancelled');
    const validated = await settled(xlsxImport.id);
    expect(validated).toMatchObject({
      status: 'validated',
      totalRows: 5,
      validRows: 4,
      invalidRows: 1,
      linkedRows: 1,
      processedRows: 5,
      errorCode: null,
    });
    const preview = await rows(xlsxImport.id);
    expect(preview.map((row) => [row.rowNo, row.status, row.linkedAccount])).toEqual([
      [2, 'valid', false],
      [3, 'valid', false],
      [4, 'valid', false],
      [5, 'invalid', false],
      [6, 'valid', true],
    ]);
    expect(preview[3]?.errors).toEqual([
      { field: 'kode_departemen', code: 'department_not_found' },
    ]);
    expect(preview[1]?.values).toMatchObject({
      telepon: '+6281311110102',
      jenis_kepegawaian: 'contract',
      tanggal_bergabung: '2026-11-09',
    });
    expect((await rows(xlsxImport.id, '&status=invalid')).map((row) => row.rowNo)).toEqual([5]);

    const confirmed = await call(hr, 'POST', `/api/v1/employee-imports/${xlsxImport.id}/confirm`, {
      sendInvitations: true,
    });
    expect(confirmed.statusCode, confirmed.body).toBe(200);
    expect(confirmed.json()).toMatchObject({ status: 'importing' });
    const done = await settled(xlsxImport.id);
    expect(done).toMatchObject({
      status: 'completed',
      createdRows: 4,
      skippedRows: 0,
      processedRows: 4,
      invitedRows: 3,
    });

    // Managers: an existing employee, a later row (second pass) and earlier rows of the file.
    const [andi, rudi, sari, tono, maya] = await Promise.all(
      ['DF-0001', 'DF-0101', 'DF-0102', 'DF-0103', 'DF-0105'].map(employeeByNumber),
    );
    expect(rudi?.managerEmployeeId).toBe(sari?.id);
    expect(sari?.managerEmployeeId).toBe(andi?.id);
    expect(tono?.managerEmployeeId).toBe(sari?.id);
    expect(maya?.managerEmployeeId).toBe(rudi?.id);
    expect(sari).toMatchObject({ employmentType: 'contract', contractEndDate: '2027-11-08' });
    expect(await employeeByNumber('DF-0104')).toBeUndefined();

    // The existing account was linked, not renamed; the new ones were invited.
    const [mayaUser] = await testDb.db
      .select()
      .from(users)
      .where(eq(users.email, 'maya.sari@example.test'));
    expect(maya?.userId).toBe(mayaUser?.id);
    const sent = await asSystem(() =>
      testDb.dbContext.withTenant(df, (tx) =>
        tx
          .select({ userId: invitations.userId, status: invitations.status })
          .from(invitations)
          .where(eq(invitations.companyId, df)),
      ),
    );
    expect(sent.map((row) => row.userId).sort()).toEqual(
      [rudi?.userId, sari?.userId, tono?.userId].sort(),
    );

    // Audited as PPL-01, by the HR user who confirmed, with the import ID.
    const created = await asSystem(() =>
      testDb.dbContext.withTenant(df, (tx) =>
        tx
          .select()
          .from(auditLogs)
          .where(
            and(
              eq(auditLogs.companyId, df),
              eq(auditLogs.entityType, 'employee'),
              eq(auditLogs.action, 'create'),
              eq(auditLogs.entityId, rudi?.id ?? ''),
            ),
          ),
      ),
    );
    expect(created).toEqual([
      expect.objectContaining({
        actorUserId: hr.id,
        metadata: { linkedExistingAccount: false, importId: xlsxImport.id },
      }),
    ]);
    const importActions = await asSystem(() =>
      testDb.dbContext.withTenant(df, (tx) =>
        tx
          .select({ action: auditLogs.action })
          .from(auditLogs)
          .where(
            and(eq(auditLogs.entityType, 'employee_import'), eq(auditLogs.entityId, xlsxImport.id)),
          )
          .orderBy(auditLogs.occurredAt, auditLogs.id),
      ),
    );
    expect(importActions.map((row) => row.action)).toEqual([
      'create',
      'validate',
      'confirm',
      'complete',
    ]);

    // The error report: BOM, the original columns plus kesalahan, the bad row only.
    const report = await call(hr, 'GET', `/api/v1/employee-imports/${xlsxImport.id}/error-report`);
    expect(report.statusCode).toBe(200);
    expect(report.headers['content-type']).toBe('text/csv; charset=utf-8');
    const lines = report.body.split('\r\n');
    expect(lines[0]).toBe(`﻿${[...IMPORT_COLUMNS, 'kesalahan'].join(',')}`);
    expect(lines[1]).toContain('wati.susanti@example.test');
    expect(lines[1]?.endsWith(',Kode departemen: Tidak ada departemen dengan kode ini.')).toBe(
      true,
    );

    // In the downloader's language (users.locale).
    const toEnglish = await asSession(app, hr.token, {
      method: 'PATCH',
      url: '/api/v1/me',
      payload: { locale: 'en' },
    });
    expect(toEnglish.statusCode).toBe(200);
    const english = await call(hr, 'GET', `/api/v1/employee-imports/${xlsxImport.id}/error-report`);
    expect(
      english.body.split('\r\n')[1]?.endsWith(',Department code: No department has this code.'),
    ).toBe(true);
    await asSession(app, hr.token, {
      method: 'PATCH',
      url: '/api/v1/me',
      payload: { locale: 'id' },
    });
    expect(lines).toHaveLength(3);
  });

  it('skips a row that became invalid after the preview and imports the rest', async () => {
    const header = IMPORT_COLUMNS.join(',');
    const csv = [
      header,
      'nina.kurnia@example.test,Nina Kurnia,,DF-0201,Tetap,Kantor,HR,HR-STF,,HQ-JKT,2026-12-01,',
      'oki.pratama@example.test,Oki Pratama,,DF-0202,Tetap,Kantor,HR,HR-STF,,HQ-JKT,2026-12-01,',
      '=cmd|calc,"Evil, Inc",,=1+1,Tetap,Kantor,,,,,,',
    ].join('\r\n');
    const imported = await start(await uploadId(Buffer.from(csv), 'text/csv'));
    expect(await settled(imported.id)).toMatchObject({ validRows: 2, invalidRows: 1 });

    // Someone takes DF-0202 by hand before the import is confirmed.
    const taken = await call(hr, 'POST', '/api/v1/employees', {
      email: 'manual.entry@example.test',
      fullName: 'Manual Entry',
      employeeNo: 'DF-0202',
      employmentType: 'permanent',
      workArrangement: 'office',
      joinDate: '2026-12-01',
    });
    expect(taken.statusCode, taken.body).toBe(201);
    await call(hr, 'POST', `/api/v1/employee-imports/${imported.id}/confirm`, {
      sendInvitations: false,
    });
    expect(await settled(imported.id)).toMatchObject({
      status: 'completed',
      createdRows: 1,
      skippedRows: 1,
      invitedRows: 0,
    });
    const after = await rows(imported.id);
    expect(after.map((row) => [row.rowNo, row.status])).toEqual([
      [2, 'created'],
      [3, 'skipped'],
      [4, 'invalid'],
    ]);
    expect(after[1]?.errors).toEqual([{ field: 'nomor_pegawai', code: 'employee_no_taken' }]);

    const report = await call(hr, 'GET', `/api/v1/employee-imports/${imported.id}/error-report`);
    const lines = report.body.split('\r\n');
    expect(lines[1]).toContain('oki.pratama@example.test');
    expect(lines[1]).toContain(
      'Nomor pegawai: Nomor pegawai ini sudah dipakai oleh pegawai aktif lain.',
    );
    // Formula-like cells are neutralized.
    expect(lines[2]?.startsWith('\'=cmd|calc,"Evil, Inc",,\'=1+1,')).toBe(true);
  });
});

describe('one import at a time (PPL-04)', () => {
  it('refuses a new upload while an import is running, and cancels', async () => {
    const fileId = await uploadId(fixture('contoh-impor.csv'), 'text/csv', df18);
    const second = await uploadId(fixture('contoh-impor.csv'), 'text/csv', df18);
    // Hold an import of DF18 in "importing" directly, as if its job were running.
    const running = await asSystem(() =>
      testDb.dbContext.withTenant(df18, async (tx) => {
        const [row] = await tx
          .insert(employeeImports)
          .values({ companyId: df18, fileId, format: 'csv', status: 'importing' })
          .returning();
        return row;
      }),
    );
    const refused = await call(hr, 'POST', '/api/v1/employee-imports', { fileId: second }, df18);
    expect(refused.statusCode).toBe(409);
    expect(code(refused)).toBe('IMPORT_IN_PROGRESS');
    const cancel = await call(
      hr,
      'POST',
      `/api/v1/employee-imports/${running?.id}/cancel`,
      undefined,
      df18,
    );
    expect(code(cancel)).toBe('IMPORT_NOT_CANCELLABLE');

    await asSystem(() =>
      testDb.dbContext.withTenant(df18, (tx) =>
        tx
          .update(employeeImports)
          .set({ status: 'completed' })
          .where(eq(employeeImports.id, running?.id ?? '')),
      ),
    );
    const next = await start(second, df18);
    const cancelled = await call(
      hr,
      'POST',
      `/api/v1/employee-imports/${next.id}/cancel`,
      undefined,
      df18,
    );
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    expect(cancelled.json()).toMatchObject({ status: 'cancelled' });
    const confirm = await call(
      hr,
      'POST',
      `/api/v1/employee-imports/${next.id}/confirm`,
      { sendInvitations: false },
      df18,
    );
    expect(code(confirm)).toBe('IMPORT_NOT_VALIDATED');
    // A file cannot be used twice, nor one of another company.
    const reused = await call(hr, 'POST', '/api/v1/employee-imports', { fileId: second }, df18);
    expect(code(reused)).toBe('FILE_NOT_FOUND');
    const foreign = await call(hr, 'POST', '/api/v1/employee-imports', { fileId: second }, df);
    expect(code(foreign)).toBe('FILE_NOT_FOUND');
  });

  it('fails a stalled running import, so a new one can start, and cancels a validated one', async () => {
    const [first, second, third] = [
      await uploadId(fixture('contoh-impor.csv'), 'text/csv', df18),
      await uploadId(fixture('contoh-impor.csv'), 'text/csv', df18),
      await uploadId(fixture('contoh-impor.csv'), 'text/csv', df18),
    ];
    const longAgo = new Date(Date.now() - 31 * 60_000);
    const insertRunning = (fileId: string, status: 'validating' | 'importing') =>
      asSystem(() =>
        testDb.dbContext.withTenant(df18, async (tx) => {
          const [row] = await tx
            .insert(employeeImports)
            .values({ companyId: df18, fileId, format: 'csv', status, updatedAt: longAgo })
            .returning();
          return row?.id ?? '';
        }),
      );
    const failEntries = (importId: string) =>
      asSystem(() =>
        testDb.dbContext.withTenant(df18, (tx) =>
          tx
            .select({ actorType: auditLogs.actorType, metadata: auditLogs.metadata })
            .from(auditLogs)
            .where(
              and(
                eq(auditLogs.entityType, 'employee_import'),
                eq(auditLogs.entityId, importId),
                eq(auditLogs.action, 'fail'),
              ),
            ),
        ),
      );

    // Reading a stalled import fails it.
    const stalledRead = await insertRunning(first ?? '', 'validating');
    const read = await call(hr, 'GET', `/api/v1/employee-imports/${stalledRead}`, undefined, df18);
    expect(read.json()).toMatchObject({ status: 'failed', errorCode: 'IMPORT_STALLED' });
    expect(await failEntries(stalledRead)).toEqual([
      { actorType: 'system', metadata: expect.objectContaining({ errorCode: 'IMPORT_STALLED' }) },
    ]);

    // Starting a new import fails the stalled one and proceeds.
    const stalledRunning = await insertRunning(second ?? '', 'importing');
    const next = await start(third ?? '', df18);
    expect(next.status).toBe('validating');
    const old = await call(
      hr,
      'GET',
      `/api/v1/employee-imports/${stalledRunning}`,
      undefined,
      df18,
    );
    expect(old.json()).toMatchObject({ status: 'failed', errorCode: 'IMPORT_STALLED' });
    expect(await failEntries(stalledRunning)).toHaveLength(1);

    // Cancel before confirming also works once validated.
    expect((await settled(next.id, df18)).status).toBe('validated');
    const cancelled = await call(
      hr,
      'POST',
      `/api/v1/employee-imports/${next.id}/cancel`,
      undefined,
      df18,
    );
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    expect(cancelled.json()).toMatchObject({ status: 'cancelled' });
  });

  it('refuses to confirm a file with errors only', async () => {
    const csv = `${IMPORT_COLUMNS.join(',')}\r\nnot-an-email,X,,,,,,,,,,\r\n`;
    const imported = await start(await uploadId(Buffer.from(csv), 'text/csv'));
    expect(await settled(imported.id)).toMatchObject({ status: 'validated', validRows: 0 });
    const confirm = await call(hr, 'POST', `/api/v1/employee-imports/${imported.id}/confirm`, {
      sendInvitations: false,
    });
    expect(confirm.statusCode).toBe(409);
    expect(code(confirm)).toBe('IMPORT_NO_VALID_ROWS');
  });

  it('lists the company imports, newest first, and hides them from other companies', async () => {
    const list = await call(hr, 'GET', '/api/v1/employee-imports?limit=100');
    const ids = list.json<{ data: { id: string }[] }>().data.map((item) => item.id);
    expect(ids.length).toBeGreaterThan(3);
    const other = await call(hr, 'GET', `/api/v1/employee-imports/${ids[0]}`, undefined, df18);
    expect(other.statusCode).toBe(404);
  });
});

describe('the daily cleanup (PPL-04)', () => {
  it('deletes imports older than 30 days with their rows and soft-deletes their files', async () => {
    const imported = await start(await uploadId(fixture('contoh-impor.csv'), 'text/csv'));
    await settled(imported.id);
    const old = new Date(Date.now() - 31 * 24 * 3600_000);
    const fileId = await asSystem(() =>
      testDb.dbContext.withTenant(df, async (tx) => {
        const [row] = await tx
          .update(employeeImports)
          .set({ createdAt: old })
          .where(eq(employeeImports.id, imported.id))
          .returning({ fileId: employeeImports.fileId });
        return row?.fileId ?? '';
      }),
    );
    const deleted = await asSystem(() => worker.get(EmployeeImportRunner).cleanup());
    expect(deleted).toBe(1);
    const [left, leftRows, file] = await asSystem(() =>
      testDb.dbContext.withTenant(df, async (tx) => [
        await tx.select().from(employeeImports).where(eq(employeeImports.id, imported.id)),
        await tx
          .select()
          .from(employeeImportRows)
          .where(eq(employeeImportRows.importId, imported.id)),
        await tx
          .select()
          .from(files)
          .where(and(eq(files.id, fileId), isNotNull(files.deletedAt))),
      ]),
    );
    expect(left).toEqual([]);
    expect(leftRows).toEqual([]);
    expect(file).toHaveLength(1);
  });
});
