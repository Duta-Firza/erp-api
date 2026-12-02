-- ORG-07 / ADR 0009: company_settings is a tenant table keyed by company_id. Hand-written: drizzle-kit
-- does not manage RLS, policies, grants or data backfills.
--
-- 1. Backfill one row per existing company (Monday to Friday, the group's default locale). This runs
--    before RLS is enabled, because FORCE ROW LEVEL SECURITY also applies to the owner.
-- 2. tenant_isolation  ALL, the row of the company in app.company_id (tenant context).
-- 3. The row lives as long as its company (companies are never deleted): erp_app may not delete it.

INSERT INTO "company_settings" ("company_id", "default_locale")
SELECT c."id", g."default_locale"
FROM "companies" c
CROSS JOIN "group_settings" g
WHERE g."id" = 1
ON CONFLICT ("company_id") DO NOTHING;--> statement-breakpoint

ALTER TABLE "company_settings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "company_settings" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

CREATE POLICY tenant_isolation ON "company_settings"
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint

REVOKE DELETE ON "company_settings" FROM erp_app;
