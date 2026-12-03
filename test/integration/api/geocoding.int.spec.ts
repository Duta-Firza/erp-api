import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getQueueToken } from '@nestjs/bullmq';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { Queue } from 'bullmq';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GeocodingService } from '../../../src/attendance/geocoding/geocoding.service';
import {
  GeoapifyGeocoder,
  GeocoderError,
  REVERSE_GEOCODER,
  type ReverseGeocoder,
} from '../../../src/attendance/geocoding/reverse-geocoder';
import { ATTENDANCE_GEOCODE_QUEUE } from '../../../src/attendance/jobs/attendance-jobs';
import { geocodeProcessorFor } from '../../../src/attendance/jobs/geocode.processor';
import { LocationAnonymizer } from '../../../src/attendance/jobs/location-anonymizer';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import { attendanceEvents, auditLogs, geocodeCache } from '../../../src/db/schema';
import {
  createApiTestApp,
  type InjectResponse,
  insertUserWithPassword,
  signIn,
} from '../../support/api';
import { type CompanyFixture, setUpCompanyViaApi } from '../../support/company-fixture';
import { asSystem, createTestDb, grantGroupRole, type TestDb } from '../../support/db';
import { createIsolatedDatabase, type IsolatedDatabase } from '../../support/isolated-database';
import { type Hired, hireEmployee } from '../../support/people';
import { expectTenantIsolation } from '../../support/tenant-isolation';
import { redisUrlWithDb } from '../../support/worker';

// Own Redis database: nothing consumes the queued geocoding jobs, so the test can inspect them.
const REDIS_DB = 14;
const HQ = { latitude: -6.2088, longitude: 106.8456 };
const NEAR_HQ = { latitude: -6.20885, longitude: 106.84565, accuracyM: 10 };
const OUTSIDE = { latitude: -6.26151, longitude: 107.00118, accuracyM: 15 };
const BEKASI = 'Jalan Industri Selatan, Sukadanau, Cikarang Barat, Bekasi';

/**
 * The real Geoapify adapter on a fetch that answers the fixture (CI never calls a live provider),
 * counting the calls and failing on demand.
 */
class FixtureGeocoder implements ReverseGeocoder {
  readonly provider = 'geoapify' as const;
  readonly calls: string[] = [];
  failing = false;
  private readonly inner = new GeoapifyGeocoder({
    apiKey: 'test-key',
    fetch: (async (input: Parameters<typeof fetch>[0]) => {
      this.calls.push(String(input));
      if (this.failing) {
        return new Response('{"statusCode":500}', { status: 500 });
      }
      const body = readFileSync(
        join(__dirname, '../../fixtures/geocoding/geoapify-reverse-bekasi.json'),
        'utf8',
      );
      return new Response(body, { status: 200 });
    }) as typeof fetch,
  });

  reverse(latitude: number, longitude: number) {
    return this.inner.reverse(latitude, longitude);
  }
}

let database: IsolatedDatabase;
let app: NestFastifyApplication;
let testDb: TestDb;
let a: CompanyFixture;
let geocoder: FixtureGeocoder;
let superAdminToken: string;

beforeAll(async () => {
  database = await createIsolatedDatabase();
  geocoder = new FixtureGeocoder();
  app = await createApiTestApp({
    databaseUrl: database.appUrl,
    env: { REDIS_URL: redisUrlWithDb(REDIS_DB) },
    override: (builder) => builder.overrideProvider(REVERSE_GEOCODER).useValue(geocoder),
  });
  testDb = createTestDb(database.appUrl);
  const admin = await insertUserWithPassword(testDb.db, { fullName: 'Super Admin' });
  await grantGroupRole(testDb.db, admin.id);
  superAdminToken = await signIn(app, admin.email);
  a = await setUpCompanyViaApi(app, testDb, superAdminToken);
  await a.call(a.admin, 'POST', '/api/v1/work-locations', { name: 'HQ', code: 'HQ', ...HQ });
  await a.call(a.admin, 'PATCH', '/api/v1/attendance-policy', { clockInEarlyMinutes: null });
  await app.get<Queue>(getQueueToken(ATTENDANCE_GEOCODE_QUEUE)).obliterate({ force: true });
});

