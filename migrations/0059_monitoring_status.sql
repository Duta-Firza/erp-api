-- OPS-04: "Status sistem" shows the latest applied migration, read as the runtime role. erp_app may
-- read the migration history and nothing else in the drizzle schema. Hand-written.
GRANT USAGE ON SCHEMA drizzle TO erp_app;--> statement-breakpoint
GRANT SELECT ON drizzle.__drizzle_migrations TO erp_app;
