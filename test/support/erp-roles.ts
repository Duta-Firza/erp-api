import { Client } from 'pg';

export interface ErpRoleSettings {
  readonly database: string;
  readonly ownerPassword: string;
  readonly appPassword: string;
}

/**
 * Creates the ERP database and its two roles exactly like the superproject's
 * `infra/postgres/init/10-erp-roles.sh`, which CI cannot see. Keep the two in sync: if the init
 * script changes, change this function in the same way.
 *
 *   erp_owner  owns the database and the schema, and runs migrations
 *   erp_app    the runtime role: no superuser, no BYPASSRLS, owns nothing, so RLS always applies
 */
export async function createErpRoles(
  superuserUrl: string,
  settings: ErpRoleSettings,
): Promise<void> {
  const admin = new Client({ connectionString: superuserUrl });
  await admin.connect();
  const db = admin.escapeIdentifier(settings.database);
  try {
    await admin.query(
      `CREATE ROLE erp_owner LOGIN PASSWORD ${admin.escapeLiteral(settings.ownerPassword)}
         NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`,
    );
    await admin.query(
      `CREATE ROLE erp_app LOGIN PASSWORD ${admin.escapeLiteral(settings.appPassword)}
         NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`,
    );
    await admin.query(`CREATE DATABASE ${db} OWNER erp_owner`);
    await admin.query(`REVOKE ALL ON DATABASE ${db} FROM PUBLIC`);
    await admin.query(`GRANT CONNECT, TEMPORARY ON DATABASE ${db} TO erp_app`);
  } finally {
    await admin.end();
  }

  const url = new URL(superuserUrl);
  url.pathname = `/${settings.database}`;
  const erp = new Client({ connectionString: url.toString() });
  await erp.connect();
  try {
    await erp.query(`
      ALTER SCHEMA public OWNER TO erp_owner;
      REVOKE ALL ON SCHEMA public FROM PUBLIC;
      GRANT USAGE ON SCHEMA public TO erp_app;

      ALTER DEFAULT PRIVILEGES FOR ROLE erp_owner IN SCHEMA public
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO erp_app;
      ALTER DEFAULT PRIVILEGES FOR ROLE erp_owner IN SCHEMA public
        GRANT USAGE, SELECT ON SEQUENCES TO erp_app;
      ALTER DEFAULT PRIVILEGES FOR ROLE erp_owner IN SCHEMA public
        GRANT EXECUTE ON FUNCTIONS TO erp_app;
    `);
  } finally {
    await erp.end();
  }
}
