-- PPL-01 / ADR 0009: employees and employee_positions are tenant tables. Hand-written: drizzle-kit
-- does not manage RLS, policies, grants, functions or triggers.
--   employees           tenant_isolation (ALL) and self_read (SELECT, the signed-in user's own
--                       employments in every company, read-only)
--   employee_positions  tenant_isolation (ALL)
-- Employment history is kept: erp_app may not delete rows of either table.

ALTER TABLE "employees" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "employees" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

CREATE POLICY tenant_isolation ON "employees"
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint

CREATE POLICY self_read ON "employees" FOR SELECT
  USING (user_id = NULLIF(current_setting('app.user_id', true), '')::uuid);--> statement-breakpoint

REVOKE DELETE ON "employees" FROM erp_app;--> statement-breakpoint

ALTER TABLE "employee_positions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "employee_positions" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

CREATE POLICY tenant_isolation ON "employee_positions"
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint

REVOKE DELETE ON "employee_positions" FROM erp_app;--> statement-breakpoint

-- users.active_employment_count follows the active employments of each user in every company. The
-- person-data edit rule (PPL-01: HR may edit a person's name and phone only while the account has
-- never signed in and has no other active employment) reads it, so one company's HR never reads
-- another company's employee rows. The trigger runs as the invoking role inside the same
-- transaction, and users has no RLS, so concurrent changes for one user serialize on its row.
CREATE FUNCTION people_track_active_employment() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = public
AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') AND OLD.status = 'active'
     AND (TG_OP = 'DELETE' OR NEW.status <> 'active' OR NEW.user_id <> OLD.user_id) THEN
    UPDATE users SET active_employment_count = active_employment_count - 1 WHERE id = OLD.user_id;
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.status = 'active'
     AND (TG_OP = 'INSERT' OR OLD.status <> 'active' OR NEW.user_id <> OLD.user_id) THEN
    UPDATE users SET active_employment_count = active_employment_count + 1 WHERE id = NEW.user_id;
  END IF;
  RETURN NULL;
END;
$$;--> statement-breakpoint

CREATE TRIGGER employees_track_active_employment
  AFTER INSERT OR UPDATE OF status, user_id OR DELETE ON "employees"
  FOR EACH ROW EXECUTE FUNCTION people_track_active_employment();
