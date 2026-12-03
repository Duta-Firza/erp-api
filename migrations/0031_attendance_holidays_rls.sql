-- ATT-01 / ADR 0009: holidays is a mixed table (the group calendar has company_id IS NULL), and
-- holiday_exclusions is a tenant table. Hand-written: drizzle-kit does not manage RLS, policies or
-- grants. Policy names follow the convention in test/support/rls.ts:
--   holidays
--     tenant_isolation        ALL, company rows of the company in app.company_id (tenant context)
--     shared_read             SELECT, the group calendar, readable from every context
--     tenant_or_group_insert  INSERT, company rows of the current company, or group rows in the
--                             group context only
--     shared_update           UPDATE, group rows in the group context only (edit, archive, restore)
--   holiday_exclusions
--     tenant_isolation        ALL
-- Holidays are archived, never deleted: erp_app may not delete them. Exclusions are deleted when a
-- company observes the group holiday again.

ALTER TABLE "holidays" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "holidays" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

CREATE POLICY tenant_isolation ON "holidays"
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint

CREATE POLICY shared_read ON "holidays" FOR SELECT
  USING (company_id IS NULL);--> statement-breakpoint

CREATE POLICY tenant_or_group_insert ON "holidays" FOR INSERT
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid
    OR (company_id IS NULL AND current_setting('app.scope', true) = 'group'));--> statement-breakpoint

CREATE POLICY shared_update ON "holidays" FOR UPDATE
  USING (company_id IS NULL AND current_setting('app.scope', true) = 'group')
  WITH CHECK (company_id IS NULL AND current_setting('app.scope', true) = 'group');--> statement-breakpoint

REVOKE DELETE ON "holidays" FROM erp_app;--> statement-breakpoint

ALTER TABLE "holiday_exclusions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "holiday_exclusions" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

CREATE POLICY tenant_isolation ON "holiday_exclusions"
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);
