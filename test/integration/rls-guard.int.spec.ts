import { describe, expect, inject, it } from 'vitest';
import { withClient } from '../support/pg';
import { findTenantTablesWithoutForcedRls } from '../support/rls';

/**
 * Global guard from the superproject's testing.md: every table in `public` with a `company_id`
 * column must have Row-Level Security enabled and forced. It passes trivially until the first
 * tenant table exists, then protects every migration after that.
 */
describe('RLS guard', () => {
  const ownerUrl = inject('migrationDatabaseUrl');

  it('finds no tenant table without enabled and forced RLS', async () => {
    await withClient(ownerUrl, async (client) => {
      expect(await findTenantTablesWithoutForcedRls(client)).toEqual([]);
    });
  });

  it('detects a tenant table that lacks forced RLS (self-check, rolled back)', async () => {
    await withClient(ownerUrl, async (client) => {
      await client.query('begin');
      try {
        await client.query(
          'create table public.rls_guard_probe (id int primary key, company_id uuid not null)',
        );
        expect(await findTenantTablesWithoutForcedRls(client)).toEqual(['rls_guard_probe']);

        await client.query('alter table public.rls_guard_probe enable row level security');
        expect(await findTenantTablesWithoutForcedRls(client)).toEqual(['rls_guard_probe']);

        await client.query('alter table public.rls_guard_probe force row level security');
        expect(await findTenantTablesWithoutForcedRls(client)).toEqual([]);
      } finally {
        await client.query('rollback');
      }
    });
  });
});
