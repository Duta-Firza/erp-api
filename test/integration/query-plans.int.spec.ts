import { NestFactory } from '@nestjs/core';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CliModule } from '../../src/cli/cli.module';
import { runSeed, SEED_PASSWORD } from '../../src/cli/commands/seed.command';
import { createPool, PG_POOL } from '../../src/db/database.module';
import { instrumentPool } from '../../src/db/instrument-pool';
import { asSession, createApiTestApp, insertUserWithPassword, signIn } from '../support/api';
import { createTestDb, grantCompanyRole } from '../support/db';
import { createIsolatedDatabase, type IsolatedDatabase } from '../support/isolated-database';
import { withClient } from '../support/pg';
import { TEST_ENV } from '../support/test-env';

/**
 * OPS-07: the hot read paths on a scaled seed (500 employees, 90 days of attendance) scan no large
 * table sequentially, and each of their statements runs in under 100 ms. The endpoints run for
 * real; every statement they send is captured on the pool, then explained in the database context
 * it ran in (the transaction's `app.*` settings).
 */

const EMPLOYEES = 490;
const DAYS = 90;
/** A table with at least this many rows counts as large. */
const LARGE_TABLE_ROWS = 10_000;
const MAX_STATEMENT_MS = 100;

interface Captured {
  readonly text: string;
  readonly values: readonly unknown[];
  readonly durationMs: number;
  readonly settings: Readonly<Record<string, string>>;
  readonly path: string;
}

let database: IsolatedDatabase;
let app: NestFastifyApplication;
let currentPath = '';
const captured: Captured[] = [];
/** The `app.*` settings of the open transaction on each connection. */
const settingsOf = new WeakMap<PoolClient, Record<string, string>>();

