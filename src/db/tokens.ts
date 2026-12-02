/** The runtime `pg` pool. It connects as the runtime role (erp_app), never as the owner. */
export const PG_POOL = Symbol('PG_POOL');
/** The Drizzle database bound to {@link PG_POOL}. Prefer `DbContext`, which knows the transaction. */
export const DATABASE = Symbol('DATABASE');
