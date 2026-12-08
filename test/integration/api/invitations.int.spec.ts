import type { INestApplicationContext } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { problemSchema } from '../../../src/common/problem/problem.schema';
import { auditLogs, companies, invitations, users, userTokens } from '../../../src/db/schema';
import { IamProcessor } from '../../../src/iam/jobs/iam.processor';
import {
  APP_ORIGIN,
  asSession,
  createApiTestApp,
  type InjectResponse,
  insertUserWithPassword,
  sessionTokenFrom,
  signIn,
  TEST_PASSWORD,
} from '../../support/api';
import { type CompanyFixture, type Member, setUpCompany } from '../../support/company-fixture';
import {
  asSystem,
  createTestDb,
  grantCompanyRole,
  insertUser,
  type TestDb,
  uniqueEmail,
  uniqueSuffix,
} from '../../support/db';
import { type Mailpit, startMailpit } from '../../support/mailpit';
import { redisUrlWithDb, startTestWorker } from '../../support/worker';

/** Own Redis database for the API and the worker of this file. */
const REDIS_DB = 8;
const PASSWORD = 'Kopi-tubruk-di-Makassar';
const DAY = 24 * 3600_000;

let app: NestFastifyApplication;
let worker: INestApplicationContext;
let mailpit: Mailpit;
let testDb: TestDb;
let a: CompanyFixture;
let b: CompanyFixture;

beforeAll(async () => {
  mailpit = await startMailpit();
  app = await createApiTestApp({ env: { REDIS_URL: redisUrlWithDb(REDIS_DB) } });
  worker = await startTestWorker(REDIS_DB, {
    SMTP_HOST: mailpit.host,
    SMTP_PORT: mailpit.smtpPort,
  });
  testDb = createTestDb(inject('databaseUrl'));
  a = await setUpCompany(app, testDb);
  b = await setUpCompany(app, testDb);
});

afterAll(async () => {
  await app?.close();
  await worker?.close();
  await mailpit?.stop();
  await testDb?.close();
});

const code = (response: InjectResponse) => problemSchema.parse(response.json()).code;

interface Employee {
  id: string;
  person: { id: string; email: string };
  accountStatus: string;
  invitation: { id: string; status: string; sentAt: string; expiresAt: string | null } | null;
}

