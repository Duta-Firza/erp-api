import { describe, expect, inject, it } from 'vitest';
import { withClient } from '../support/pg';
import { findPolicyConventionViolations, findTenantTablesWithoutForcedRls } from '../support/rls';

/**
 * Global guard from the superproject's testing.md and ADR 0009: every table in `public` with a
 * `company_id` column must have Row-Level Security enabled and forced, and every policy must follow
 * the naming convention in `test/support/rls.ts`.
 */
describe('RLS guard', () => {
  const ownerUrl = inject('migrationDatabaseUrl');

  it('finds no tenant table without enabled and forced RLS', async () => {
    await withClient(ownerUrl, async (client) => {
      expect(await findTenantTablesWithoutForcedRls(client)).toEqual([]);
    });
  });

  it('finds no policy that breaks the naming convention', async () => {
    await withClient(ownerUrl, async (client) => {
      expect(await findPolicyConventionViolations(client)).toEqual([]);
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

  it('detects policies that break the convention (self-check, rolled back)', async () => {
    await withClient(ownerUrl, async (client) => {
      await client.query('begin');
      try {
        await client.query(`
          create table public.rls_policy_probe (
            id int primary key, company_id uuid not null, user_id uuid not null);
          alter table public.rls_policy_probe enable row level security;
          alter table public.rls_policy_probe force row level security;
        `);
        expect(await findPolicyConventionViolations(client)).toEqual([
          'rls_policy_probe: RLS is enabled but the table has no policy',
        ]);

        await client.query(`
          create policy tenant_isolation on public.rls_policy_probe
            using (company_id = nullif(current_setting('app.company_id', true), '')::uuid)
            with check (company_id = nullif(current_setting('app.company_id', true), '')::uuid);
          create policy self_read on public.rls_policy_probe for select
            using (user_id = nullif(current_setting('app.user_id', true), '')::uuid);
        `);
        expect(await findPolicyConventionViolations(client)).toEqual([]);

        await client.query(`
          create policy allow_all on public.rls_policy_probe using (true);
          create policy group_read on public.rls_policy_probe for select
            using (current_setting('app.scope', true) = 'group');
          create policy tenant_read on public.rls_policy_probe for all
            using (company_id = nullif(current_setting('app.user_id', true), '')::uuid);
        `);
        expect(await findPolicyConventionViolations(client)).toEqual([
          'rls_policy_probe.allow_all: unknown policy name',
          'rls_policy_probe.group_read: only for mixed platform tables (nullable company_id)',
          'rls_policy_probe.tenant_read: must be FOR SELECT, is FOR ALL',
          "rls_policy_probe.tenant_read: must read current_setting('app.company_id')",
        ]);

        await client.query(`
          drop policy allow_all on public.rls_policy_probe;
          drop policy group_read on public.rls_policy_probe;
          drop policy tenant_read on public.rls_policy_probe;
          create policy shared_read on public.rls_policy_probe for select using (true);
          create policy shared_update on public.rls_policy_probe for update
            using (company_id is null) with check (company_id is null);
        `);
        expect(await findPolicyConventionViolations(client)).toEqual([
          'rls_policy_probe.shared_read: must contain company_id IS NULL',
          'rls_policy_probe.shared_read: only for mixed platform tables (nullable company_id)',
          "rls_policy_probe.shared_update: must read current_setting('app.user_id')",
          "rls_policy_probe.shared_update: must read current_setting('app.scope')",
          'rls_policy_probe.shared_update: only for mixed platform tables (nullable company_id)',
        ]);
      } finally {
        await client.query('rollback');
      }
    });
  });
});
