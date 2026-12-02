import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import { auditLogs, users } from '../../../src/db/schema';
import { AuditLogService } from '../../../src/platform/audit/audit-log.service';
import {
  asSession,
  createApiTestApp,
  type InjectResponse,
  insertUserWithPassword,
  signIn,
} from '../../support/api';
import {
  asSystem,
  createTestDb,
  grantCompanyRole,
  grantGroupRole,
  insertCompany,
  type TestDb,
} from '../../support/db';
import { createIsolatedDatabase, type IsolatedDatabase } from '../../support/isolated-database';
import { withClient } from '../../support/pg';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

let database: IsolatedDatabase;
let app: NestFastifyApplication;
let testDb: TestDb;
let companyA: string;
let companyB: string;
let superAdmin: { id: string; token: string };
let adminA: { id: string; token: string };
let hrA: { id: string; token: string };
const entry = { e1: '', e2: '', e3: '', b1: '', g1: '' };

async function insertEntry(values: {
  companyId: string | null;
  occurredAt: Date;
  entityType: string;
  action: string;
  actorUserId?: string;
}): Promise<string> {
  return asSystem(async () => {
    const write = async (tx: Parameters<Parameters<TestDb['dbContext']['transaction']>[0]>[0]) => {
      const id = crypto.randomUUID();
      await tx.insert(auditLogs).values({
        id,
        actorType: values.actorUserId ? 'user' : 'system',
        actorUserId: values.actorUserId ?? null,
        companyId: values.companyId,
        entityType: values.entityType,
        entityId: 'e-1',
        action: values.action,
        occurredAt: values.occurredAt,
        changes: { displayName: { from: 'Old', to: 'New' } },
        requestId: 'req-viewer',
        ip: '203.0.113.9',
        userAgent: 'vitest',
      });
      return id;
    };
    return values.companyId === null
      ? testDb.dbContext.transaction(write)
      : testDb.dbContext.withTenant(values.companyId, write);
  });
}

beforeAll(async () => {
  // Own database: the group viewer and the EXPLAIN test see every entry.
  database = await createIsolatedDatabase();
  app = await createApiTestApp({ databaseUrl: database.appUrl });
  testDb = createTestDb(database.appUrl);
  companyA = (await insertCompany(testDb.db, { code: 'AUDA' })).id;
  companyB = (await insertCompany(testDb.db, { code: 'AUDB' })).id;

  const make = async (name: string) => {
    const user = await insertUserWithPassword(testDb.db, { fullName: name });
    return { id: user.id, email: user.email, token: '' };
  };
  const sa = await make('Super Admin');
  await grantGroupRole(testDb.db, sa.id);
  const ca = await make('Admin Auda');
  await grantCompanyRole(testDb, companyA, ca.id, 'company_admin');
  const hr = await make('Hr Auda');
  await grantCompanyRole(testDb, companyA, hr.id, 'hr_admin');
  superAdmin = { id: sa.id, token: await signIn(app, sa.email) };
  adminA = { id: ca.id, token: await signIn(app, ca.email) };
  hrA = { id: hr.id, token: await signIn(app, hr.email) };

  const now = Date.now();
  entry.e1 = await insertEntry({
    companyId: companyA,
    occurredAt: new Date(now - DAY),
    entityType: 'viewer_probe',
    action: 'update',
    actorUserId: adminA.id,
  });
  entry.b1 = await insertEntry({
    companyId: companyB,
    occurredAt: new Date(now - DAY - HOUR),
    entityType: 'viewer_probe',
    action: 'update',
  });
  entry.g1 = await insertEntry({
    companyId: null,
    occurredAt: new Date(now - DAY - 2 * HOUR),
    entityType: 'viewer_probe',
    action: 'update',
  });
  entry.e2 = await insertEntry({
    companyId: companyA,
    occurredAt: new Date(now - 2 * DAY),
    entityType: 'viewer_probe',
    action: 'create',
    actorUserId: superAdmin.id,
  });
  entry.e3 = await insertEntry({
    companyId: companyA,
    occurredAt: new Date(now - 40 * DAY),
    entityType: 'viewer_probe',
    action: 'archive',
  });
});

afterAll(async () => {
  await app.close();
  await testDb.close();
  await database.drop();
});

const ids = (response: InjectResponse) =>
  response.json<{ data: { id: string }[] }>().data.map((row) => row.id);
const codeOf = (response: InjectResponse) => problemSchema.parse(response.json()).code;

function tenantGet(token: string, url: string, companyId = companyA) {
  return asSession(app, token, { method: 'GET', url, headers: { 'x-company-id': companyId } });
}