/** HR adds an employee: a new account without a password (PPL-01). */
async function hire(fixture: CompanyFixture, fullName = `Pegawai ${uniqueSuffix(4)}`) {
  const response = await fixture.call(fixture.hr, 'POST', '/api/v1/employees', {
    email: uniqueEmail('invitee'),
    fullName,
    employeeNo: `E-${uniqueSuffix(6)}`,
    employmentType: 'permanent',
    workArrangement: 'office',
    joinDate: '2026-01-05',
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json<Employee>();
}

const invite = (fixture: CompanyFixture, userIds: string[], who: Member = fixture.hr) =>
  fixture.call(who, 'POST', '/api/v1/invitations', { userIds });

const employee = async (fixture: CompanyFixture, id: string) =>
  (await fixture.call(fixture.hr, 'GET', `/api/v1/employees/${id}`)).json<Employee>();

function publicPost(url: string, payload: object) {
  return app.inject({ method: 'POST', url, headers: { origin: APP_ORIGIN }, payload });
}

const check = (token: string) => publicPost('/api/v1/auth/activation/check', { token });
const activate = (token: string, password: string) =>
  publicPost('/api/v1/auth/activation', { token, password });

/** The token in the newest activation email to `email`. */
async function activationToken(email: string, count = 1): Promise<string> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const messages = await mailpit.messagesTo(email);
    if (messages.length >= count) {
      const match = /\/activate#token=([A-Za-z0-9_-]{43})/.exec(messages[0]?.Text ?? '');
      if (match?.[1] === undefined) {
        throw new Error('no activation link in the email');
      }
      return match[1];
    }
    if (Date.now() > deadline) {
      throw new Error(`no activation email ${count} to ${email}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function invitationRows(fixture: CompanyFixture, userId: string) {
  return asSystem(() =>
    testDb.dbContext.withTenant(fixture.companyId, (tx) =>
      tx
        .select()
        .from(invitations)
        .where(and(eq(invitations.companyId, fixture.companyId), eq(invitations.userId, userId)))
        .orderBy(invitations.sentAt),
    ),
  );
}

function companyAudit(fixture: CompanyFixture, entityType: string) {
  return asSystem(() =>
    testDb.dbContext.withTenant(fixture.companyId, (tx) =>
      tx
        .select({
          action: auditLogs.action,
          entityId: auditLogs.entityId,
          metadata: auditLogs.metadata,
        })
        .from(auditLogs)
        .where(
          and(eq(auditLogs.companyId, fixture.companyId), eq(auditLogs.entityType, entityType)),
        )
        .orderBy(auditLogs.occurredAt, auditLogs.id),
    ),
  );
}

describe('invite and activate (IAM-03)', () => {
  it('invites, emails a 7-day link, and activation signs in to the right company', async () => {
    const hired = await hire(a, 'Wahyu Saputra');
    expect(hired.accountStatus).toBe('not_invited');
    expect(hired.invitation).toBeNull();

    const sent = await invite(a, [hired.person.id]);
    expect(sent.statusCode, sent.body).toBe(200);
    expect(sent.json()).toEqual({ sent: 1, notified: 0, skipped: [] });

    const message = await mailpit.waitForMessage(hired.person.email);
    expect(message.Subject).toMatch(/^Kamu diundang ke Test /);
    expect(message.Text).toContain(`${APP_ORIGIN}/activate#token=`);
    const token = await activationToken(hired.person.email);

    const [row] = await invitationRows(a, hired.person.id);
    expect(row).toMatchObject({ status: 'sent', email: hired.person.email, invitedBy: a.hr.id });
    expect((row?.expiresAt?.getTime() ?? 0) - (row?.sentAt.getTime() ?? 0)).toBe(7 * DAY);
    const invited = await employee(a, hired.id);
    expect(invited.accountStatus).toBe('invited');
    expect(invited.invitation).toMatchObject({ id: row?.id, status: 'sent' });

    // The check reveals only the email and the company name.
    const checked = await check(token);
    expect(checked.statusCode).toBe(200);
    const [company] = await testDb.db
      .select({ displayName: companies.displayName })
      .from(companies)
      .where(eq(companies.id, a.companyId));
    expect(checked.json()).toEqual({
      email: hired.person.email,
      companyName: company?.displayName,
    });

    const weak = await activate(token, hired.person.email);
    expect(weak.statusCode).toBe(422);
    expect(weak.json()).toMatchObject({
      code: 'PASSWORD_POLICY_VIOLATED',
      errors: [{ path: 'password', code: 'same_as_email' }],
    });

    const activated = await activate(token, PASSWORD);
    expect(activated.statusCode, activated.body).toBe(200);
    expect(activated.json()).toMatchObject({
      user: { id: hired.person.id, email: hired.person.email },
      company: { id: a.companyId },
    });
    const session = sessionTokenFrom(activated);
    expect(session).toBeDefined();
    const me = await asSession(app, session ?? '', { method: 'GET', url: '/api/v1/me' });
    expect(me.json<{ companies: { id: string }[] }>().companies.map((item) => item.id)).toContain(
      a.companyId,
    );

    const [accepted] = await invitationRows(a, hired.person.id);
    expect(accepted).toMatchObject({ status: 'accepted', acceptedAt: expect.any(Date) });
    expect((await employee(a, hired.id)).accountStatus).toBe('active');
    const [stored] = await testDb.db.select().from(users).where(eq(users.id, hired.person.id));
    expect(stored?.lastLoginAt).toBeInstanceOf(Date);
    expect(stored?.passwordChangedAt).toBeInstanceOf(Date);
    const [tokenRow] = await testDb.db
      .select()
      .from(userTokens)
      .where(eq(userTokens.userId, hired.person.id));
    expect(tokenRow?.usedAt).toBeInstanceOf(Date);

    const audit = await companyAudit(a, 'invitation');
    expect(
      audit.filter((entry) => entry.entityId === row?.id).map((entry) => entry.action),
    ).toEqual(['create', 'accept']);
    const userAudit = await companyAudit(a, 'user');
    expect(
      userAudit.filter((entry) => entry.entityId === hired.person.id).map((entry) => entry.action),
    ).toEqual(['create', 'activate']);
    expect(JSON.stringify([...audit, ...userAudit])).not.toContain(token);

    // Single use: the link now answers TOKEN_INVALID (the page hints to sign in).
    expect(code(await check(token))).toBe('TOKEN_INVALID');
    expect(code(await activate(token, PASSWORD))).toBe('TOKEN_INVALID');
  });

  it('tells a person who already has a password that they were added', async () => {
    const member = await insertUserWithPassword(testDb.db, { fullName: 'Rina Wijaya' });
    await grantCompanyRole(testDb, a.companyId, member.id, 'hr_admin');
    const response = await invite(a, [member.id]);
    expect(response.json()).toEqual({ sent: 0, notified: 1, skipped: [] });
    const message = await mailpit.waitForMessage(member.email);
    expect(message.Subject).toMatch(/^Kamu ditambahkan ke Test /);
    expect(message.Text).toContain(`${APP_ORIGIN}/login`);
    const [row] = await invitationRows(a, member.id);
    expect(row).toMatchObject({ status: 'notified', activationTokenId: null, expiresAt: null });
  });

  it('reports skipped people with their reasons', async () => {
    const pending = await hire(a);
    expect((await invite(a, [pending.person.id])).json()).toMatchObject({ sent: 1 });
    const disabled = await hire(a);
    await testDb.db
      .update(users)
      .set({ status: 'disabled' })
      .where(eq(users.id, disabled.person.id));
    const stranger = await insertUser(testDb.db);
    const elsewhere = await hire(b);
    const unknown = '0190a6f0-0000-7000-8000-000000000000';

    const response = await invite(a, [
      pending.person.id,
      disabled.person.id,
      stranger.id,
      elsewhere.person.id,
      unknown,
      pending.person.id,
    ]);
    expect(response.json()).toEqual({
      sent: 0,
      notified: 0,
      skipped: [
        { userId: pending.person.id, reason: 'already_invited' },
        { userId: disabled.person.id, reason: 'account_disabled' },
        { userId: stranger.id, reason: 'not_member' },
        { userId: elsewhere.person.id, reason: 'not_member' },
        { userId: unknown, reason: 'not_member' },
      ],
    });
  });

  it('accepts the invitation inside the company of the token', async () => {
    const hired = await hire(a);
    // The same person also works for B and is invited there afterwards.
    await b.call(b.hr, 'POST', '/api/v1/employees', {
      email: hired.person.email,
      fullName: 'Ignored',
      employeeNo: `E-${uniqueSuffix(6)}`,
      employmentType: 'permanent',
      workArrangement: 'office',
      joinDate: '2026-01-05',
    });
    await invite(a, [hired.person.id]);
    const fromA = await activationToken(hired.person.email, 1);
    await invite(b, [hired.person.id]);
    const fromB = await activationToken(hired.person.email, 2);
    // Issuing B's token revoked A's unused one (one activation token per person).
    expect(code(await check(fromA))).toBe('TOKEN_INVALID');

    const activated = await activate(fromB, PASSWORD);
    expect(activated.json()).toMatchObject({ company: { id: b.companyId } });
    expect((await invitationRows(b, hired.person.id))[0]?.status).toBe('accepted');
    expect((await invitationRows(a, hired.person.id))[0]?.status).toBe('sent');
    expect((await employee(a, hired.id)).accountStatus).toBe('active');
  });
});

