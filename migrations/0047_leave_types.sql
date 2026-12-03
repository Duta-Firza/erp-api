CREATE TABLE "leave_policies" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"company_id" uuid NOT NULL,
	"leave_type_id" uuid NOT NULL,
	"counting" text DEFAULT 'working_days' NOT NULL,
	"tracks_balance" boolean DEFAULT false NOT NULL,
	"accrual_method" text DEFAULT 'none' NOT NULL,
	"entitlement_days" numeric(6, 2),
	"eligibility_months" integer DEFAULT 0 NOT NULL,
	"milestone_years" integer,
	"first_year_proration" boolean DEFAULT true NOT NULL,
	"carry_over_max_days" numeric(6, 2) DEFAULT 0,
	"carry_over_expiry_months" integer,
	"negative_limit_days" numeric(6, 2) DEFAULT 0 NOT NULL,
	"allow_half_day" boolean DEFAULT false NOT NULL,
	"min_notice_days" integer DEFAULT 0 NOT NULL,
	"max_backdate_days" integer DEFAULT 0 NOT NULL,
	"max_days_per_request" numeric(6, 2),
	"period_limit_days" numeric(6, 2),
	"period_limit_unit" text,
	"attachment_mode" text DEFAULT 'optional' NOT NULL,
	"attachment_required_from_days" integer,
	"eligible_employment_types" text[] DEFAULT '{permanent,contract,probation,intern,freelance}' NOT NULL,
	"eligible_gender" text DEFAULT 'any' NOT NULL,
	"self_service" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	CONSTRAINT "leave_policies_company_type_key" UNIQUE("company_id","leave_type_id"),
	CONSTRAINT "leave_policies_counting" CHECK ("leave_policies"."counting" in ('working_days', 'calendar_days')),
	CONSTRAINT "leave_policies_accrual_method" CHECK ("leave_policies"."accrual_method" in ('upfront', 'monthly', 'milestone', 'none')),
	CONSTRAINT "leave_policies_ranges" CHECK ("leave_policies"."eligibility_months" between 0 and 120 and "leave_policies"."negative_limit_days" between 0 and 30 and "leave_policies"."min_notice_days" between 0 and 90 and "leave_policies"."max_backdate_days" between 0 and 60),
	CONSTRAINT "leave_policies_period_limit_unit" CHECK ("leave_policies"."period_limit_unit" in ('month', 'leave_year', 'employment')),
	CONSTRAINT "leave_policies_attachment_mode" CHECK ("leave_policies"."attachment_mode" in ('none', 'optional', 'required')),
	CONSTRAINT "leave_policies_eligible_gender" CHECK ("leave_policies"."eligible_gender" in ('any', 'female', 'male')),
	CONSTRAINT "leave_policies_employment_types" CHECK (cardinality("leave_policies"."eligible_employment_types") > 0 and "leave_policies"."eligible_employment_types" <@ '{permanent,contract,probation,intern,freelance}'::text[])
);
--> statement-breakpoint
CREATE TABLE "leave_settings" (
	"company_id" uuid PRIMARY KEY NOT NULL,
	"leave_year_basis" text DEFAULT 'calendar' NOT NULL,
	"leave_start_date" date DEFAULT current_date NOT NULL,
	"expiry_warning_days" integer DEFAULT 30 NOT NULL,
	"cancellation_window_days" integer DEFAULT 30 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	CONSTRAINT "leave_settings_basis" CHECK ("leave_settings"."leave_year_basis" in ('calendar', 'anniversary')),
	CONSTRAINT "leave_settings_expiry_warning_days" CHECK ("leave_settings"."expiry_warning_days" between 0 and 90),
	CONSTRAINT "leave_settings_cancellation_window_days" CHECK ("leave_settings"."cancellation_window_days" between 0 and 90)
);
--> statement-breakpoint
CREATE TABLE "leave_types" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"company_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"category" text NOT NULL,
	"description" text,
	"color" text NOT NULL,
	"paid" boolean NOT NULL,
	"template_code" text,
	"reviewed_at" timestamp with time zone,
	"reviewed_by" uuid,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	CONSTRAINT "leave_types_company_id_id_key" UNIQUE("company_id","id"),
	CONSTRAINT "leave_types_company_code_key" UNIQUE("company_id","code"),
	CONSTRAINT "leave_types_code_format" CHECK ("leave_types"."code" ~ '^[A-Z0-9_]{1,30}$'),
	CONSTRAINT "leave_types_name_length" CHECK (char_length("leave_types"."name") between 2 and 80),
	CONSTRAINT "leave_types_category" CHECK ("leave_types"."category" in ('annual', 'sick', 'menstrual', 'maternity', 'miscarriage', 'paternity', 'special', 'long_rest', 'religious', 'other', 'unpaid')),
	CONSTRAINT "leave_types_description_length" CHECK (char_length("leave_types"."description") <= 500),
	CONSTRAINT "leave_types_color" CHECK ("leave_types"."color" in ('blue', 'green', 'amber', 'red', 'purple', 'teal', 'pink', 'gray')),
	CONSTRAINT "leave_types_reviewed" CHECK (("leave_types"."reviewed_at" is null) = ("leave_types"."reviewed_by" is null))
);
--> statement-breakpoint
ALTER TABLE "leave_policies" ADD CONSTRAINT "leave_policies_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_policies" ADD CONSTRAINT "leave_policies_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_policies" ADD CONSTRAINT "leave_policies_type_fk" FOREIGN KEY ("company_id","leave_type_id") REFERENCES "public"."leave_types"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_settings" ADD CONSTRAINT "leave_settings_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_settings" ADD CONSTRAINT "leave_settings_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_types" ADD CONSTRAINT "leave_types_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_types" ADD CONSTRAINT "leave_types_reviewed_by_users_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_types" ADD CONSTRAINT "leave_types_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_types" ADD CONSTRAINT "leave_types_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;