describe('permissions', () => {
  it('lets Company Admins and super admins read the company log, not HR Admins', async () => {
    expect((await tenantGet(adminA.token, '/api/v1/audit-logs')).statusCode).toBe(200);
    expect((await tenantGet(superAdmin.token, '/api/v1/audit-logs')).statusCode).toBe(200);
    const hr = await tenantGet(hrA.token, '/api/v1/audit-logs');
    expect(hr.statusCode).toBe(403);
    expect(codeOf(hr)).toBe('FORBIDDEN');
    expect((await tenantGet(hrA.token, `/api/v1/audit-logs/${entry.e1}`)).statusCode).toBe(403);
  });

  it('lets only group roles read the group log', async () => {
    expect(
      (await asSession(app, superAdmin.token, { method: 'GET', url: '/api/v1/group/audit-logs' }))
        .statusCode,
    ).toBe(200);
    for (const token of [adminA.token, hrA.token]) {
      const response = await asSession(app, token, {
        method: 'GET',
        url: '/api/v1/group/audit-logs',
      });
      expect(response.statusCode).toBe(403);
      const detail = await asSession(app, token, {
        method: 'GET',
        url: `/api/v1/group/audit-logs/${entry.g1}`,
      });
      expect(detail.statusCode).toBe(403);
    }
  });

  it('requires a tenant for the company log', async () => {
    const response = await asSession(app, adminA.token, {
      method: 'GET',
      url: '/api/v1/audit-logs',
    });
    expect(codeOf(response)).toBe('TENANT_REQUIRED');
  });
});

describe('GET /api/v1/audit-logs (company)', () => {
  it("shows only the company's entries, newest first, within the last 30 days by default", async () => {
    const response = await tenantGet(adminA.token, '/api/v1/audit-logs?entityType=viewer_probe');
    expect(ids(response)).toEqual([entry.e1, entry.e2]);
    const first = response.json<{ data: unknown[] }>().data[0];
    expect(first).toMatchObject({
      actorType: 'user',
      actor: { id: adminA.id, fullName: 'Admin Auda' },
      company: { id: companyA, code: 'AUDA' },
      entityType: 'viewer_probe',
      entityId: 'e-1',
      action: 'update',
      changes: { displayName: { from: 'Old', to: 'New' } },
      requestId: 'req-viewer',
      ip: '203.0.113.9',
      userAgent: 'vitest',
    });
  });

  it('filters by date range, actor, entity type and action', async () => {
    const from = new Date(Date.now() - 60 * DAY).toISOString();
    expect(
      ids(await tenantGet(adminA.token, `/api/v1/audit-logs?entityType=viewer_probe&from=${from}`)),
    ).toEqual([entry.e1, entry.e2, entry.e3]);
    expect(
      ids(
        await tenantGet(
          adminA.token,
          `/api/v1/audit-logs?actorUserId=${adminA.id}&entityType=viewer_probe`,
        ),
      ),
    ).toEqual([entry.e1]);
    expect(
      ids(await tenantGet(adminA.token, `/api/v1/audit-logs?action=archive&from=${from}`)),
    ).toEqual([entry.e3]);
    const to = new Date(Date.now() - 36 * HOUR).toISOString();
    expect(
      ids(await tenantGet(adminA.token, `/api/v1/audit-logs?entityType=viewer_probe&to=${to}`)),
    ).toEqual([entry.e2]);
  });

  it('opens one entry of the company and hides other companies and group entries', async () => {
    expect((await tenantGet(adminA.token, `/api/v1/audit-logs/${entry.e1}`)).statusCode).toBe(200);
    for (const other of [entry.b1, entry.g1]) {
      expect((await tenantGet(adminA.token, `/api/v1/audit-logs/${other}`)).statusCode).toBe(404);
    }
  });

  it('shows the current name of a renamed actor', async () => {
    await testDb.db.update(users).set({ fullName: 'Admin Renamed' }).where(eq(users.id, adminA.id));
    const response = await tenantGet(adminA.token, `/api/v1/audit-logs/${entry.e1}`);
    expect(response.json()).toMatchObject({ actor: { id: adminA.id, fullName: 'Admin Renamed' } });
    await testDb.db.update(users).set({ fullName: 'Admin Auda' }).where(eq(users.id, adminA.id));
  });
});