describe('resend, revoke and expiry (IAM-03)', () => {
  it('resends with a new link and revokes the old one', async () => {
    const hired = await hire(a);
    await invite(a, [hired.person.id]);
    const first = await activationToken(hired.person.email, 1);
    const [row] = await invitationRows(a, hired.person.id);

    const resent = await a.call(a.hr, 'POST', `/api/v1/invitations/${row?.id}/resend`);
    expect(resent.statusCode, resent.body).toBe(200);
    expect(resent.json()).toMatchObject({ id: row?.id, status: 'sent' });
    const second = await activationToken(hired.person.email, 2);
    expect(second).not.toBe(first);
    expect(code(await check(first))).toBe('TOKEN_INVALID');
    expect((await check(second)).statusCode).toBe(200);
    expect(
      (await companyAudit(a, 'invitation'))
        .filter((entry) => entry.entityId === row?.id)
        .map((entry) => entry.action),
    ).toEqual(['create', 'resend']);
  });

  it('revokes a pending invitation: the link stops working', async () => {
    const hired = await hire(a);
    await invite(a, [hired.person.id]);
    const token = await activationToken(hired.person.email);
    const [row] = await invitationRows(a, hired.person.id);

    const revoked = await a.call(a.admin, 'POST', `/api/v1/invitations/${row?.id}/revoke`);
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json()).toMatchObject({ status: 'revoked', revokedAt: expect.any(String) });
    expect(code(await check(token))).toBe('TOKEN_INVALID');
    expect((await employee(a, hired.id)).accountStatus).toBe('not_invited');
    const again = await a.call(a.admin, 'POST', `/api/v1/invitations/${row?.id}/revoke`);
    expect(again.statusCode).toBe(409);
    expect(code(again)).toBe('INVITATION_NOT_PENDING');
    const resend = await a.call(a.admin, 'POST', `/api/v1/invitations/${row?.id}/resend`);
    expect(code(resend)).toBe('INVITATION_NOT_PENDING');
    // A new invitation is possible after a revoke.
    expect((await invite(a, [hired.person.id])).json()).toMatchObject({ sent: 1 });
  });

  it('expires links after 7 days: the daily job marks them, and they can be resent', async () => {
    const hired = await hire(a);
    await invite(a, [hired.person.id]);
    const token = await activationToken(hired.person.email);
    const [row] = await invitationRows(a, hired.person.id);
    const past = new Date(Date.now() - 60_000);
    await asSystem(() =>
      testDb.dbContext.withTenant(a.companyId, (tx) =>
        tx
          .update(invitations)
          .set({ expiresAt: past })
          .where(eq(invitations.id, row?.id ?? '')),
      ),
    );
    await testDb.db
      .update(userTokens)
      .set({ expiresAt: past })
      .where(eq(userTokens.id, row?.activationTokenId ?? ''));

    expect((await employee(a, hired.id)).accountStatus).toBe('expired');
    expect(code(await check(token))).toBe('TOKEN_INVALID');
    const listed = await a.call(
      a.hr,
      'GET',
      `/api/v1/invitations?status=expired&userId=${hired.person.id}`,
    );
    expect(listed.json()).toMatchObject({ data: [{ id: row?.id, status: 'expired' }] });

    const result = await asSystem(() => worker.get(IamProcessor).expireInvitations());
    expect(result.expired).toBeGreaterThanOrEqual(1);
    expect((await invitationRows(a, hired.person.id))[0]?.status).toBe('expired');
    expect(
      (await companyAudit(a, 'invitation'))
        .filter((entry) => entry.entityId === row?.id)
        .map((entry) => entry.action),
    ).toEqual(['create', 'expire']);

    const resent = await a.call(a.hr, 'POST', `/api/v1/invitations/${row?.id}/resend`);
    expect(resent.json()).toMatchObject({ status: 'sent' });
    expect((await check(await activationToken(hired.person.email, 2))).statusCode).toBe(200);
  });

  it('limits invitations to 5 per person per day', async () => {
    const hired = await hire(a);
    await invite(a, [hired.person.id]);
    const [row] = await invitationRows(a, hired.person.id);
    for (let resend = 0; resend < 4; resend++) {
      const response = await a.call(a.hr, 'POST', `/api/v1/invitations/${row?.id}/resend`);
      expect(response.statusCode, response.body).toBe(200);
    }
    const limited = await a.call(a.hr, 'POST', `/api/v1/invitations/${row?.id}/resend`);
    expect(limited.statusCode).toBe(429);
    expect(code(limited)).toBe('RATE_LIMITED');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);

    const member = await insertUserWithPassword(testDb.db);
    await grantCompanyRole(testDb, a.companyId, member.id, 'hr_admin');
    for (let attempt = 0; attempt < 5; attempt++) {
      expect((await invite(a, [member.id])).json()).toMatchObject({ notified: 1 });
    }
    expect((await invite(a, [member.id])).json()).toEqual({
      sent: 0,
      notified: 0,
      skipped: [{ userId: member.id, reason: 'rate_limited' }],
    });
  });
});

