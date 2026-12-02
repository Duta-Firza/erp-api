-- PLT-02 / ADR 0009: files is a mixed platform table (shared images have company_id IS NULL).
-- Hand-written: drizzle-kit does not manage RLS, policies or grants. Policy names follow the
-- convention in test/support/rls.ts:
--   tenant_isolation        ALL, company rows of the company in app.company_id (tenant context)
--   shared_read             SELECT, shared rows (group logo, avatars): non-sensitive identity images
--   tenant_or_group_insert  INSERT, shared rows from any context, rows of the current company, or
--                           any row in the group context
--   shared_update           UPDATE, shared rows by their owner (app.user_id) or in the group context
--                           (soft delete and purge)
-- Rows are never deleted: erp_app may not delete them.

ALTER TABLE "files" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "files" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

CREATE POLICY tenant_isolation ON "files"
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint

CREATE POLICY shared_read ON "files" FOR SELECT
  USING (company_id IS NULL);--> statement-breakpoint

CREATE POLICY tenant_or_group_insert ON "files" FOR INSERT
  WITH CHECK (company_id IS NULL
    OR company_id = NULLIF(current_setting('app.company_id', true), '')::uuid
    OR current_setting('app.scope', true) = 'group');--> statement-breakpoint

CREATE POLICY shared_update ON "files" FOR UPDATE
  USING (company_id IS NULL
    AND (owner_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid
      OR current_setting('app.scope', true) = 'group'))
  WITH CHECK (company_id IS NULL
    AND (owner_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid
      OR current_setting('app.scope', true) = 'group'));--> statement-breakpoint

REVOKE DELETE ON "files" FROM erp_app;
