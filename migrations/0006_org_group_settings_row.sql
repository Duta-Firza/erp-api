-- ORG-01: group_settings always has exactly one row. This migration inserts it with the defaults
-- ("Duta Firza Group", Asia/Jakarta, id). The CHECK (id = 1) and the primary key forbid a second row,
-- and the runtime role may only read and update it.
INSERT INTO "group_settings" ("id") VALUES (1) ON CONFLICT ("id") DO NOTHING;--> statement-breakpoint
REVOKE INSERT, DELETE ON "group_settings" FROM erp_app;
