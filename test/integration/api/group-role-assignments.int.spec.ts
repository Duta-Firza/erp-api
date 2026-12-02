import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import { auditLogs, groupRoleAssignments } from '../../../src/db/schema';
import { PERMISSION_CODES } from '../../../src/iam/access/permission-catalog';
import { GroupRoleAssignmentsService } from '../../../src/iam/roles/group-role-assignments.service';
import { RolesService } from '../../../src/iam/roles/roles.service';
import { AuditService } from '../../../src/platform/audit/audit.service';
import {
  asSession,
  createApiTestApp,
  type InjectResponse,
  insertUserWithPassword,
  signIn,
} from '../../support/api';
import { asSystem, createTestDb, grantGroupRole, insertUser, type TestDb } from '../../support/db';
import { createIsolatedDatabase, type IsolatedDatabase } from '../../support/isolated-database';

const BASE = '/api/v1/group/role-assignments';

let database: IsolatedDatabase;
let app: NestFastifyApplication;
let testDb: TestDb;
let adminToken: string;
let adminId: string;
let plainToken: string;

beforeAll(async () => {
  // Own database: LAST_SUPER_ADMIN counts every super admin in the group.
  database = await createIsolatedDatabase();
  app = await createApiTestApp({ databaseUrl: database.appUrl }); // syncs the catalog at startup
  testDb = createTestDb(database.appUrl);

  const admin = await insertUserWithPassword(testDb.db, { fullName: 'First Admin' });
  adminId = admin.id;
  await grantGroupRole(testDb.db, admin.id);
  adminToken = await signIn(app, admin.email);

  const plain = await insertUserWithPassword(testDb.db, { fullName: 'Plain User' });
  plainToken = await signIn(app, plain.email);
});

afterAll(async () => {
  await app.close();
  await testDb.close();
  await database.drop();
});

const codeOf = (response: InjectResponse) => problemSchema.parse(response.json()).code;

describe('permission guard on group role endpoints', () => {
  it.each([
    ['GET', BASE],
    ['POST', BASE],
    ['DELETE', `${BASE}/0190a6f0-0000-7000-8000-000000000000`],
  ] as const)('returns 403 FORBIDDEN on %s %s without the permission', async (method, url) => {
    const response = await asSession(app, plainToken, {
      method,
      url,
      ...(method === 'POST' ? { payload: { userId: adminId, roleCode: 'group_super_admin' } } : {}),
    });
    expect(response.statusCode).toBe(403);
    expect(codeOf(response)).toBe('FORBIDDEN');
  });
});

describe('GET /api/v1/me (IAM-05)', () => {
  it('lists the group roles and every permission for a Group Super Admin', async () => {
    const response = await asSession(app, adminToken, { method: 'GET', url: '/api/v1/me' });
    expect(response.json()).toMatchObject({
      groupRoles: ['group_super_admin'],
      groupPermissions: PERMISSION_CODES,
    });
  });

  it('lists nothing for a user without roles', async () => {
    const response = await asSession(app, plainToken, { method: 'GET', url: '/api/v1/me' });
    expect(response.json()).toMatchObject({ groupRoles: [], groupPermissions: [] });
  });
});

