import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import { users } from '../../../src/db/schema';
import { PasswordHasher } from '../../../src/iam/passwords/password-hasher';
import { localDate } from '../../../src/people/employment-rules';
import {
  asSession,
  createApiTestApp,
  type InjectResponse,
  signIn,
  TEST_PASSWORD,
} from '../../support/api';
import { type CompanyFixture, setUpCompany } from '../../support/company-fixture';
import { createTestDb, type TestDb, uniqueEmail, uniqueSuffix } from '../../support/db';

let app: NestFastifyApplication;
let testDb: TestDb;
let a: CompanyFixture;
let b: CompanyFixture;
const hasher = new PasswordHasher();

interface Person {
  employeeId: string;
  userId: string;
  email: string;
  token: string;
}

const people = {} as Record<'andi' | 'siti' | 'budi' | 'dewi' | 'eko' | 'other', Person>;
const ids: Record<string, string> = {};
const tag = uniqueSuffix(4);

async function create(fixture: CompanyFixture, path: string, payload: Record<string, unknown>) {
  const response = await fixture.call(fixture.admin, 'POST', path, payload);
  expect(response.statusCode, response.body).toBe(201);
  return response.json<{ id: string }>().id;
}

async function hire(
  fixture: CompanyFixture,
  fullName: string,
  payload: Record<string, unknown> = {},
): Promise<Person> {
  const email = uniqueEmail('dir');
  const response = await fixture.call(fixture.hr, 'POST', '/api/v1/employees', {
    email,
    fullName,
    phone: '081200001111',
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

const code = (response: InjectResponse) => problemSchema.parse(response.json()).code;

function as(fixture: CompanyFixture, who: { token: string }, url: string) {
  return fixture.call(who, 'GET', url);
}

async function listNames(fixture: CompanyFixture, who: { token: string }, query = '') {
  const response = await as(fixture, who, `/api/v1/directory?limit=100${query}`);
  expect(response.statusCode, response.body).toBe(200);
  return response.json<{ data: { fullName: string }[] }>().data.map((item) => item.fullName);
}

beforeAll(async () => {
  app = await createApiTestApp();
  testDb = createTestDb(inject('databaseUrl'));
  [a, b] = await Promise.all([setUpCompany(app, testDb), setUpCompany(app, testDb)]);

  ids.ops = await create(a, '/api/v1/departments', {
    name: `Operasional ${tag}`,
    code: `OPS-${tag}`,
  });
  ids.field = await create(a, '/api/v1/departments', {
    name: `Lapangan ${tag}`,
    code: `FLD-${tag}`,
    parentId: ids.ops,
  });
  ids.fin = await create(a, '/api/v1/departments', { name: `Keuangan ${tag}`, code: `FIN-${tag}` });
  ids.manager = await create(a, '/api/v1/positions', {
    title: `Manajer ${tag}`,
    code: `MGR-${tag}`,
  });
  ids.supervisor = await create(a, '/api/v1/positions', {
    title: `Supervisor ${tag}`,
    code: `SPV-${tag}`,
  });
  ids.staff = await create(a, '/api/v1/positions', { title: `Staf ${tag}`, code: `STF-${tag}` });
  ids.safety = await create(a, '/api/v1/positions', { title: `K3 ${tag}`, code: `K3-${tag}` });
  ids.site = await create(a, '/api/v1/work-locations', {
    code: `SITE-${tag}`,
    name: `Site ${tag}`,
    latitude: -6.2,
    longitude: 106.8,
  });

  people.andi = await hire(a, 'Andi Directory', {
    departmentId: ids.ops,
    positions: [{ positionId: ids.manager, isPrimary: true }],
  });
  people.siti = await hire(a, 'Siti Directory', {
    departmentId: ids.field,
    managerEmployeeId: people.andi.employeeId,
    workLocationId: ids.site,
    positions: [{ positionId: ids.supervisor, isPrimary: true }],
  });
  people.budi = await hire(a, 'Budi Directory', {
    departmentId: ids.field,
    managerEmployeeId: people.siti.employeeId,
    workLocationId: ids.site,
    employmentType: 'contract',
    contractEndDate: '2027-06-30',
    positions: [
      { positionId: ids.staff, isPrimary: true },
      { positionId: ids.safety, isPrimary: false },
    ],
  });
  people.dewi = await hire(a, 'Dewi Directory', {
    departmentId: ids.fin,
    managerEmployeeId: people.andi.employeeId,
  });
  people.eko = await hire(a, 'Eko Directory');
  const ended = await a.call(a.hr, 'POST', `/api/v1/employees/${people.eko.employeeId}/end`, {
    endDate: localDate('Asia/Jakarta'),
    endReason: 'resigned',
  });
  expect(ended.statusCode, ended.body).toBe(200);
  people.other = await hire(b, 'Other Company Person');
});

afterAll(async () => {
  await app?.close();
  await testDb?.close();
});

describe('GET /api/v1/directory (PPL-03)', () => {
  it('lists active employees only, by name, without role-only members', async () => {
    const names = await listNames(a, people.budi);
    expect(names).toEqual(['Andi Directory', 'Budi Directory', 'Dewi Directory', 'Siti Directory']);
  });

  it('returns public cards with the primary position and department', async () => {
    const response = await as(a, people.dewi, '/api/v1/directory?limit=100');
    const budi = response
      .json<{ data: Record<string, unknown>[] }>()
      .data.find((item) => item.employeeId === people.budi.employeeId);
    expect(budi).toEqual({
      employeeId: people.budi.employeeId,
      fullName: 'Budi Directory',
      avatarUrl: null,
      primaryPosition: expect.objectContaining({ id: ids.staff, title: `Staf ${tag}` }),
      department: expect.objectContaining({ id: ids.field, name: `Lapangan ${tag}` }),
    });
  });

  it('searches the name, position title and department name, case-insensitively', async () => {
    expect(await listNames(a, people.budi, '&query=dEWi')).toEqual(['Dewi Directory']);
    expect(await listNames(a, people.budi, `&query=supervisor%20${tag}`)).toEqual([
      'Siti Directory',
    ]);
    expect(await listNames(a, people.budi, `&query=keuangan%20${tag}`)).toEqual(['Dewi Directory']);
    // A concurrent (not primary) position does not match.
    expect(await listNames(a, people.budi, `&query=K3%20${tag}`)).toEqual([]);
  });

  it('filters by department and work location, and pages with a cursor', async () => {
    expect(await listNames(a, people.budi, `&departmentId=${ids.field}`)).toEqual([
      'Budi Directory',
      'Siti Directory',
    ]);
    expect(await listNames(a, people.budi, `&workLocationId=${ids.site}`)).toEqual([
      'Budi Directory',
      'Siti Directory',
    ]);
    const first = await as(a, people.budi, '/api/v1/directory?limit=3');
    const page = first.json<{ data: { fullName: string }[]; nextCursor: string }>();
    expect(page.data).toHaveLength(3);
    const second = await as(
      a,
      people.budi,
      `/api/v1/directory?limit=3&cursor=${encodeURIComponent(page.nextCursor)}`,
    );
    expect(
      second.json<{ data: { fullName: string }[] }>().data.map((item) => item.fullName),
    ).toEqual(['Siti Directory']);
  });

  it('is open to every member, role-only ones included, and per company', async () => {
    expect(await listNames(a, a.admin)).toHaveLength(4);
    expect(await listNames(a, a.hr)).toHaveLength(4);
    expect(await listNames(b, b.hr)).toEqual(['Other Company Person']);
    const outsider = await as(a, a.outsider, '/api/v1/directory');
    expect(outsider.statusCode).toBe(403);
    expect(code(outsider)).toBe('TENANT_FORBIDDEN');
    const elsewhere = await as(a, people.other, '/api/v1/directory');
    expect(elsewhere.statusCode).toBe(403);
  });
});

describe('GET /api/v1/directory/{employeeId} (PPL-03)', () => {
  const profile = (who: { token: string }, person: Person, fixture = a) =>
    as(fixture, who, `/api/v1/directory/${person.employeeId}`);

  it('shows the public fields to a peer, with no employment fields and no phone', async () => {
    const response = await profile(people.dewi, people.budi);
    expect(response.statusCode, response.body).toBe(200);
    const body = response.json<Record<string, unknown>>();
    expect(body).toEqual({
      employeeId: people.budi.employeeId,
      fullName: 'Budi Directory',
      avatarUrl: null,
      primaryPosition: expect.objectContaining({ id: ids.staff }),
      department: expect.objectContaining({ id: ids.field }),
      status: 'active',
      email: people.budi.email,
      positions: [
        { position: expect.objectContaining({ id: ids.staff }), isPrimary: true },
        { position: expect.objectContaining({ id: ids.safety }), isPrimary: false },
      ],
      departmentPath: [
        { id: ids.ops, name: `Operasional ${tag}` },
        { id: ids.field, name: `Lapangan ${tag}` },
      ],
      workLocation: expect.objectContaining({ id: ids.site }),
      manager: expect.objectContaining({ employeeId: people.siti.employeeId }),
      directReports: [],
      employment: null,
    });
    // Hidden fields are absent from the JSON, not just empty.
    expect('phone' in body).toBe(false);
    expect(response.body).not.toContain('employeeNo');
    expect(response.body).not.toContain('+6281200001111');
  });

  it('shows the employment fields to the person, their managers and HR', async () => {
    for (const viewer of [people.budi, people.siti, people.andi, a.hr, a.admin]) {
      const response = await profile(viewer, people.budi);
      expect(response.json(), viewer.email).toMatchObject({
        employment: {
          employeeNo: expect.any(String),
          employmentType: 'contract',
          workArrangement: 'office',
          joinDate: '2025-01-06',
          contractEndDate: '2027-06-30',
        },
      });
    }
    // Budi is below Siti: he does not see hers.
    expect((await profile(people.budi, people.siti)).json()).toMatchObject({ employment: null });
  });

  it('lists the manager and the direct reports', async () => {
    const response = await profile(people.budi, people.andi);
    expect(response.json()).toMatchObject({
      manager: null,
      directReports: [
        expect.objectContaining({ employeeId: people.dewi.employeeId }),
        expect.objectContaining({ employeeId: people.siti.employeeId }),
      ],
    });
  });

  it('shows the phone only when the person allows it', async () => {
    const toggle = (value: boolean) =>
      asSession(app, people.dewi.token, {
        method: 'PATCH',
        url: '/api/v1/me',
        payload: { showPhoneInDirectory: value },
      });
    expect((await toggle(true)).statusCode).toBe(200);
    expect((await profile(people.budi, people.dewi)).json()).toMatchObject({
      phone: '+6281200001111',
    });
    await toggle(false);
    expect('phone' in (await profile(people.budi, people.dewi)).json<object>()).toBe(false);
  });

  it('shows ended employees to HR only, and 404 for other companies’ employees', async () => {
    const hr = await profile(a.hr, people.eko);
    expect(hr.statusCode).toBe(200);
    expect(hr.json()).toMatchObject({ status: 'ended' });
    const peer = await profile(people.budi, people.eko);
    expect(peer.statusCode).toBe(404);
    expect(code(peer)).toBe('NOT_FOUND');
    expect((await profile(a.hr, people.other)).statusCode).toBe(404);
    expect((await profile(people.other, people.budi, b)).statusCode).toBe(404);
  });
});

describe('GET /api/v1/me/team (PPL-03)', () => {
  interface Member {
    employeeId: string;
    isDirect: boolean;
    employmentType: string;
    contractEndDate: string | null;
  }
  const team = async (who: { token: string }, include?: 'direct' | 'all', fixture = a) => {
    const response = await as(
      fixture,
      who,
      `/api/v1/me/team${include === undefined ? '' : `?include=${include}`}`,
    );
    expect(response.statusCode, response.body).toBe(200);
    return response.json<{ data: Member[] }>().data;
  };

  it('lists direct reports, and indirect ones with include=all', async () => {
    expect((await team(people.andi)).map((member) => member.employeeId)).toEqual([
      people.dewi.employeeId,
      people.siti.employeeId,
    ]);
    const all = await team(people.andi, 'all');
    expect(all.map((member) => [member.employeeId, member.isDirect])).toEqual([
      [people.budi.employeeId, false],
      [people.dewi.employeeId, true],
      [people.siti.employeeId, true],
    ]);
    expect(all[0]).toMatchObject({ employmentType: 'contract', contractEndDate: '2027-06-30' });
  });

  it('is empty without reports or without an employment', async () => {
    expect(await team(people.budi, 'all')).toEqual([]);
    expect(await team(a.hr, 'all')).toEqual([]);
    expect((await as(a, people.andi, '/api/v1/me/team?include=everyone')).statusCode).toBe(422);
  });

  it('walks at most ten levels, for the team and for the managers who see employment fields', async () => {
    const chain: Person[] = [await hire(b, 'Level 00')];
    for (let level = 1; level <= 11; level += 1) {
      chain.push(
        await hire(b, `Level ${String(level).padStart(2, '0')}`, {
          managerEmployeeId: chain[level - 1]?.employeeId,
        }),
      );
    }
    const [top, first] = chain;
    const bottom = chain[11];
    if (top === undefined || first === undefined || bottom === undefined) {
      throw new Error('chain not built');
    }
    const all = await team(top, 'all', b);
    expect(all).toHaveLength(10);
    expect(all.map((member) => member.employeeId)).not.toContain(bottom.employeeId);
    expect((await team(first, 'all', b)).map((member) => member.employeeId)).toContain(
      bottom.employeeId,
    );
    // Level 01 is ten levels above Level 11, Level 00 eleven.
    const fromFirst = await as(b, first, `/api/v1/directory/${bottom.employeeId}`);
    expect(fromFirst.json()).toMatchObject({ employment: expect.any(Object) });
    const fromTop = await as(b, top, `/api/v1/directory/${bottom.employeeId}`);
    expect(fromTop.json()).toMatchObject({ employment: null });
  });
});
