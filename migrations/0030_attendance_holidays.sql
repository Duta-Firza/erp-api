CREATE TABLE "holiday_exclusions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"company_id" uuid NOT NULL,
	"holiday_id" uuid NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	CONSTRAINT "holiday_exclusions_company_holiday_key" UNIQUE("company_id","holiday_id"),
	CONSTRAINT "holiday_exclusions_reason_length" CHECK (char_length("holiday_exclusions"."reason") between 1 and 200)
);
--> statement-breakpoint
CREATE TABLE "holidays" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"company_id" uuid,
	"date" date NOT NULL,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	CONSTRAINT "holidays_name_length" CHECK (char_length("holidays"."name") between 2 and 100),
	CONSTRAINT "holidays_type" CHECK ("holidays"."type" in ('national', 'collective_leave', 'company')),
	CONSTRAINT "holidays_type_by_calendar" CHECK (("holidays"."company_id" is null) = ("holidays"."type" in ('national', 'collective_leave')))
);
--> statement-breakpoint
ALTER TABLE "holiday_exclusions" ADD CONSTRAINT "holiday_exclusions_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "holiday_exclusions" ADD CONSTRAINT "holiday_exclusions_holiday_id_holidays_id_fk" FOREIGN KEY ("holiday_id") REFERENCES "public"."holidays"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "holiday_exclusions" ADD CONSTRAINT "holiday_exclusions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "holiday_exclusions" ADD CONSTRAINT "holiday_exclusions_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "holidays" ADD CONSTRAINT "holidays_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "holidays" ADD CONSTRAINT "holidays_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "holidays" ADD CONSTRAINT "holidays_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "holiday_exclusions_holiday_idx" ON "holiday_exclusions" USING btree ("holiday_id");--> statement-breakpoint
CREATE UNIQUE INDEX "holidays_calendar_date_name_key" ON "holidays" USING btree (coalesce("company_id", '00000000-0000-0000-0000-000000000000'::uuid),"date",lower("name")) WHERE "holidays"."archived_at" is null;--> statement-breakpoint
CREATE INDEX "holidays_company_date_idx" ON "holidays" USING btree ("company_id","date");