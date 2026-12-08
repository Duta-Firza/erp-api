import { randomUUID } from 'node:crypto';
import type { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, asc, eq, isNotNull } from 'drizzle-orm';
import readXlsxFile from 'read-excel-file/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CliModule } from '../../../src/cli/cli.module';
import { runSeed, SEED_PASSWORD } from '../../../src/cli/commands/seed.command';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import type { Transaction } from '../../../src/db/db-context';
import {
  auditLogs,
  BALANCE_IMPORT_COLUMNS,
  employees,
  leaveBalanceImports,
  leaveLedger,
  leaveSettings,
  leaveTypes,
} from '../../../src/db/schema';
import { LeaveBalanceImportRunner } from '../../../src/leave/imports/leave-balance-import-runner';
import { asSession, createApiTestApp, type InjectResponse, signIn } from '../../support/api';
import { createTestDb, asSystem as runAsSystem, type TestDb } from '../../support/db';
import { type Garage, startGarage } from '../../support/garage';
import { createIsolatedDatabase, type IsolatedDatabase } from '../../support/isolated-database';
import { signInWithMfa } from '../../support/mfa';
import { TEST_ENV } from '../../support/test-env';
import { redisUrlWithDb, startTestWorker } from '../../support/worker';

const REDIS_DB = 2;
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

let database: IsolatedDatabase;
let garage: Garage;
let app: NestFastifyApplication;
let worker: INestApplicationContext;
let testDb: TestDb;
/** `df18.admin@example.test`: Company Admin of DF18 (leave.balance.adjust). */
let hr: { token: string; id: string };
/** A plain employee of DF18. */
let employee: { token: string };
let df18: string;
let startDate: string;

const code = (response: InjectResponse) => problemSchema.parse(response.json()).code;

function call(who: { token: string }, method: 'GET' | 'POST', url: string, payload?: unknown) {
  return asSession(app, who.token, {
    method,
    url,
    headers: { 'x-company-id': df18 },
    ...(payload === undefined ? {} : { payload }),
  });
}

const tenant = <T>(fn: (tx: Transaction) => Promise<T>) =>
  runAsSystem(() => testDb.dbContext.withTenant(df18, fn));

/** Uploads a file with the `import` purpose like a browser and returns its ID. */
async function upload(body: Buffer, mimeType: string): Promise<string> {
  const started = await asSession(app, hr.token, {
    method: 'POST',
    url: '/api/v1/files/uploads',
    payload: {
      purpose: 'import',
      fileName: 'saldo',
      mimeType,
      sizeBytes: body.length,
      companyId: df18,
    },
  });
  expect(started.statusCode, started.body).toBe(201);
  const intent = started.json<{ uploadId: string; url: string; headers: Record<string, string> }>();
  expect((await fetch(intent.url, { method: 'PUT', headers: intent.headers, body })).status).toBe(
    200,
  );
  const done = await asSession(app, hr.token, {
    method: 'POST',
    url: `/api/v1/files/uploads/${intent.uploadId}/complete`,
  });
  expect(done.statusCode, done.body).toBe(201);
  return done.json<{ id: string }>().id;
}

interface Import {
  id: string;
  status: string;
  totalRows: number;
  validRows: number;
  invalidRows: number;
  importedRows: number;
  skippedRows: number;
  errorCode: string | null;
}

async function settled(id: string): Promise<Import> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const body = (await call(hr, 'GET', `/api/v1/leave-balance-imports/${id}`)).json<Import>();
    if (body.status !== 'validating' && body.status !== 'importing') {
      return body;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`import ${id} did not settle`);
}

async function employeeId(employeeNo: string): Promise<string> {
  const [row] = await tenant((tx) =>
    tx
      .select({ id: employees.id })
      .from(employees)
      .where(and(eq(employees.companyId, df18), eq(employees.employeeNo, employeeNo))),
  );
  return row?.id ?? '';
}

const csv = (lines: string[]) => Buffer.from(`﻿${lines.join('\r\n')}\r\n`, 'utf8');

beforeAll(async () => {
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
  const body = me.json<{ user: { id: string }; companies: { id: string; code: string }[] }>();
  df18 = body.companies.find((company) => company.code === 'DF18')?.id ?? '';
  hr = { token, id: body.user.id };
  employee = { token: await signIn(app, 'maya.sari@example.test', SEED_PASSWORD) };
  const [settings] = await tenant((tx) =>
    tx.select().from(leaveSettings).where(eq(leaveSettings.companyId, df18)),
  );
  startDate = settings?.leaveStartDate ?? '';
}, 180_000);

afterAll(async () => {
  await worker?.close();
  await app?.close();
  await testDb?.close();
  await garage?.stop();
  await database?.drop();
});

