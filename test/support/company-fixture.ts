import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { companies } from '../../src/db/schema';
import { asSession, type InjectResponse, insertUserWithPassword, signIn } from './api';
import { grantCompanyRole, insertCompany, type TestDb, uniqueCompanyCode } from './db';

/** A signed-in user of a test company. */
export interface Member {
  readonly id: string;
  readonly email: string;
  readonly token: string;
}

export interface CompanyFixture {
  readonly companyId: string;
  /** Company Admin. */
  readonly admin: Member;
  /** HR Admin. */
  readonly hr: Member;
  /** Signed in, but no role or employment in the company. */
  readonly outsider: Member;
  /** Sends a request as `who` with the company's `X-Company-Id` (and any extra headers). */
  readonly call: (
    who: Member | { token: string },
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    url: string,
    payload?: unknown,
    headers?: Record<string, string>,
  ) => Promise<InjectResponse>;
}

/** Signs a new user in, optionally with a company role. */
export async function newMember(
  app: NestFastifyApplication,
  testDb: TestDb,
  companyId: string,
  role: 'company_admin' | 'hr_admin' | null,
  fullName = 'Test Member',
): Promise<Member> {
  const user = await insertUserWithPassword(testDb.db, { fullName });
  if (role !== null) {
    await grantCompanyRole(testDb, companyId, user.id, role);
  }
  return { id: user.id, email: user.email, token: await signIn(app, user.email) };
}

/** A fresh company with a Company Admin, an HR Admin and an outsider, all signed in. */
export async function setUpCompany(
  app: NestFastifyApplication,
  testDb: TestDb,
  values: Partial<typeof companies.$inferInsert> = {},
): Promise<CompanyFixture> {
  const company = await insertCompany(testDb.db, values);
  return fixtureFor(app, testDb, company.id);
}

/**
 * Like {@link setUpCompany}, but the company is created through `POST /api/v1/group/companies` by a
 * Group Super Admin, so it gets everything a real company starts with (its settings row, and the
 * default schedule of ATT-02).
 */
export async function setUpCompanyViaApi(
  app: NestFastifyApplication,
  testDb: TestDb,
  superAdminToken: string,
  values: { defaultTimezone?: 'Asia/Jakarta' | 'Asia/Makassar' | 'Asia/Jayapura' } = {},
): Promise<CompanyFixture> {
  const code = uniqueCompanyCode();
  const created = await asSession(app, superAdminToken, {
    method: 'POST',
    url: '/api/v1/group/companies',
    payload: { code, legalName: `PT ${code}`, displayName: code, ...values },
  });
  if (created.statusCode !== 201) {
    throw new Error(`company creation failed with ${created.statusCode}: ${created.body}`);
  }
  return fixtureFor(app, testDb, created.json<{ id: string }>().id);
}

async function fixtureFor(
  app: NestFastifyApplication,
  testDb: TestDb,
  companyId: string,
): Promise<CompanyFixture> {
  return {
    companyId,
    admin: await newMember(app, testDb, companyId, 'company_admin', 'Company Admin'),
    hr: await newMember(app, testDb, companyId, 'hr_admin', 'Hr Admin'),
    outsider: await newMember(app, testDb, companyId, null, 'Outsider'),
    call: (who, method, url, payload, headers = {}) =>
      asSession(app, who.token, {
        method,
        url,
        headers: { ...headers, 'x-company-id': companyId },
        ...(payload === undefined ? {} : { payload }),
      }),
  };
}
