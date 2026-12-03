CREATE TABLE "attendance_days" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"company_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"local_date" date NOT NULL,
	"timezone" text NOT NULL,
	"expected" boolean NOT NULL,
	"schedule_id" uuid,
	"schedule_snapshot" jsonb,
	"holiday_id" uuid,
	"status" text NOT NULL,
	"first_in_at" timestamp with time zone,
	"last_out_at" timestamp with time zone,
	"presence_minutes" integer DEFAULT 0 NOT NULL,
	"worked_minutes" integer DEFAULT 0 NOT NULL,
	"late_minutes" integer DEFAULT 0 NOT NULL,
	"early_out_minutes" integer DEFAULT 0 NOT NULL,
	"short_minutes" integer DEFAULT 0 NOT NULL,
	"event_count" integer DEFAULT 0 NOT NULL,
	"flags" text[] DEFAULT '{}' NOT NULL,
	"computed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "attendance_days_company_id_id_key" UNIQUE("company_id","id"),
	CONSTRAINT "attendance_days_employee_date_key" UNIQUE("company_id","employee_id","local_date"),
	CONSTRAINT "attendance_days_status" CHECK ("attendance_days"."status" in ('pending', 'open', 'present', 'incomplete', 'absent', 'holiday', 'day_off', 'on_leave')),
	CONSTRAINT "attendance_days_timezone" CHECK ("attendance_days"."timezone" in ('Asia/Jakarta', 'Asia/Makassar', 'Asia/Jayapura')),
	CONSTRAINT "attendance_days_minutes" CHECK ("attendance_days"."presence_minutes" >= 0 and "attendance_days"."worked_minutes" >= 0 and "attendance_days"."late_minutes" >= 0 and "attendance_days"."early_out_minutes" >= 0 and "attendance_days"."short_minutes" >= 0 and "attendance_days"."event_count" >= 0),
	CONSTRAINT "attendance_days_flags" CHECK ("attendance_days"."flags" <@ '{outside_location,low_accuracy,no_location,offline}'::text[])
);
--> statement-breakpoint
ALTER TABLE "attendance_policies" ADD COLUMN "attendance_start_date" date DEFAULT current_date NOT NULL;--> statement-breakpoint
ALTER TABLE "attendance_days" ADD CONSTRAINT "attendance_days_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_days" ADD CONSTRAINT "attendance_days_holiday_id_holidays_id_fk" FOREIGN KEY ("holiday_id") REFERENCES "public"."holidays"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_days" ADD CONSTRAINT "attendance_days_employee_fk" FOREIGN KEY ("company_id","employee_id") REFERENCES "public"."employees"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_days" ADD CONSTRAINT "attendance_days_schedule_fk" FOREIGN KEY ("company_id","schedule_id") REFERENCES "public"."work_schedules"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "attendance_days_company_date_status_idx" ON "attendance_days" USING btree ("company_id","local_date","status");