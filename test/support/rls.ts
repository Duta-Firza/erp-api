import type { ClientBase } from 'pg';

/**
 * Tables in `public` that have a `company_id` column but do not have Row-Level Security both
 * enabled and forced. Every tenant table must have both (superproject: multi-tenancy.md).
 */
export async function findTenantTablesWithoutForcedRls(client: ClientBase): Promise<string[]> {
  const result = await client.query<{ table_name: string }>(`
    select c.relname as table_name
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    join pg_attribute a on a.attrelid = c.oid
    where n.nspname = 'public'
      and c.relkind in ('r', 'p')
      and a.attname = 'company_id'
      and not a.attisdropped
      and not (c.relrowsecurity and c.relforcerowsecurity)
    order by c.relname
  `);
  return result.rows.map((row) => row.table_name);
}

/**
 * The RLS policy naming convention (ADR 0009, PLT-02). Every policy in `public` has one of these
 * names, and the name fixes its command, the settings its expressions read, the text they must
 * contain, and the kind of table it may sit on:
 *
 * | Name                     | Command | Reads                       | Table                                  |
 * |--------------------------|---------|-----------------------------|----------------------------------------|
 * | `tenant_isolation`       | ALL     | `app.company_id`            | any table with `company_id`            |
 * | `tenant_read`            | SELECT  | `app.company_id`            | any table with `company_id`            |
 * | `self_read`              | SELECT  | `app.user_id`               | a table with `company_id` and a user   |
 * | `group_read`             | SELECT  | `app.scope`                 | mixed table (`company_id` nullable)    |
 * | `tenant_or_group_insert` | INSERT  | `app.company_id`            | mixed table (`company_id` nullable)    |
 * | `shared_read`            | SELECT  | nothing: `company_id IS NULL` only | mixed table                     |
 * | `shared_update`          | UPDATE  | `app.scope`, `company_id IS NULL` | mixed table                   |
 * | `self_update`            | UPDATE  | `app.user_id`               | a table with `company_id` and `user_id`|
 * | `group_purge`            | DELETE  | `app.scope`                 | mixed table                            |
 *
 * `shared_update` limits writes to shared rows in the group context; `files` also lets the owner
 * (`app.user_id`) update their own shared rows, while the group calendar of `holidays` (ATT-01) is
 * written in the group context only. Business tables never get a group or shared policy: their
 * `company_id` is NOT NULL. `self_update` and `group_purge` (PLT-04) let a person mark their own
 * notifications read and the retention job delete old ones. "A user" is a `user_id` column, or the
 * `owner_user_id` of `files`, whose uploader reads their own feedback screenshots (OPS-06).
 */
export const POLICY_CONVENTION: Readonly<
  Record<
    string,
    {
      command: string;
      settings: readonly string[];
      /** Text every expression must contain, for policies that read no setting. */
      requires?: string;
      table: 'tenant' | 'any' | 'mixed';
      needsUserId?: true;
    }
  >
> = {
  tenant_isolation: { command: 'ALL', settings: ['app.company_id'], table: 'any' },
  tenant_read: { command: 'SELECT', settings: ['app.company_id'], table: 'any' },
  self_read: { command: 'SELECT', settings: ['app.user_id'], table: 'any', needsUserId: true },
  group_read: { command: 'SELECT', settings: ['app.scope'], table: 'mixed' },
  tenant_or_group_insert: { command: 'INSERT', settings: ['app.company_id'], table: 'mixed' },
  shared_read: {
    command: 'SELECT',
    settings: [],
    requires: 'company_id IS NULL',
    table: 'mixed',
  },
  shared_update: {
    command: 'UPDATE',
    settings: ['app.scope'],
    requires: 'company_id IS NULL',
    table: 'mixed',
  },
  self_update: { command: 'UPDATE', settings: ['app.user_id'], table: 'any', needsUserId: true },
  group_purge: { command: 'DELETE', settings: ['app.scope'], table: 'mixed' },
};

interface PolicyRow {
  table_name: string;
  policy_name: string;
  command: string;
  permissive: string;
  roles: string[];
  qual: string | null;
  with_check: string | null;
  company_id_not_null: boolean | null;
  has_user_id: boolean;
}

/**
 * Every way the policies in `public` break {@link POLICY_CONVENTION}, plus tables with RLS enabled
 * but no policy at all. An empty list means the schema follows the convention.
 */
export async function findPolicyConventionViolations(client: ClientBase): Promise<string[]> {
  const { rows } = await client.query<PolicyRow>(`
    select p.tablename as table_name,
           p.policyname as policy_name,
           p.cmd as command,
           p.permissive,
           p.roles::text[] as roles,
           p.qual,
           p.with_check,
           (select a.attnotnull from pg_attribute a
             where a.attrelid = format('public.%I', p.tablename)::regclass
               and a.attname = 'company_id' and not a.attisdropped) as company_id_not_null,
           exists (select 1 from pg_attribute a
             where a.attrelid = format('public.%I', p.tablename)::regclass
               and a.attname in ('user_id', 'owner_user_id') and not a.attisdropped) as has_user_id
    from pg_policies p
    where p.schemaname = 'public'
    order by p.tablename, p.policyname
  `);

  const violations: string[] = [];
  for (const row of rows) {
    const where = `${row.table_name}.${row.policy_name}`;
    const rule = POLICY_CONVENTION[row.policy_name];
    if (rule === undefined) {
      violations.push(`${where}: unknown policy name`);
      continue;
    }
    if (row.command !== rule.command) {
      violations.push(`${where}: must be FOR ${rule.command}, is FOR ${row.command}`);
    }
    if (row.permissive !== 'PERMISSIVE') {
      violations.push(`${where}: must be PERMISSIVE`);
    }
    if (row.roles.length !== 1 || row.roles[0] !== 'public') {
      violations.push(`${where}: must apply to PUBLIC`);
    }
    const expressions =
      rule.command === 'INSERT'
        ? [row.with_check]
        : rule.command === 'ALL' || rule.command === 'UPDATE'
          ? [row.qual, row.with_check]
          : [row.qual];
    for (const setting of rule.settings) {
      if (!expressions.every((expression) => expression?.includes(`'${setting}'`))) {
        violations.push(`${where}: must read current_setting('${setting}')`);
      }
    }
    if (rule.settings.length === 0 && expressions.some((e) => e?.includes('current_setting'))) {
      violations.push(`${where}: must not read a setting`);
    }
    const required = rule.requires;
    if (required !== undefined && !expressions.every((e) => e?.includes(required))) {
      violations.push(`${where}: must contain ${required}`);
    }
    if (row.company_id_not_null === null) {
      violations.push(`${where}: table has no company_id`);
    } else if (rule.table === 'tenant' && !row.company_id_not_null) {
      violations.push(`${where}: only for tenant tables (company_id NOT NULL)`);
    } else if (rule.table === 'mixed' && row.company_id_not_null) {
      violations.push(`${where}: only for mixed platform tables (nullable company_id)`);
    }
    if (rule.needsUserId && !row.has_user_id) {
      violations.push(`${where}: table has no user_id`);
    }
  }

  const unprotected = await client.query<{ table_name: string }>(`
    select c.relname as table_name
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'p') and c.relrowsecurity
      and not exists (select 1 from pg_policy p where p.polrelid = c.oid)
    order by c.relname
  `);
  for (const row of unprotected.rows) {
    violations.push(`${row.table_name}: RLS is enabled but the table has no policy`);
  }
  return violations;
}