afterAll(async () => {
  await app.close();
  await testDb.close();
  await database.drop();
});

const problem = (response: InjectResponse) => problemSchema.parse(response.json());

async function employee(): Promise<Hired> {
  const hired = await hireEmployee(app, testDb, a, { workArrangement: 'field' });
  await a.call(hired, 'POST', '/api/v1/attendance/consent', { version: 1 });
  return hired;
}

async function clockIn(person: Hired, location: typeof NEAR_HQ): Promise<string> {
  const response = await a.call(
    person,
    'POST',
    '/api/v1/attendance/events',
    { kind: 'in', location, deviceTime: new Date().toISOString() },
    { 'idempotency-key': randomUUID() },
  );
  expect(response.statusCode, response.body).toBe(201);
  return response.json<{ event: { id: string } }>().event.id;
}

async function queuedEventIds(): Promise<string[]> {
  const jobs = await app
    .get<Queue>(getQueueToken(ATTENDANCE_GEOCODE_QUEUE))
    .getJobs(['waiting', 'delayed', 'prioritized']);
  return jobs.map((job) => (job.data as { eventId: string }).eventId);
}

function eventRow(eventId: string) {
  return asSystem(async () => {
    const [row] = await testDb.dbContext.withTenant(a.companyId, (tx) =>
      tx.select().from(attendanceEvents).where(eq(attendanceEvents.id, eventId)),
    );
    return row;
  });
}

const service = () => app.get(GeocodingService);

describe('attendance.geocode', () => {
  it('queues events outside every location after the commit, and fills their address', async () => {
    const person = await employee();
    const outside = await clockIn(person, OUTSIDE);
    expect(await queuedEventIds()).toContain(outside);
    const before = geocoder.calls.length;
    expect(await asSystem(() => service().fillEvent(a.companyId, outside))).toBe('filled');
    expect(await eventRow(outside)).toMatchObject({
      address: BEKASI,
      addressResolvedAt: expect.any(Date),
    });
    expect(geocoder.calls).toHaveLength(before + 1);
    const sent = new URL(geocoder.calls.at(-1) ?? '');
    expect([sent.searchParams.get('lat'), sent.searchParams.get('lon')]).toEqual([
      '-6.2615',
      '107.0012',
    ]);
  });

  it('uses the company cache for the same rounded place, without a call', async () => {
    const person = await employee();
    const nearby = await clockIn(person, { ...OUTSIDE, latitude: -6.26149 });
    const before = geocoder.calls.length;
    expect(await asSystem(() => service().fillEvent(a.companyId, nearby))).toBe('filled');
    expect(geocoder.calls).toHaveLength(before);
    expect((await eventRow(nearby))?.address).toBe(BEKASI);
  });

  it('skips events within a work location', async () => {
    const person = await employee();
    const inside = await clockIn(person, NEAR_HQ);
    expect(await queuedEventIds()).not.toContain(inside);
    expect(await asSystem(() => service().fillEvent(a.companyId, inside))).toBe('skipped');
  });

  it('throws on provider errors so the job retries, and the daily sweep re-queues', async () => {
    const person = await employee();
    const failing = await clockIn(person, { ...OUTSIDE, latitude: -6.3, longitude: 107.1 });
    geocoder.failing = true;
    try {
      await expect(
        asSystem(() => service().fillEvent(a.companyId, failing)),
      ).rejects.toBeInstanceOf(GeocoderError);
    } finally {
      geocoder.failing = false;
    }
    await app.get<Queue>(getQueueToken(ATTENDANCE_GEOCODE_QUEUE)).obliterate({ force: true });
    await asSystem(() =>
      testDb.dbContext.withTenant(a.companyId, (tx) =>
        tx.insert(geocodeCache).values({
          companyId: a.companyId,
          latKey: 1.5,
          lngKey: 101.5,
          address: 'Old place',
          provider: 'geoapify',
          resolvedAt: new Date(Date.now() - 100 * 86_400_000),
        }),
      ),
    );
    const result = await asSystem(() => service().sweep(a.companyId));
    expect(result).toMatchObject({ requeued: 1, failed: 1, cachePurged: 1 });
    expect(result.filled).toBeGreaterThanOrEqual(2);
    expect(await queuedEventIds()).toEqual([failing]);
    const audit = await asSystem(() =>
      testDb.dbContext.withTenant(a.companyId, (tx) =>
        tx
          .select()
          .from(auditLogs)
          .where(
            and(eq(auditLogs.entityType, 'attendance_event'), eq(auditLogs.action, 'geocode')),
          ),
      ),
    );
    expect(audit).toEqual([
      expect.objectContaining({
        actorType: 'system',
        metadata: expect.objectContaining({ requeued: 1, failed: 1, cachePurged: 1 }),
      }),
    ]);
    expect(JSON.stringify(audit)).not.toMatch(/107\.|Bekasi/);

    // The processor runs the same fill.
    const Processor = geocodeProcessorFor(2);
    const processor = new Processor(service());
    const job = { name: 'attendance.geocode', data: { companyId: a.companyId, eventId: failing } };
    expect(await processor.process(job as Parameters<typeof processor.process>[0])).toEqual({
      outcome: 'filled',
    });
  });

  it('loses the address with the coordinates when the event is anonymized', async () => {
    const person = await employee();
    const outside = await clockIn(person, OUTSIDE);
    await asSystem(() => service().fillEvent(a.companyId, outside));
    expect((await eventRow(outside))?.address).toBe(BEKASI);
    await asSystem(() =>
      app
        .get(LocationAnonymizer)
        .anonymizeCompany(a.companyId, new Date(Date.now() + 400 * 86_400_000)),
    );
    expect(await eventRow(outside)).toMatchObject({
      address: null,
      addressResolvedAt: null,
      latitude: null,
    });
    expect(await asSystem(() => service().fillEvent(a.companyId, outside))).toBe('skipped');
  });

  it('keeps the cache per company', async () => {
    await expectTenantIsolation(testDb, geocodeCache, async (companyId, tx) => {
      const [row] = await tx
        .insert(geocodeCache)
        .values({
          companyId,
          latKey: -6.2,
          lngKey: 106.8,
          address: 'Somewhere',
          provider: 'geoapify',
        })
        .returning({ id: geocodeCache.id });
      return row?.id ?? '';
    });
  });
});

