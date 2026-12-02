-- PLT-01 / ADR 0009 amendment (2026-12-02): the group context may also insert audit entries for any
-- company, so group-admin actions on a company (such as editing its profile) can be audited under
-- that company and its Company Admins see them. Reads are unchanged. Hand-written: drizzle-kit does
-- not manage policies.
--   tenant_or_group_insert  INSERT, group-level rows (company_id IS NULL) from any context, rows of
--                           the current company (tenant context), or any row in the group context
-- Existing rows are not rewritten: older company profile events keep company_id NULL.

ALTER POLICY tenant_or_group_insert ON "audit_logs"
  WITH CHECK (company_id IS NULL
    OR company_id = NULLIF(current_setting('app.company_id', true), '')::uuid
    OR current_setting('app.scope', true) = 'group');
