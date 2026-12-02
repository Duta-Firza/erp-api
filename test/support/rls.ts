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