describe('the opening-balance template (LEV-08)', () => {
  it('downloads XLSX with the Petunjuk sheet and CSV', async () => {
    const xlsx = await call(hr, 'GET', '/api/v1/leave-balance-imports/template?format=xlsx');
    expect(xlsx.statusCode).toBe(200);
    expect(xlsx.headers['content-type']).toBe(XLSX);
    expect(xlsx.headers['content-disposition']).toContain('templat-impor-saldo-cuti.xlsx');
    const sheets = await readXlsxFile(xlsx.rawPayload);
    expect(sheets.map((sheet) => sheet.sheet)).toEqual(['Saldo', 'Petunjuk']);
    expect(sheets[0]?.data[0]).toEqual([...BALANCE_IMPORT_COLUMNS]);
    const help = JSON.stringify(sheets[1]?.data);
    expect(help).toContain('ANNUAL');
    expect(help).toContain(startDate);
    const text = await call(hr, 'GET', '/api/v1/leave-balance-imports/template?format=csv');
    expect(text.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(text.body.startsWith(`﻿${BALANCE_IMPORT_COLUMNS.join(',')}\r\n`)).toBe(true);
    expect((await call(employee, 'GET', '/api/v1/leave-balance-imports/template')).statusCode).toBe(
      403,
    );
  });
});

describe('importing opening balances (LEV-08)', () => {
  it('validates, commits and reports the bad rows', async () => {
    // DF18-004 already has an opening balance, entered by hand.
    const rina = await employeeId('DF18-004');
    const [annual] = await tenant((tx) =>
      tx
        .select({ id: leaveTypes.id })
        .from(leaveTypes)
        .where(and(eq(leaveTypes.companyId, df18), eq(leaveTypes.code, 'ANNUAL'))),
    );
    const manual = await asSession(app, hr.token, {
      method: 'POST',
      url: `/api/v1/leave/employees/${rina}/adjustments`,
      headers: { 'x-company-id': df18, 'idempotency-key': randomUUID() },
      payload: {
        leaveTypeId: annual?.id,
        periodStart: startDate,
        days: 3,
        reasonCode: 'opening_balance',
        note: 'Saldo awal manual',
      },
    });
    expect(manual.statusCode, manual.body).toBe(201);

    const expires = `${Number(startDate.slice(0, 4)) + 1}-03-31`;
    const fileId = await upload(
      csv([
        'nomor_pegawai;kode_cuti;saldo;saldo_terbawa;terbawa_berlaku_sampai;catatan',
        `DF18-001;ANNUAL;8;2;${expires};Sisa dari sistem lama`,
        'DF18-002;annual;2,5;;;',
        'DF18-003;SICK;1;;;',
        'DF18-004;ANNUAL;5;;;',
        'DF18-999;ANNUAL;3;;;',
        '=cmd;ANNUAL;abc;;;',
      ]),
      'text/csv',
    );
    const started = await call(hr, 'POST', '/api/v1/leave-balance-imports', { fileId });
    expect(started.statusCode, started.body).toBe(201);
    const id = started.json<Import>().id;
    expect(await settled(id)).toMatchObject({
      status: 'validated',
      totalRows: 6,
      validRows: 2,
      invalidRows: 4,
    });
    const listed = await call(hr, 'GET', `/api/v1/leave-balance-imports/${id}/rows?limit=10`);
    expect(
      listed
        .json<{ data: { rowNo: number; status: string; errors: { code: string }[] }[] }>()
        .data.map((row) => [row.rowNo, row.status, row.errors.map((error) => error.code)]),
    ).toEqual([
      [2, 'valid', []],
      [3, 'valid', []],
      [4, 'invalid', ['leave_type_not_tracked']],
      [5, 'invalid', ['opening_balance_exists']],
      [6, 'invalid', ['employee_not_found']],
      [7, 'invalid', ['invalid_number', 'employee_not_found']],
    ]);
    const valid = await call(hr, 'GET', `/api/v1/leave-balance-imports/${id}/rows?status=valid`);
    expect(valid.json()).toMatchObject({
      data: [
        { values: { saldo: '8', saldo_terbawa: '2', terbawa_berlaku_sampai: expires } },
        {
          values: { kode_cuti: 'ANNUAL', saldo: '2.5' },
        },
      ],
    });

    const confirmed = await call(hr, 'POST', `/api/v1/leave-balance-imports/${id}/confirm`);
    expect(confirmed.statusCode, confirmed.body).toBe(200);
    expect(await settled(id)).toMatchObject({
      status: 'completed',
      importedRows: 2,
      skippedRows: 0,
    });

    const written = await tenant((tx) =>
      tx
        .select()
        .from(leaveLedger)
        .where(and(eq(leaveLedger.companyId, df18), eq(leaveLedger.balanceImportId, id)))
        .orderBy(asc(leaveLedger.idempotencyKey)),
    );
    expect(
      written.map((row) => [
        row.idempotencyKey,
        row.entryType,
        row.days,
        row.reasonCode,
        row.expiresOn,
        row.createdBy,
      ]),
    ).toEqual([
      [`import:${id}:2`, 'adjustment', 6, 'opening_balance', null, hr.id],
      [`import:${id}:2:carry`, 'carry_over', 2, null, expires, hr.id],
      [`import:${id}:3`, 'adjustment', 2.5, 'opening_balance', null, hr.id],
    ]);
    const balances = await call(
      hr,
      'GET',
      `/api/v1/leave/employees/${await employeeId('DF18-001')}/balances?periodStart=${startDate}`,
    );
    expect(balances.json<unknown[]>()[0]).toMatchObject({
      leaveType: { code: 'ANNUAL' },
      carriedIn: 2,
      carriedExpiresOn: expires,
      adjusted: 6,
    });

    const report = await call(hr, 'GET', `/api/v1/leave-balance-imports/${id}/error-report`);
    expect(report.statusCode).toBe(200);
    expect(report.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(report.headers['content-disposition']).toContain('kesalahan-impor-saldo-');
    const lines = report.body.replace('﻿', '').trimEnd().split('\r\n');
    expect(lines[0]).toBe(
      'nomor_pegawai,kode_cuti,saldo,saldo_terbawa,terbawa_berlaku_sampai,catatan,kesalahan',
    );
    expect(lines).toHaveLength(5);
    expect(lines[2]).toContain('Saldo awal pegawai ini untuk jenis cuti ini sudah tercatat.');
    expect(lines[4]?.startsWith("'=cmd,ANNUAL,abc")).toBe(true);

    const audited = await tenant((tx) =>
      tx
        .select({ action: auditLogs.action })
        .from(auditLogs)
        .where(and(eq(auditLogs.entityType, 'leave_balance_import'), eq(auditLogs.entityId, id)))
        .orderBy(asc(auditLogs.occurredAt)),
    );
    expect(audited.map((row) => row.action)).toEqual(['create', 'validate', 'confirm', 'complete']);

    // A second import of the same people is refused row by row.
    const again = await upload(
      csv(['nomor_pegawai,kode_cuti,saldo', 'DF18-001,ANNUAL,8']),
      'text/csv',
    );
    const second = (
      await call(hr, 'POST', '/api/v1/leave-balance-imports', { fileId: again })
    ).json<Import>();
    expect(await settled(second.id)).toMatchObject({ status: 'validated', validRows: 0 });
    expect(code(await call(hr, 'POST', `/api/v1/leave-balance-imports/${second.id}/confirm`))).toBe(
      'IMPORT_NO_VALID_ROWS',
    );
    const cancelled = await call(hr, 'POST', `/api/v1/leave-balance-imports/${second.id}/cancel`);
    expect(cancelled.json()).toMatchObject({ status: 'cancelled' });

    // The cleanup removes old imports; the ledger rows stay.
    await runAsSystem(() =>
      worker.get(LeaveBalanceImportRunner).cleanup(new Date(Date.now() + 31 * 24 * 3600_000)),
    );
    expect((await call(hr, 'GET', `/api/v1/leave-balance-imports/${id}`)).statusCode).toBe(404);
    const kept = await tenant((tx) =>
      tx
        .select({ id: leaveLedger.id })
        .from(leaveLedger)
        .where(and(eq(leaveLedger.companyId, df18), isNotNull(leaveLedger.balanceImportId))),
    );
    expect(kept).toHaveLength(3);
  });

  it('runs one import at a time and fails a file without the required columns', async () => {
    const fileId = await upload(csv(['nomor_pegawai,kode_cuti,saldo']), 'text/csv');
    const [running] = await tenant((tx) =>
      tx
        .insert(leaveBalanceImports)
        .values({ companyId: df18, fileId, format: 'csv', status: 'validating' })
        .returning({ id: leaveBalanceImports.id }),
    );
    const blocked = await upload(
      csv(['nomor_pegawai,kode_cuti,saldo', 'DF18-002,ANNUAL,1']),
      'text/csv',
    );
    const refused = await call(hr, 'POST', '/api/v1/leave-balance-imports', { fileId: blocked });
    expect(refused.statusCode).toBe(409);
    expect(code(refused)).toBe('IMPORT_IN_PROGRESS');
    await tenant((tx) =>
      tx
        .update(leaveBalanceImports)
        .set({ status: 'failed', errorCode: 'IMPORT_FAILED' })
        .where(eq(leaveBalanceImports.id, running?.id ?? '')),
    );

    const missing = await upload(csv(['nomor_pegawai,saldo', 'DF18-002,1']), 'text/csv');
    const started = (
      await call(hr, 'POST', '/api/v1/leave-balance-imports', { fileId: missing })
    ).json<Import>();
    expect(await settled(started.id)).toMatchObject({
      status: 'failed',
      errorCode: 'IMPORT_MISSING_COLUMNS',
    });
    expect((await call(employee, 'GET', '/api/v1/leave-balance-imports')).statusCode).toBe(403);
  });
});
