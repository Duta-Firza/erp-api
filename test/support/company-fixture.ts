import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { companies } from '../../src/db/schema';
import { asSession, type InjectResponse, insertUserWithPassword, signIn } from './api';
import { grantCompanyRole, insertCompany, type TestDb } from './db';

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
  const companyId = company.id;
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
