CREATE TABLE "work_locations" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"company_id" uuid NOT NULL,
	"name" text NOT NULL,
	"code" text NOT NULL,
	"address" text,
	"latitude" numeric(9, 6) NOT NULL,
	"longitude" numeric(9, 6) NOT NULL,
	"radius_m" integer DEFAULT 100 NOT NULL,
	"timezone" text NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	CONSTRAINT "work_locations_company_id_id_key" UNIQUE("company_id","id"),
	CONSTRAINT "work_locations_company_code_key" UNIQUE("company_id","code"),
	CONSTRAINT "work_locations_name_length" CHECK (char_length("work_locations"."name") between 2 and 100),
	CONSTRAINT "work_locations_code_format" CHECK ("work_locations"."code" ~ '^[A-Z0-9-]{2,20}$'),
	CONSTRAINT "work_locations_address_length" CHECK (char_length("work_locations"."address") <= 500),
	CONSTRAINT "work_locations_latitude" CHECK ("work_locations"."latitude" between -90 and 90),
	CONSTRAINT "work_locations_longitude" CHECK ("work_locations"."longitude" between -180 and 180),
	CONSTRAINT "work_locations_radius" CHECK ("work_locations"."radius_m" between 25 and 2000),
	CONSTRAINT "work_locations_timezone" CHECK ("work_locations"."timezone" in ('Asia/Jakarta', 'Asia/Makassar', 'Asia/Jayapura'))
);
--> statement-breakpoint
ALTER TABLE "work_locations" ADD CONSTRAINT "work_locations_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_locations" ADD CONSTRAINT "work_locations_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_locations" ADD CONSTRAINT "work_locations_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "work_locations_company_name_idx" ON "work_locations" USING btree ("company_id","name","id");