function observe(query: {
  client: PoolClient;
  text: string;
  values: readonly unknown[];
  durationMs: number;
}): void {
  const text = query.text.trim();
  if (/^(begin|commit|rollback)\b/i.test(text)) {
    settingsOf.set(query.client, {});
    return;
  }
  if (/set_config\(/i.test(text)) {
    const settings: Record<string, string> = { ...(settingsOf.get(query.client) ?? {}) };
    for (const match of text.matchAll(/set_config\('([a-z_.]+)',\s*(\$(\d+)|'([^']*)')/gi)) {
      const name = match[1] ?? '';
      const value =
        match[3] === undefined
          ? (match[4] ?? '')
          : String(query.values[Number(match[3]) - 1] ?? '');
      settings[name] = value;
    }
    settingsOf.set(query.client, settings);
    return;
  }
  if (currentPath !== '' && (/^select\b/i.test(text) || /^with\b/i.test(text))) {
    captured.push({
      text,
      values: query.values,
      durationMs: query.durationMs,
      settings: { ...(settingsOf.get(query.client) ?? {}) },
      path: currentPath,
    });
  }
}

beforeAll(async () => {
  database = await createIsolatedDatabase();
  const cli = await NestFactory.createApplicationContext(
    CliModule.forRoot({ ...TEST_ENV, DATABASE_URL: database.appUrl }),
    { logger: false },
  );
  try {
    await runSeed(cli, { NODE_ENV: 'development' }, { out: () => undefined });
  } finally {
    await cli.close();
  }
  await scaleUp();
  app = await createApiTestApp({
    databaseUrl: database.appUrl,
    override: (builder) =>
      builder.overrideProvider(PG_POOL).useFactory({
        factory: () =>
          instrumentPool(createPool(database.appUrl, 'erp-api-plans'), {
            thresholdMs: 60_000,
            logger: { warn: () => undefined },
            observer: observe,
          }),
      }),
  });
}, 300_000);

afterAll(async () => {
  await app?.close();
  await database?.drop();
});

/**
 * Adds 490 employees to DF (40 of them reporting to Andi Pratama), 90 days of clock events and
 * computed days for everyone in DF, 30 notifications per person and 60,000 audit entries, as the
 * superuser (past RLS), then analyzes the tables.
 */
async function scaleUp(): Promise<void> {
  await withClient(database.superuserUrl, async (client) => {
    await client.query(`
      insert into users (email, full_name, status)
      select 'scale' || g || '@example.test', 'Scale Person ' || g, 'active'
      from generate_series(1, ${EMPLOYEES}) g;

      insert into employees (company_id, user_id, employee_no, employment_type, work_arrangement,
                             join_date, manager_employee_id, status)
      select c.id, u.id, 'SC-' || lpad(substr(u.email, 6, length(u.email) - 18), 4, '0'),
             'permanent', 'office', '2024-01-01',
             case when substr(u.email, 6, length(u.email) - 18)::int <= 40 then andi.id end,
             'active'
      from users u
      cross join (select id from companies where code = 'DF') c
      cross join (select e.id from employees e join users au on au.id = e.user_id
                  where au.email = 'andi.pratama@example.test') andi
      where u.email like 'scale%@example.test';

      update users set active_employment_count = 1 where email like 'scale%@example.test';
    `);
    await client.query(`
      with days as (
        select e.id as employee_id, e.company_id, (current_date - g)::date as local_date
        from employees e
        join companies c on c.id = e.company_id and c.code = 'DF'
        cross join generate_series(15, ${DAYS} + 14) g
        where e.status = 'active'
      )
      insert into attendance_events (company_id, employee_id, kind, occurred_at, local_date, timezone,
                                     latitude, longitude, accuracy_m, idempotency_key, request_hash)
      select d.company_id, d.employee_id, k.kind,
             (d.local_date + k.at) at time zone 'Asia/Jakarta', d.local_date, 'Asia/Jakarta',
             -6.208650, 106.845750, 10,
             'scale:' || d.employee_id || ':' || d.local_date || ':' || k.kind, '\\x00'::bytea
      from days d
      cross join (values ('in', time '08:00'), ('out', time '17:00')) k(kind, at)
      on conflict do nothing;
    `);
    await client.query(`
      insert into attendance_days (company_id, employee_id, local_date, timezone, expected, status,
                                   first_in_at, last_out_at, presence_minutes, worked_minutes,
                                   event_count)
      select e.company_id, e.id, (current_date - g)::date, 'Asia/Jakarta', true, 'present',
             ((current_date - g) + time '08:00') at time zone 'Asia/Jakarta',
             ((current_date - g) + time '17:00') at time zone 'Asia/Jakarta', 540, 480, 2
      from employees e
      join companies c on c.id = e.company_id and c.code = 'DF'
      cross join generate_series(15, ${DAYS} + 14) g
      where e.status = 'active'
      on conflict do nothing;
    `);
    await client.query(`
      insert into notifications (id, user_id, company_id, type, payload, in_app, created_at)
      select uuidv7(), e.user_id, e.company_id, 'attendance.correction.applied',
             jsonb_build_object('correctionId', gen_random_uuid(), 'date', (current_date - g)::text),
             true, now() - make_interval(hours => g * 7)
      from employees e
      join companies c on c.id = e.company_id and c.code = 'DF'
      cross join generate_series(1, 30) g;

      insert into audit_logs (actor_type, company_id, entity_type, entity_id, action, occurred_at)
      select 'system', c.id, 'attendance_day', gen_random_uuid()::text, 'compute',
             now() - make_interval(mins => g * 2)
      from companies c
      cross join generate_series(1, 60000) g
      where c.code = 'DF';

      analyze;
    `);
  });
}

/** Explains a captured statement in its transaction's context, as the runtime role. */
async function planOf(statement: Captured): Promise<unknown> {
  return withClient(database.appUrl, async (client) => {
    await client.query('begin');
    try {
      await client.query(
        "select set_config('app.company_id', $1, true), set_config('app.user_id', $2, true), set_config('app.scope', $3, true)",
        [
          statement.settings['app.company_id'] ?? '',
          statement.settings['app.user_id'] ?? '',
          statement.settings['app.scope'] ?? '',
        ],
      );
      const result = await client.query<{ 'QUERY PLAN': unknown }>(
        `explain (format json) ${statement.text}`,
        [...statement.values],
      );
      return result.rows[0]?.['QUERY PLAN'];
    } finally {
      await client.query('rollback');
    }
  });
}

/** The relations a plan reads with a sequential scan. */
function seqScans(node: unknown, found: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const item of node) {
      seqScans(item, found);
    }
  } else if (typeof node === 'object' && node !== null) {
    const record = node as Record<string, unknown>;
    if (record['Node Type'] === 'Seq Scan' && typeof record['Relation Name'] === 'string') {
      found.push(record['Relation Name']);
    }
    for (const value of Object.values(record)) {
      if (typeof value === 'object') {
        seqScans(value, found);
      }
    }
  }
  return found;
}

