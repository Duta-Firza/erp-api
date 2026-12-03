import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { eq } from 'drizzle-orm';
import { expect } from 'vitest';
import { users } from '../../src/db/schema';
import { PasswordHasher } from '../../src/iam/passwords/password-hasher';
import { signIn, TEST_PASSWORD } from './api';
import type { CompanyFixture } from './company-fixture';
import { type TestDb, uniqueEmail, uniqueSuffix } from './db';

/** An employee hired through the API, signed in with {@link TEST_PASSWORD}. */
export interface Hired {
  readonly employeeId: string;
  readonly userId: string;
  readonly email: string;
  readonly token: string;
}

const hasher = new PasswordHasher();

/**
 * Hires a new person through `POST /api/v1/employees` as the company's HR Admin (an active
 * employment, so the implicit `employee` role), gives the account a password and signs in.
 */
export async function hireEmployee(
  app: NestFastifyApplication,
  testDb: TestDb,
  fixture: CompanyFixture,
  payload: Record<string, unknown> = {},
): Promise<Hired> {
  const email = uniqueEmail('hired');
  const response = await fixture.call(fixture.hr, 'POST', '/api/v1/employees', {
    email,
    fullName: 'Hired Person',
    employeeNo: `E-${uniqueSuffix(6)}`,
    employmentType: 'permanent',
    workArrangement: 'office',
    joinDate: '2025-01-06',
    ...payload,
  });
  expect(response.statusCode, response.body).toBe(201);
  const body = response.json<{ id: string; person: { id: string } }>();
  await testDb.db
    .update(users)
    .set({ passwordHash: await hasher.hash(TEST_PASSWORD) })
    .where(eq(users.id, body.person.id));
  return { employeeId: body.id, userId: body.person.id, email, token: await signIn(app, email) };
}
