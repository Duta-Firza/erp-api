import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, inject, it } from 'vitest';
import { MIGRATIONS_FOLDER, runMigrations } from '../../src/db/migrator';
import { sqlStateOf, withClient } from '../support/pg';

const INSUFFICIENT_PRIVILEGE = '42501';

describe('runtime role erp_app', () => {
  const appUrl = inject('databaseUrl');

  it('connects and runs queries as erp_app', async () => {
    await withClient(appUrl, async (client) => {
      const { rows } = await client.query<{ one: number; role: string }>(
        'select 1 as one, current_user as role',
      );
      expect(rows[0]).toEqual({ one: 1, role: 'erp_app' });
    });
  });

  it('is not a superuser and cannot bypass RLS', async () => {
    await withClient(appUrl, async (client) => {
      const { rows } = await client.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
        'select rolsuper, rolbypassrls from pg_roles where rolname = current_user',
      );
      expect(rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
    });
  });

  it('cannot create tables or schemas', async () => {
    await withClient(appUrl, async (client) => {
      expect(await sqlStateOf(client.query('create table public.app_made (id int)'))).toBe(
        INSUFFICIENT_PRIVILEGE,
      );
      expect(await sqlStateOf(client.query('create schema app_schema'))).toBe(
        INSUFFICIENT_PRIVILEGE,
      );
    });
  });

  it('reads the migration history for "Status sistem" (OPS-04) but cannot change it', async () => {
    await withClient(appUrl, async (client) => {
      const latest = await client.query(
        'select created_at from drizzle.__drizzle_migrations order by id desc limit 1',
      );
      expect(latest.rowCount).toBe(1);
      expect(await sqlStateOf(client.query('delete from drizzle.__drizzle_migrations'))).toBe(
        INSUFFICIENT_PRIVILEGE,
      );
      expect(
        await sqlStateOf(
          client.query(
            "insert into drizzle.__drizzle_migrations (hash, created_at) values ('x', 1)",
          ),
        ),
      ).toBe(INSUFFICIENT_PRIVILEGE);
    });
  });

  it('has the citext extension from the baseline migration', async () => {
    await withClient(appUrl, async (client) => {
      const extension = await client.query("select 1 from pg_extension where extname = 'citext'");
      expect(extension.rowCount).toBe(1);
      const { rows } = await client.query<{ equal: boolean }>(
        "select 'Ayu@Example.COM'::citext = 'ayu@example.com'::citext as equal",
      );
      expect(rows[0]?.equal).toBe(true);
    });
  });

  it('gets DML on tables the owner creates (default privileges)', async () => {
    const ownerUrl = inject('migrationDatabaseUrl');
    await withClient(ownerUrl, (owner) =>
      owner.query('create table public.it_default_privileges (id int primary key)'),
    );
    try {
      await withClient(appUrl, async (client) => {
        await client.query('insert into public.it_default_privileges (id) values (1)');
        const { rows } = await client.query('select id from public.it_default_privileges');
        expect(rows).toEqual([{ id: 1 }]);
        expect(await sqlStateOf(client.query('drop table public.it_default_privileges'))).toBe(
          INSUFFICIENT_PRIVILEGE,
        );
      });
    } finally {
      await withClient(ownerUrl, (owner) => owner.query('drop table public.it_default_privileges'));
    }
  });
});

describe('migrations', () => {
  const ownerUrl = inject('migrationDatabaseUrl');

  it('applied every migration in the journal, once', async () => {
    const journal = JSON.parse(
      readFileSync(join(MIGRATIONS_FOLDER, 'meta/_journal.json'), 'utf8'),
    ) as { entries: unknown[] };

    await withClient(ownerUrl, async (client) => {
      const { rows } = await client.query<{ count: string }>(
        'select count(*) as count from drizzle.__drizzle_migrations',
      );
      expect(Number(rows[0]?.count)).toBe(journal.entries.length);
    });
  });

  it('is idempotent when run again', async () => {
    await runMigrations(ownerUrl);
    await withClient(ownerUrl, async (client) => {
      const { rows } = await client.query<{ count: string }>(
        'select count(*) as count from drizzle.__drizzle_migrations',
      );
      expect(Number(rows[0]?.count)).toBeGreaterThan(0);
    });
  });
});