describe('POST /api/v1/geocoding/reverse', () => {
  const URL = '/api/v1/geocoding/reverse';

  it('suggests an address to Company Admins, limited to 30 a minute', async () => {
    const response = await a.call(a.admin, 'POST', URL, { latitude: -6.2615, longitude: 107.0012 });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({ address: BEKASI });
    expect(problem(await a.call(a.hr, 'POST', URL, { latitude: 0, longitude: 0 })).code).toBe(
      'FORBIDDEN',
    );
    let limited: InjectResponse | undefined;
    for (let index = 0; index < 30; index += 1) {
      const next = await a.call(a.admin, 'POST', URL, { latitude: -6.2615, longitude: 107.0012 });
      if (next.statusCode === 429) {
        limited = next;
        break;
      }
    }
    expect(limited?.statusCode).toBe(429);
    expect(problem(limited as InjectResponse).code).toBe('RATE_LIMITED');
    expect(Number(limited?.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('answers 503 GEOCODING_UNAVAILABLE without a provider', async () => {
    const plain = await createApiTestApp({
      databaseUrl: database.appUrl,
      env: { REDIS_URL: redisUrlWithDb(REDIS_DB) },
    });
    try {
      const token = await signIn(plain, a.admin.email);
      const response = await plain.inject({
        method: 'POST',
        url: URL,
        cookies: { erp_session: token },
        headers: { origin: 'http://localhost:5173', 'x-company-id': a.companyId },
        payload: { latitude: -6.2, longitude: 106.8 },
      });
      expect(response.statusCode).toBe(503);
      expect(problemSchema.parse(response.json()).code).toBe('GEOCODING_UNAVAILABLE');
    } finally {
      await plain.close();
    }
  });
});
