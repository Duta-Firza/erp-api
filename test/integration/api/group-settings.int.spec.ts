import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import { auditLogs } from '../../../src/db/schema';
import { asSession, createApiTestApp, insertUserWithPassword, signIn } from '../../support/api';
import { asSystem, createTestDb, grantGroupRole, type TestDb } from '../../support/db';
import { createIsolatedDatabase, type IsolatedDatabase } from '../../support/isolated-database';

let database: IsolatedDatabase;
let app: NestFastifyApplication;
let testDb: TestDb;
let adminToken: string;
let adminId: string;
let plainToken: string;

beforeAll(async () => {
  // Own database: these tests change the group settings.
  database = await createIsolatedDatabase();
  app = await createApiTestApp({ databaseUrl: database.appUrl });
  testDb = createTestDb(database.appUrl);
  const admin = await insertUserWithPassword(testDb.db);
  adminId = admin.id;
  await grantGroupRole(testDb.db, admin.id);
  adminToken = await signIn(app, admin.email);
  plainToken = await signIn(app, (await insertUserWithPassword(testDb.db)).email);
});

afterAll(async () => {
  await app.close();
  await testDb.close();
  await database.drop();
});

describe('GET /api/v1/branding', () => {
  it('is public and shows the seeded group', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/v1/branding' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      groupName: 'Duta Firza Group',
      logoUrl: null,
      defaultLocale: 'id',
    });
  });
});

describe('/api/v1/group/settings', () => {
  it('returns 403 without the permissions', async () => {
    for (const request of [
      { method: 'GET' as const, url: '/api/v1/group/settings' },
      { method: 'PATCH' as const, url: '/api/v1/group/settings', payload: { name: 'Nope Group' } },
    ]) {
      const response = await asSession(app, plainToken, request);
      expect(response.statusCode).toBe(403);
      expect(problemSchema.parse(response.json()).code).toBe('FORBIDDEN');
    }
  });

  it('reads the settings for a Group Super Admin', async () => {
    const response = await asSession(app, adminToken, {
      method: 'GET',
      url: '/api/v1/group/settings',
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      name: 'Duta Firza Group',
      logoFileId: null,
      logoUrl: null,
      defaultTimezone: 'Asia/Jakarta',
      defaultLocale: 'id',
      updatedBy: null,
    });
  });

  it('saves changes, audits them with before and after values, and updates the branding', async () => {
    const response = await asSession(app, adminToken, {
      method: 'PATCH',
      url: '/api/v1/group/settings',
      payload: { name: ' Duta Firza Grup ', defaultTimezone: 'Asia/Makassar', defaultLocale: 'en' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      name: 'Duta Firza Grup',
      defaultTimezone: 'Asia/Makassar',
      defaultLocale: 'en',
      updatedBy: adminId,
    });

    const branding = await app.inject({ method: 'GET', url: '/api/v1/branding' });
    expect(branding.json()).toEqual({
      groupName: 'Duta Firza Grup',
      logoUrl: null,
      defaultLocale: 'en',
    });

    const entries = await asSystem(() =>
      testDb.dbContext.withGroupScope((tx) =>
        tx.select().from(auditLogs).where(eq(auditLogs.entityType, 'group_settings')),
      ),
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      action: 'update',
      actorUserId: adminId,
      changes: {
        name: { from: 'Duta Firza Group', to: 'Duta Firza Grup' },
        defaultTimezone: { from: 'Asia/Jakarta', to: 'Asia/Makassar' },
        defaultLocale: { from: 'id', to: 'en' },
      },
    });

    // Saving the same values changes nothing and writes no entry.
    await asSession(app, adminToken, {
      method: 'PATCH',
      url: '/api/v1/group/settings',
      payload: { name: 'Duta Firza Grup' },
    });
    const after = await asSystem(() =>
      testDb.dbContext.withGroupScope((tx) =>
        tx.select().from(auditLogs).where(eq(auditLogs.entityType, 'group_settings')),
      ),
    );
    expect(after).toHaveLength(1);
  });

  it('refuses a logo that is not a group logo upload (PLT-02)', async () => {
    const response = await asSession(app, adminToken, {
      method: 'PATCH',
      url: '/api/v1/group/settings',
      payload: { logoFileId: '0190a6f0-0000-7000-8000-000000000000' },
    });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({
      code: 'FILE_NOT_FOUND',
      errors: [{ path: 'logoFileId' }],
    });
  });

  it.each([
    [{ logoFileId: 'not-a-uuid' }, 'logoFileId'],
    [{ defaultTimezone: 'Asia/Singapore' }, 'defaultTimezone'],
    [{ defaultLocale: 'fr' }, 'defaultLocale'],
    [{ name: 'X' }, 'name'],
  ])('refuses %j with 422 and a field error', async (payload, path) => {
    const response = await asSession(app, adminToken, {
      method: 'PATCH',
      url: '/api/v1/group/settings',
      payload,
    });
    expect(response.statusCode).toBe(422);
    const problem = problemSchema.parse(response.json());
    expect(problem.code).toBe('VALIDATION_FAILED');
    expect(problem.errors?.map((error) => error.path)).toEqual([path]);
  });
});
