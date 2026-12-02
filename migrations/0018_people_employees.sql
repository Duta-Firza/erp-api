CREATE TABLE "employee_positions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"company_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"position_id" uuid NOT NULL,
	"is_primary" boolean DEFAULT false NOT NULL,
	"start_date" date NOT NULL,
	"end_date" date,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	CONSTRAINT "employee_positions_company_id_id_key" UNIQUE("company_id","id"),
	CONSTRAINT "employee_positions_dates" CHECK ("employee_positions"."end_date" is null or "employee_positions"."end_date" >= "employee_positions"."start_date")
);
--> statement-breakpoint
CREATE TABLE "employees" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"company_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"employee_no" text NOT NULL,
	"employment_type" text NOT NULL,
	"work_arrangement" text NOT NULL,
	"department_id" uuid,
	"manager_employee_id" uuid,
	"work_location_id" uuid,
	"join_date" date NOT NULL,
	"contract_end_date" date,
	"end_date" date,
	"end_reason" text,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	CONSTRAINT "employees_company_id_id_key" UNIQUE("company_id","id"),
	CONSTRAINT "employees_employee_no_length" CHECK (char_length("employees"."employee_no") between 1 and 30),
	CONSTRAINT "employees_employment_type" CHECK ("employees"."employment_type" in ('permanent', 'contract', 'probation', 'intern', 'freelance')),
	CONSTRAINT "employees_work_arrangement" CHECK ("employees"."work_arrangement" in ('office', 'remote', 'hybrid', 'field')),
	CONSTRAINT "employees_end_reason" CHECK ("employees"."end_reason" in ('resigned', 'terminated', 'contract_ended', 'retired', 'other')),
	CONSTRAINT "employees_status" CHECK ("employees"."status" in ('active', 'ended')),
	CONSTRAINT "employees_not_own_manager" CHECK ("employees"."manager_employee_id" <> "employees"."id"),
	CONSTRAINT "employees_contract_end_date" CHECK ("employees"."contract_end_date" is null or ("employees"."employment_type" in ('contract', 'probation', 'intern') and "employees"."contract_end_date" >= "employees"."join_date")),
	CONSTRAINT "employees_end_date" CHECK ("employees"."end_date" is null or "employees"."end_date" >= "employees"."join_date"),
	CONSTRAINT "employees_end_consistency" CHECK (("employees"."end_date" is null) = ("employees"."end_reason" is null)),
	CONSTRAINT "employees_ended_has_end_date" CHECK ("employees"."status" <> 'ended' or "employees"."end_date" is not null)
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "active_employment_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "departments" ADD COLUMN "head_employee_id" uuid;--> statement-breakpoint
ALTER TABLE "employee_positions" ADD CONSTRAINT "employee_positions_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_positions" ADD CONSTRAINT "employee_positions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_positions" ADD CONSTRAINT "employee_positions_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_positions" ADD CONSTRAINT "employee_positions_employee_fk" FOREIGN KEY ("company_id","employee_id") REFERENCES "public"."employees"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_positions" ADD CONSTRAINT "employee_positions_position_fk" FOREIGN KEY ("company_id","position_id") REFERENCES "public"."positions"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employees" ADD CONSTRAINT "employees_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employees" ADD CONSTRAINT "employees_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employees" ADD CONSTRAINT "employees_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employees" ADD CONSTRAINT "employees_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employees" ADD CONSTRAINT "employees_department_fk" FOREIGN KEY ("company_id","department_id") REFERENCES "public"."departments"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employees" ADD CONSTRAINT "employees_manager_fk" FOREIGN KEY ("company_id","manager_employee_id") REFERENCES "public"."employees"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employees" ADD CONSTRAINT "employees_work_location_fk" FOREIGN KEY ("company_id","work_location_id") REFERENCES "public"."work_locations"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "employee_positions_open_primary_key" ON "employee_positions" USING btree ("employee_id") WHERE "employee_positions"."is_primary" and "employee_positions"."end_date" is null;--> statement-breakpoint
CREATE INDEX "employee_positions_company_employee_idx" ON "employee_positions" USING btree ("company_id","employee_id");--> statement-breakpoint
CREATE INDEX "employee_positions_company_position_idx" ON "employee_positions" USING btree ("company_id","position_id");--> statement-breakpoint
CREATE UNIQUE INDEX "employees_company_user_active_key" ON "employees" USING btree ("company_id","user_id") WHERE "employees"."status" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "employees_company_employee_no_active_key" ON "employees" USING btree ("company_id","employee_no") WHERE "employees"."status" = 'active';--> statement-breakpoint
CREATE INDEX "employees_user_id_idx" ON "employees" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "employees_company_status_idx" ON "employees" USING btree ("company_id","status");--> statement-breakpoint
CREATE INDEX "employees_company_department_idx" ON "employees" USING btree ("company_id","department_id");--> statement-breakpoint
CREATE INDEX "employees_company_manager_idx" ON "employees" USING btree ("company_id","manager_employee_id");--> statement-breakpoint
CREATE INDEX "employees_company_work_location_idx" ON "employees" USING btree ("company_id","work_location_id");--> statement-breakpoint
ALTER TABLE "departments" ADD CONSTRAINT "departments_head_employee_fk" FOREIGN KEY ("company_id","head_employee_id") REFERENCES "public"."employees"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "departments_company_head_idx" ON "departments" USING btree ("company_id","head_employee_id");--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_active_employment_count" CHECK ("users"."active_employment_count" >= 0);