describe('invitation lists, filters and access (IAM-03)', () => {
  it('lists newest first and filters employees by account status', async () => {
    const fixture = await setUpCompany(app, testDb);
    const first = await hire(fixture);
    const second = await hire(fixture);
    const never = await hire(fixture);
    await invite(fixture, [first.person.id]);
    await invite(fixture, [second.person.id]);

    const page = await fixture.call(fixture.hr, 'GET', '/api/v1/invitations?limit=1');
    const body = page.json<{ data: { userId: string }[]; nextCursor: string | null }>();
    expect(body.data.map((item) => item.userId)).toEqual([second.person.id]);
    const next = await fixture.call(
      fixture.hr,
      'GET',
      `/api/v1/invitations?limit=1&cursor=${body.nextCursor}`,
    );
    expect(next.json<{ data: { userId: string }[] }>().data.map((item) => item.userId)).toEqual([
      first.person.id,
    ]);

    const byStatus = async (status: string) =>
      (await fixture.call(fixture.hr, 'GET', `/api/v1/employees?accountStatus=${status}`))
        .json<{ data: { id: string; accountStatus: string }[] }>()
        .data.map((item) => item.id)
        .sort();
    expect(await byStatus('invited')).toEqual([first.id, second.id].sort());
    expect(await byStatus('not_invited')).toEqual([never.id]);
    // The fixture's admins are role holders, not employees: the list has employees only.
    expect(await byStatus('active')).toEqual([]);
  });

  it('needs iam.invitation.manage, and never crosses tenants', async () => {
    const hired = await hire(a);
    await invite(a, [hired.person.id]);
    const [row] = await invitationRows(a, hired.person.id);
    expect((await invite(a, [hired.person.id], a.admin)).statusCode).toBe(200);
    expect(code(await invite(a, [hired.person.id], a.outsider))).toBe('TENANT_FORBIDDEN');

    // An employee of A (implicit role) may not invite.
    await testDb.db
      .update(users)
      .set({ passwordHash: (await insertUserWithPassword(testDb.db)).passwordHash })
      .where(eq(users.id, hired.person.id));
    const employeeSession: Member = {
      id: hired.person.id,
      email: hired.person.email,
      token: await signIn(app, hired.person.email, TEST_PASSWORD),
    };
    expect(code(await a.call(employeeSession, 'GET', '/api/v1/invitations'))).toBe('FORBIDDEN');

    for (const path of [
      `/api/v1/invitations/${row?.id}/resend`,
      `/api/v1/invitations/${row?.id}/revoke`,
    ]) {
      const response = await b.call(b.hr, 'POST', path);
      expect(response.statusCode, path).toBe(404);
    }
    const listed = await b.call(b.hr, 'GET', `/api/v1/invitations?userId=${hired.person.id}`);
    expect(listed.json()).toEqual({ data: [], nextCursor: null });
  });
});
