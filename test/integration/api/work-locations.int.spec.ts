import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import { auditLogs, workLocations } from '../../../src/db/schema';
import { createApiTestApp, type InjectResponse } from '../../support/api';
import { type CompanyFixture, setUpCompany } from '../../support/company-fixture';
import { asSystem, createTestDb, type TestDb } from '../../support/db';
import { expectTenantIsolation } from '../../support/tenant-isolation';

const URL = '/api/v1/work-locations';
const ZERO = '0190a6f0-0000-7000-8000-000000000000';

let app: NestFastifyApplication;
let testDb: TestDb;
let a: CompanyFixture;
let b: CompanyFixture;

beforeAll(async () => {
  app = await createApiTestApp();
  testDb = createTestDb(inject('databaseUrl'));
  a = await setUpCompany(app, testDb, { defaultTimezone: 'Asia/Makassar' });
  b = await setUpCompany(app, testDb);
});

afterAll(async () => {
  await app.close();
  await testDb.close();
});

const problem = (response: InjectResponse) => problemSchema.parse(response.json());

interface Location {
  id: string;
  code: string;
  name: string;
  radiusM: number;
  timezone: string;
  archivedAt: string | null;
}

async function createLocation(payload: Record<string, unknown> = {}): Promise<Location> {
  const code = `LOC-${Math.random().toString(36).slice(2, 8)}`.toUpperCase();
  const response = await a.call(a.admin, 'POST', URL, {
    name: `Site ${code}`,
    code,
    latitude: -6.2,
    longitude: 106.8,
    ...payload,
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json<Location>();
}

function entriesOf(entityId: string) {
  return asSystem(() =>
    testDb.dbContext.withTenant(a.companyId, (tx) =>
      tx
        .select()
        .from(auditLogs)
        .where(and(eq(auditLogs.entityType, 'work_location'), eq(auditLogs.entityId, entityId)))
        .orderBy(auditLogs.occurredAt, auditLogs.id),
    ),
  );
}

describe('POST /api/v1/work-locations', () => {
  it('creates a location with the default radius and the company timezone, audited', async () => {
    const response = await a.call(a.admin, 'POST', URL, {
      name: '  Head Office  ',
      code: 'hq-mks',
      address: 'Jl. Somba Opu 1, Makassar',
      latitude: -5.147665,
      longitude: 119.432732,
    });
    expect(response.statusCode, response.body).toBe(201);
    const location = response.json<Location & { latitude: number; longitude: number }>();
    expect(location).toMatchObject({
      name: 'Head Office',
      code: 'HQ-MKS',
      address: 'Jl. Somba Opu 1, Makassar',
      latitude: -5.147665,
      longitude: 119.432732,
      radiusM: 100,
      timezone: 'Asia/Makassar',
      archivedAt: null,
      createdBy: a.admin.id,
    });
    const entries = await entriesOf(location.id);
    expect(entries).toEqual([
      expect.objectContaining({
        action: 'create',
        companyId: a.companyId,
        actorUserId: a.admin.id,
        changes: expect.objectContaining({ code: 'HQ-MKS', radiusM: 100, latitude: -5.147665 }),
      }),
    ]);
  });

  it('refuses a duplicate code (any letter case) with WORK_LOCATION_CODE_TAKEN', async () => {
    const existing = await createLocation();
    const response = await a.call(a.admin, 'POST', URL, {
      name: 'Copy',
      code: existing.code.toLowerCase(),
      latitude: 0,
      longitude: 0,
    });
    expect(response.statusCode).toBe(422);
    expect(problem(response)).toMatchObject({
      code: 'WORK_LOCATION_CODE_TAKEN',
      errors: [{ path: 'code', code: 'WORK_LOCATION_CODE_TAKEN' }],
    });
    // The same code is free in another company.
    const other = await b.call(b.admin, 'POST', URL, {
      name: 'Other company',
      code: existing.code,
      latitude: 0,
      longitude: 0,
    });
    expect(other.statusCode).toBe(201);
  });

  it('refuses coordinates out of range and a radius outside 25 to 2000 m with field errors', async () => {
    const response = await a.call(a.admin, 'POST', URL, {
      name: 'Nowhere',
      code: 'NOWHERE',
      latitude: 91,
      longitude: -181,
      radiusM: 10,
    });
    expect(response.statusCode).toBe(422);
    expect(
      problem(response)
        .errors?.map((error) => error.path)
        .sort(),
    ).toEqual(['latitude', 'longitude', 'radiusM']);
    const tooWide = await a.call(a.admin, 'POST', URL, {
      name: 'Wide',
      code: 'WIDE',
      latitude: 0,
      longitude: 0,
      radiusM: 2001,
    });
    expect(problem(tooWide).errors?.map((error) => error.path)).toEqual(['radiusM']);
  });
});

describe('GET and PATCH /api/v1/work-locations/{id}', () => {
  it('updates fields with a diff, refuses a taken code and skips no-op saves', async () => {
    const location = await createLocation({ radiusM: 150 });
    const other = await createLocation();
    const url = `${URL}/${location.id}`;
    const updated = await a.call(a.admin, 'PATCH', url, {
      radiusM: 300,
      timezone: 'Asia/Jakarta',
      address: '',
    });
    expect(updated.statusCode, updated.body).toBe(200);
    expect(updated.json()).toMatchObject({ radiusM: 300, timezone: 'Asia/Jakarta', address: null });

    const taken = await a.call(a.admin, 'PATCH', url, { code: other.code });
    expect(problem(taken).code).toBe('WORK_LOCATION_CODE_TAKEN');
    await a.call(a.admin, 'PATCH', url, { radiusM: 300 });

    const entries = await entriesOf(location.id);
    expect(entries.map((entry) => entry.action)).toEqual(['create', 'update']);
    expect(entries[1]?.changes).toEqual({
      radiusM: { from: 150, to: 300 },
      timezone: { from: 'Asia/Makassar', to: 'Asia/Jakarta' },
    });
    expect((await a.call(a.hr, 'GET', url)).json()).toMatchObject({ id: location.id });
  });

  it('answers 404 for an unknown location and for another company’s location', async () => {
    const location = await createLocation();
    expect((await a.call(a.admin, 'GET', `${URL}/${ZERO}`)).statusCode).toBe(404);
    for (const [method, suffix, payload] of [
      ['GET', '', undefined],
      ['PATCH', '', { name: 'Stolen' }],
      ['POST', '/archive', undefined],
    ] as const) {
      const response = await b.call(b.admin, method, `${URL}/${location.id}${suffix}`, payload);
      expect(response.statusCode, `${method} ${suffix}`).toBe(404);
    }
  });
});

describe('archive and restore', () => {
  it('hides archived locations from the list unless asked, and restores them', async () => {
    const location = await createLocation({ name: 'Zz Archive Probe' });
    const url = `${URL}/${location.id}`;
    const archived = await a.call(a.admin, 'POST', `${url}/archive`);
    expect(archived.statusCode).toBe(200);
    expect(archived.json<Location>().archivedAt).not.toBeNull();
    expect(problem(await a.call(a.admin, 'POST', `${url}/archive`)).code).toBe(
      'WORK_LOCATION_ALREADY_ARCHIVED',
    );

    const listIds = async (query: string) =>
      (await a.call(a.hr, 'GET', `${URL}?limit=100${query}`))
        .json<{ data: { id: string }[] }>()
        .data.map((row) => row.id);
    expect(await listIds('')).not.toContain(location.id);
    expect(await listIds('&includeArchived=true')).toContain(location.id);
    expect(await listIds('&includeArchived=false')).not.toContain(location.id);

    const restored = await a.call(a.admin, 'POST', `${url}/restore`);
    expect(restored.json<Location>().archivedAt).toBeNull();
    expect(problem(await a.call(a.admin, 'POST', `${url}/restore`)).code).toBe(
      'WORK_LOCATION_NOT_ARCHIVED',
    );
    expect(await listIds('')).toContain(location.id);
    expect((await entriesOf(location.id)).map((entry) => entry.action)).toEqual([
      'create',
      'archive',
      'restore',
    ]);
  });

  it('searches and paginates by name', async () => {
    const tag = `Qx${Date.now()}`;
    for (const name of ['Charlie', 'Alpha', 'Bravo']) {
      await createLocation({ name: `${tag} ${name}` });
    }
    const names: string[] = [];
    let cursor: string | null = null;
    do {
      const page: InjectResponse = await a.call(
        a.admin,
        'GET',
        `${URL}?query=${tag}&limit=2${cursor ? `&cursor=${cursor}` : ''}`,
      );
      const body = page.json<{ data: { name: string }[]; nextCursor: string | null }>();
      names.push(...body.data.map((row) => row.name));
      cursor = body.nextCursor;
    } while (cursor !== null);
    expect(names).toEqual([`${tag} Alpha`, `${tag} Bravo`, `${tag} Charlie`]);
  });
});

describe('permissions', () => {
  it('lets Company Admins manage and HR Admins only read', async () => {
    const location = await createLocation();
    const url = `${URL}/${location.id}`;
    expect((await a.call(a.hr, 'GET', URL)).statusCode).toBe(200);
    expect((await a.call(a.hr, 'GET', url)).statusCode).toBe(200);
    for (const [method, path, payload] of [
      ['POST', URL, { name: 'Nope', code: 'NOPE', latitude: 0, longitude: 0 }],
      ['PATCH', url, { name: 'Nope' }],
      ['POST', `${url}/archive`, undefined],
      ['POST', `${url}/restore`, undefined],
    ] as const) {
      const response = await a.call(a.hr, method, path, payload);
      expect(response.statusCode, `${method} ${path}`).toBe(403);
      expect(problem(response).code).toBe('FORBIDDEN');
    }
    expect(problem(await a.call(a.outsider, 'GET', URL)).code).toBe('TENANT_FORBIDDEN');
  });
});

describe('work_locations RLS', () => {
  it('isolates tenants (ORG-03 isolation suite)', async () => {
    await expectTenantIsolation(testDb, workLocations, async (companyId, tx) => {
      const [row] = await tx
        .insert(workLocations)
        .values({
          companyId,
          name: 'Isolation probe',
          code: 'ISO-PROBE',
          latitude: 1,
          longitude: 2,
          timezone: 'Asia/Jakarta',
        })
        .returning({ id: workLocations.id });
      return row?.id ?? '';
    });
  });
});
