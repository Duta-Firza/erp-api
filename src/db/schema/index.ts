// Drizzle schema barrel. Every table module under src/db/schema/ is re-exported from here, so
// drizzle-kit (see drizzle.config.ts) and the typed `Database` see the whole schema.
export * from './approvals';
export * from './attendance';
export * from './columns';
export * from './iam';
export * from './leave';
export * from './org';
export * from './people';
export * from './platform';