describe('GET /api/v1/group/audit-logs', () => {
  const groupGet = (url: string) => asSession(app, superAdmin.token, { method: 'GET', url });

  it('shows every company and the group-level entries, with a company filter', async () => {
    expect(ids(await groupGet('/api/v1/group/audit-logs?entityType=viewer_probe'))).toEqual([
      entry.e1,
      entry.b1,
      entry.g1,
      entry.e2,
    ]);
    expect(
      ids(await groupGet(`/api/v1/group/audit-logs?entityType=viewer_probe&companyId=${companyB}`)),
    ).toEqual([entry.b1]);
    expect(
      ids(await groupGet('/api/v1/group/audit-logs?entityType=viewer_probe&companyId=none')),
    ).toEqual([entry.g1]);
  });

  it('opens any entry', async () => {
    for (const id of [entry.e1, entry.b1, entry.g1]) {
      expect((await groupGet(`/api/v1/group/audit-logs/${id}`)).statusCode).toBe(200);
    }
    expect((await groupGet(`/api/v1/group/audit-logs/${crypto.randomUUID()}`)).statusCode).toBe(
      404,
    );
  });

  it.each([
    [`from=${new Date(Date.now() + DAY).toISOString()}`, 'AUDIT_RANGE_INVALID'],
    [`from=${new Date(Date.now() - 400 * DAY).toISOString()}`, 'AUDIT_RANGE_TOO_LONG'],
    ['from=yesterday', 'VALIDATION_FAILED'],
    ['companyId=abc', 'VALIDATION_FAILED'],
    ['entityType=Company', 'VALIDATION_FAILED'],
  ])('refuses %s with 422', async (query, code) => {
    const response = await groupGet(`/api/v1/group/audit-logs?${query}`);
    expect(response.statusCode).toBe(422);
    expect(codeOf(response)).toBe(code);
  });

  it('keeps cursor pages stable while new entries arrive', async () => {
    const now = Date.now();
    const original: string[] = [];
    for (let minute = 6; minute <= 10; minute++) {
      original.unshift(
        await insertEntry({
          companyId: null,
          occurredAt: new Date(now - minute * 60_000),
          entityType: 'page_probe',
          action: 'create',
        }),
      );
    }
    original.reverse();
    const url = '/api/v1/group/audit-logs?entityType=page_probe&limit=2';
    const page1 = (await groupGet(url)).json<{ data: { id: string }[]; nextCursor: string }>();
    for (let index = 0; index < 3; index++) {
      await insertEntry({
        companyId: null,
        occurredAt: new Date(),
        entityType: 'page_probe',
        action: 'create',
      });
    }
    const page2 = (await groupGet(`${url}&cursor=${page1.nextCursor}`)).json<{
      data: { id: string }[];
      nextCursor: string;
    }>();
    const page3 = (await groupGet(`${url}&cursor=${page2.nextCursor}`)).json<{
      data: { id: string }[];
      nextCursor: string | null;
    }>();
    const seen = [...page1.data, ...page2.data, ...page3.data].map((row) => row.id);
    expect(seen).toEqual(original);
    expect(page3.nextCursor).toBeNull();
  });
});

describe('index use (EXPLAIN on a seeded table)', () => {
  interface PlanNode {
    'Node Type': string;
    'Relation Name'?: string;
    'Index Name'?: string;
    Plans?: PlanNode[];
  }
  const nodes = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodes)];

  beforeAll(async () => {
    await withClient(database.superuserUrl, async (client) => {
      await client.query(
        `insert into audit_logs (occurred_at, actor_type, actor_user_id, company_id, entity_type, entity_id, action)
         select now() - (g * interval '6 hours'), 'user', $1,
                (array[$2::uuid, $3::uuid, null])[1 + g % 3],
                (array['company', 'user', 'role_assignment', 'tenant'])[1 + g % 4],
                g::text,
                (array['create', 'update', 'delete'])[1 + g % 3]
         from generate_series(1, 4000) g`,
        [hrA.id, companyA, companyB],
      );
      await client.query('analyze audit_logs');
    });
  });

  async function plan(
    scope: Parameters<AuditLogService['listQuery']>[1],
    filters: Record<string, string>,
  ) {
    const query = new AuditLogService(testDb.dbContext)
      .listQuery(testDb.db, scope, { limit: 20, ...filters })
      .toSQL();
    return withClient(database.superuserUrl, async (client) => {
      const result = await client.query<{ 'QUERY PLAN': [{ Plan: PlanNode }] }>(
        `explain (format json) ${query.sql}`,
        query.params as unknown[],
      );
      return nodes(result.rows[0]?.['QUERY PLAN'][0].Plan ?? { 'Node Type': 'none' });
    });
  }

  it.each([
    ['company viewer', { kind: 'company', companyId: 'A' }, {}],
    ['group viewer', { kind: 'group' }, {}],
    ['group viewer for one company', { kind: 'group', companyId: 'A' }, {}],
    ['group viewer for group-level entries', { kind: 'group', companyId: 'none' }, {}],
    ['group viewer by actor', { kind: 'group' }, { actorUserId: 'HR' }],
    [
      'group viewer by entity type and action',
      { kind: 'group' },
      { entityType: 'tenant', action: 'update' },
    ],
  ] as const)(
    'the %s uses an audit_logs index, never a sequential scan',
    async (_label, template, filters) => {
      // Placeholders are resolved here, because the IDs exist only after beforeAll.
      const scope: Parameters<AuditLogService['listQuery']>[1] =
        template.kind === 'company'
          ? { kind: 'company', companyId: companyA }
          : {
              kind: 'group',
              companyId:
                'companyId' in template
                  ? template.companyId === 'A'
                    ? companyA
                    : 'none'
                  : undefined,
            };
      const resolved: Record<string, string> =
        'actorUserId' in filters ? { actorUserId: hrA.id } : { ...filters };
      const used = await plan(scope, resolved);
      // Bitmap heap scans carry no index name: their bitmap index scan child does.
      const seqScans = used.filter(
        (node) => node['Node Type'] === 'Seq Scan' && node['Relation Name'] === 'audit_logs',
      );
      expect(seqScans).toEqual([]);
      expect(used.some((node) => node['Index Name']?.startsWith('audit_logs_'))).toBe(true);
    },
  );
});
