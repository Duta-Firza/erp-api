CREATE TABLE "employee_schedules" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"company_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"schedule_id" uuid NOT NULL,
	"effective_from" date NOT NULL,
	"effective_to" date,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	CONSTRAINT "employee_schedules_company_id_id_key" UNIQUE("company_id","id"),
	CONSTRAINT "employee_schedules_dates" CHECK ("employee_schedules"."effective_to" is null or "employee_schedules"."effective_to" >= "employee_schedules"."effective_from")
);
--> statement-breakpoint
CREATE TABLE "work_schedules" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"company_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"days" jsonb NOT NULL,
	"break_minutes" integer DEFAULT 0 NOT NULL,
	"late_grace_minutes" integer DEFAULT 0 NOT NULL,
	"early_out_grace_minutes" integer DEFAULT 0 NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	CONSTRAINT "work_schedules_company_id_id_key" UNIQUE("company_id","id"),
	CONSTRAINT "work_schedules_company_code_key" UNIQUE("company_id","code"),
	CONSTRAINT "work_schedules_code_format" CHECK ("work_schedules"."code" ~ '^[A-Z0-9-]{1,20}$'),
	CONSTRAINT "work_schedules_name_length" CHECK (char_length("work_schedules"."name") between 2 and 80),
	CONSTRAINT "work_schedules_type" CHECK ("work_schedules"."type" in ('fixed', 'flexible')),
	CONSTRAINT "work_schedules_days" CHECK (jsonb_typeof("work_schedules"."days") = 'object'),
	CONSTRAINT "work_schedules_break_minutes" CHECK ("work_schedules"."break_minutes" between 0 and 240),
	CONSTRAINT "work_schedules_late_grace_minutes" CHECK ("work_schedules"."late_grace_minutes" between 0 and 120),
	CONSTRAINT "work_schedules_early_out_grace_minutes" CHECK ("work_schedules"."early_out_grace_minutes" between 0 and 120),
	CONSTRAINT "work_schedules_default_active" CHECK (not ("work_schedules"."is_default" and "work_schedules"."archived_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "employee_schedules" ADD CONSTRAINT "employee_schedules_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_schedules" ADD CONSTRAINT "employee_schedules_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_schedules" ADD CONSTRAINT "employee_schedules_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_schedules" ADD CONSTRAINT "employee_schedules_employee_fk" FOREIGN KEY ("company_id","employee_id") REFERENCES "public"."employees"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_schedules" ADD CONSTRAINT "employee_schedules_schedule_fk" FOREIGN KEY ("company_id","schedule_id") REFERENCES "public"."work_schedules"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_schedules" ADD CONSTRAINT "work_schedules_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_schedules" ADD CONSTRAINT "work_schedules_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_schedules" ADD CONSTRAINT "work_schedules_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "employee_schedules_company_employee_idx" ON "employee_schedules" USING btree ("company_id","employee_id","effective_from");--> statement-breakpoint
CREATE INDEX "employee_schedules_company_schedule_idx" ON "employee_schedules" USING btree ("company_id","schedule_id");--> statement-breakpoint
CREATE UNIQUE INDEX "work_schedules_company_default_key" ON "work_schedules" USING btree ("company_id") WHERE "work_schedules"."is_default";