describe('group role assignments', () => {
  it('assigns, lists, refuses duplicates and removes, with audit entries', async () => {
    const second = await insertUserWithPassword(testDb.db, { fullName: 'Second Admin' });
    const created = await asSession(app, adminToken, {
      method: 'POST',
      url: BASE,
      payload: { userId: second.id, roleCode: 'group_super_admin' },
    });
    expect(created.statusCode).toBe(201);
    const assignment = created.json<{ id: string }>();
    expect(created.json()).toMatchObject({
      roleCode: 'group_super_admin',
      user: { id: second.id, email: second.email, fullName: 'Second Admin', status: 'active' },
      createdBy: adminId,
      createdAt: expect.stringMatching(/Z$/),
    });

    // The change applies on the new admin's next request.
    const secondToken = await signIn(app, second.email);
    expect((await asSession(app, secondToken, { method: 'GET', url: BASE })).statusCode).toBe(200);

    const duplicate = await asSession(app, adminToken, {
      method: 'POST',
      url: BASE,
      payload: { userId: second.id, roleCode: 'group_super_admin' },
    });
    expect(duplicate.statusCode).toBe(409);
    expect(codeOf(duplicate)).toBe('ROLE_ALREADY_ASSIGNED');

    const list = await asSession(app, adminToken, {
      method: 'GET',
      url: `${BASE}?roleCode=group_super_admin`,
    });
    expect(
      list.json<{ data: { user: { id: string } }[] }>().data.map((row) => row.user.id),
    ).toEqual([adminId, second.id]);

    const removed = await asSession(app, adminToken, {
      method: 'DELETE',
      url: `${BASE}/${assignment.id}`,
    });
    expect(removed.statusCode).toBe(204);
    expect((await asSession(app, secondToken, { method: 'GET', url: BASE })).statusCode).toBe(403);

    const entries = await asSystem(() =>
      testDb.dbContext.withGroupScope((tx) =>
        tx
          .select()
          .from(auditLogs)
          .where(
            and(eq(auditLogs.entityType, 'role_assignment'), eq(auditLogs.entityId, assignment.id)),
          )
          .orderBy(auditLogs.occurredAt, auditLogs.id),
      ),
    );
    expect(entries.map((entry) => [entry.action, entry.actorUserId, entry.companyId])).toEqual([
      ['create', adminId, null],
      ['delete', adminId, null],
    ]);
    expect(entries[0]?.changes).toEqual({
      roleCode: 'group_super_admin',
      scope: 'group',
      userId: second.id,
    });
  });

  it('paginates with a cursor', async () => {
    for (let index = 0; index < 3; index++) {
      const user = await insertUser(testDb.db);
      await grantGroupRole(testDb.db, user.id);
    }
    const first = await asSession(app, adminToken, { method: 'GET', url: `${BASE}?limit=2` });
    const page1 = first.json<{ data: { id: string }[]; nextCursor: string }>();
    expect(page1.data).toHaveLength(2);
    expect(page1.nextCursor).toEqual(expect.any(String));
    const second = await asSession(app, adminToken, {
      method: 'GET',
      url: `${BASE}?limit=2&cursor=${page1.nextCursor}`,
    });
    const page2 = second.json<{ data: { id: string }[] }>();
    expect(page2.data.map((row) => row.id)).not.toContain(page1.data[0]?.id);

    const bad = await asSession(app, adminToken, { method: 'GET', url: `${BASE}?cursor=nope` });
    expect(bad.statusCode).toBe(422);
    expect(codeOf(bad)).toBe('INVALID_CURSOR');

    // Remove the extra admins again (they would hide the last-admin rule below).
    await testDb.db.delete(groupRoleAssignments).where(eq(groupRoleAssignments.createdBy, adminId));
  });

  it('answers 422 USER_NOT_FOUND, 422 for invalid input and 404 for an unknown assignment', async () => {
    const unknownUser = await asSession(app, adminToken, {
      method: 'POST',
      url: BASE,
      payload: { userId: '0190a6f0-0000-7000-8000-000000000000', roleCode: 'group_super_admin' },
    });
    expect(unknownUser.statusCode).toBe(422);
    expect(problemSchema.parse(unknownUser.json())).toMatchObject({
      code: 'USER_NOT_FOUND',
      errors: [{ path: 'userId', code: 'USER_NOT_FOUND' }],
    });

    const wrongRole = await asSession(app, adminToken, {
      method: 'POST',
      url: BASE,
      payload: { userId: adminId, roleCode: 'company_admin' },
    });
    expect(wrongRole.statusCode).toBe(422);
    expect(codeOf(wrongRole)).toBe('VALIDATION_FAILED');

    const missing = await asSession(app, adminToken, {
      method: 'DELETE',
      url: `${BASE}/0190a6f0-0000-7000-8000-000000000000`,
    });
    expect(missing.statusCode).toBe(404);
  });

  it('refuses to remove the last Group Super Admin', async () => {
    const holders = await testDb.db.select().from(groupRoleAssignments);
    const others = holders.filter((row) => row.userId !== adminId);
    for (const other of others) {
      await testDb.db.delete(groupRoleAssignments).where(eq(groupRoleAssignments.id, other.id));
    }
    const [own] = await testDb.db
      .select()
      .from(groupRoleAssignments)
      .where(eq(groupRoleAssignments.userId, adminId));
    const response = await asSession(app, adminToken, {
      method: 'DELETE',
      url: `${BASE}/${own?.id}`,
    });
    expect(response.statusCode).toBe(409);
    expect(codeOf(response)).toBe('LAST_SUPER_ADMIN');
  });

  it('lets only one of two concurrent removals of the last two admins succeed', async () => {
    const service = new GroupRoleAssignmentsService(
      testDb.dbContext,
      new RolesService(testDb.dbContext),
      new AuditService(testDb.dbContext),
    );
    const other = await insertUser(testDb.db);
    await grantGroupRole(testDb.db, other.id);
    const holders = await testDb.db.select().from(groupRoleAssignments);
    expect(holders).toHaveLength(2);
    const outcomes = await Promise.allSettled(
      holders.map((holder) => asSystem(() => service.remove(holder.id))),
    );
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(['fulfilled', 'rejected']);
    const rejected = outcomes.find((outcome) => outcome.status === 'rejected');
    expect((rejected as PromiseRejectedResult).reason).toMatchObject({
      problem: { status: 409, code: 'LAST_SUPER_ADMIN' },
    });
    expect(await testDb.db.select().from(groupRoleAssignments)).toHaveLength(1);
  });
});
