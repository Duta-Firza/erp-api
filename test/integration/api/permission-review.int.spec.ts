import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import {
  isPermissionCode,
  PERMISSIONS,
  rolePermissions,
} from '../../../src/iam/access/permission-catalog';
import { collectRouteAccess } from '../../../src/openapi/permission-matrix';
import { APP_ORIGIN, createApiTestApp } from '../../support/api';
import { type CompanyFixture, setUpCompany } from '../../support/company-fixture';
import { createTestDb, type TestDb } from '../../support/db';
import { type Hired, hireEmployee } from '../../support/people';

const ZERO = '0190a6f0-0000-7000-8000-000000000000';

let app: NestFastifyApplication;
let testDb: TestDb;
let company: CompanyFixture;
let employee: Hired;

beforeAll(async () => {
  app = await createApiTestApp();
  testDb = createTestDb(inject('databaseUrl'));
  company = await setUpCompany(app, testDb);
  employee = await hireEmployee(app, testDb, company);
});

afterAll(async () => {
  await app.close();
  await testDb.close();
});

/**
 * The permission review (OPS-05), check-first item 5: the admin areas are shown for
 * `company_admin`, `hr_admin` and group roles, and hiding them is cosmetic, so every route that
 * needs a permission the implicit `employee` role lacks must refuse an employee-only user, in their
 * own company.
 */
describe('the permission review (OPS-05)', () => {
  it('refuses an employee-only user on every route that needs a permission employees lack', async () => {
    const employeeHolds = new Set<string>(rolePermissions('employee'));
    const access = collectRouteAccess(app);
    const document = (await app.inject({ method: 'GET', url: '/api/docs/openapi.json' })).json<{
      paths: Record<string, Record<string, { operationId: string }>>;
    }>();
    const checked: string[] = [];
    for (const [path, item] of Object.entries(document.paths)) {
      for (const [method, operation] of Object.entries(item)) {
        const permission = access.get(operation.operationId)?.permission;
        if (permission === undefined || employeeHolds.has(permission)) {
          continue;
        }
        const response = await app.inject({
          method: method.toUpperCase() as 'GET',
          url: path.replaceAll(/\{[^}]+\}/g, ZERO),
          cookies: { erp_session: employee.token },
          headers: { origin: APP_ORIGIN, 'x-company-id': company.companyId },
          ...(method === 'get' || method === 'delete' ? {} : { payload: {} }),
        });
        expect(response.statusCode, `${method} ${path} (${permission})`).toBe(403);
        expect(problemSchema.parse(response.json()).code, `${method} ${path}`).toBe('FORBIDDEN');
        checked.push(operation.operationId);
      }
    }
    expect(checked.length).toBeGreaterThan(100);
  });

  it('keeps the Phase 4 permissions group-only (check-first item 6)', () => {
    const phase4 = [
      'iam.user_mfa.reset',
      'platform.system_status.read',
      'platform.feedback.read',
      'platform.feedback.manage',
    ];
    for (const code of phase4.filter(isPermissionCode)) {
      expect(PERMISSIONS[code].scope, code).toBe('group');
      expect(rolePermissions('company_admin'), code).not.toContain(code);
      expect(rolePermissions('hr_admin'), code).not.toContain(code);
    }
    expect(isPermissionCode('iam.user_mfa.reset')).toBe(true);
  });
});