async function largeTables(): Promise<Set<string>> {
  return withClient(database.superuserUrl, async (client) => {
    const result = await client.query<{ relname: string }>(
      `select relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind = 'r' and c.reltuples >= $1`,
      [LARGE_TABLE_ROWS],
    );
    return new Set(result.rows.map((row) => row.relname));
  });
}

describe('query plans of the hot read paths (OPS-07)', () => {
  it('scans no large table sequentially and runs every statement in under 100 ms', async () => {
    const budi = await signIn(app, 'budi.santoso@example.test', SEED_PASSWORD);
    const andi = await signIn(app, 'andi.pratama@example.test', SEED_PASSWORD);
    const testDb = createTestDb(database.appUrl);
    let auditor: string;
    let dfId: string;
    try {
      const [df] = await withClient(
        database.superuserUrl,
        async (client) =>
          (await client.query<{ id: string }>("select id from companies where code = 'DF'")).rows,
      );
      dfId = df?.id ?? '';
      const admin = await insertUserWithPassword(testDb.db, { fullName: 'Plan Auditor' });
      await grantCompanyRole(testDb, dfId, admin.id, 'company_admin');
      auditor = await signIn(app, admin.email);
    } finally {
      await testDb.close();
    }
    const headers = { 'x-company-id': dfId };
    const month = new Date(Date.now() - 20 * 24 * 3600_000).toISOString().slice(0, 7);
    const paths: { who: string; url: string }[] = [
      { who: budi, url: '/api/v1/me/attendance/today' },
      { who: budi, url: `/api/v1/me/attendance/days?month=${month}` },
      { who: andi, url: '/api/v1/attendance/team' },
      { who: budi, url: '/api/v1/me/leave/balances' },
      { who: andi, url: '/api/v1/approvals/inbox' },
      { who: budi, url: '/api/v1/notifications' },
      { who: budi, url: '/api/v1/notifications/unread-count' },
      { who: auditor, url: '/api/v1/audit-logs' },
    ];

    // Three rounds, keeping each statement's fastest run: the first warms the caches.
    for (let round = 0; round < 3; round++) {
      for (const path of paths) {
        currentPath = path.url;
        const response = await asSession(app, path.who, { method: 'GET', url: path.url, headers });
        expect(response.statusCode, `${path.url}: ${response.body}`).toBe(200);
      }
    }
    currentPath = '';

    const large = await largeTables();
    expect([...large].sort()).toEqual(
      expect.arrayContaining([
        'attendance_days',
        'attendance_events',
        'audit_logs',
        'notifications',
      ]),
    );

    const fastest = new Map<string, Captured>();
    for (const statement of captured) {
      const key = `${statement.path}\n${statement.text}`;
      const best = fastest.get(key);
      if (best === undefined || statement.durationMs < best.durationMs) {
        fastest.set(key, statement);
      }
    }
    expect(new Set([...fastest.values()].map((statement) => statement.path)).size).toBe(
      paths.length,
    );

    const problems: string[] = [];
    for (const statement of fastest.values()) {
      if (statement.durationMs >= MAX_STATEMENT_MS) {
        problems.push(
          `${statement.path}: ${Math.round(statement.durationMs)} ms: ${statement.text}`,
        );
      }
      const scanned = seqScans(await planOf(statement)).filter((name) => large.has(name));
      if (scanned.length > 0) {
        problems.push(
          `${statement.path}: sequential scan of ${scanned.join(', ')}: ${statement.text}`,
        );
      }
    }
    expect(problems).toEqual([]);
  }, 180_000);
});
