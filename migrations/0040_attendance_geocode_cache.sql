CREATE TABLE "geocode_cache" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"company_id" uuid NOT NULL,
	"lat_key" numeric(7, 4) NOT NULL,
	"lng_key" numeric(7, 4) NOT NULL,
	"address" text,
	"provider" text NOT NULL,
	"resolved_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "geocode_cache_company_key" UNIQUE("company_id","lat_key","lng_key"),
	CONSTRAINT "geocode_cache_lat_key" CHECK ("geocode_cache"."lat_key" between -90 and 90),
	CONSTRAINT "geocode_cache_lng_key" CHECK ("geocode_cache"."lng_key" between -180 and 180),
	CONSTRAINT "geocode_cache_provider" CHECK ("geocode_cache"."provider" in ('geoapify', 'nominatim'))
);
--> statement-breakpoint
ALTER TABLE "geocode_cache" ADD CONSTRAINT "geocode_cache_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "geocode_cache_company_resolved_idx" ON "geocode_cache" USING btree ("company_id","resolved_at");