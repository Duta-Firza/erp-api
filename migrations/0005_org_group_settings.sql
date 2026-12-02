CREATE TABLE "group_settings" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"name" text DEFAULT 'Duta Firza Group' NOT NULL,
	"logo_file_id" uuid,
	"default_timezone" text DEFAULT 'Asia/Jakarta' NOT NULL,
	"default_locale" text DEFAULT 'id' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	CONSTRAINT "group_settings_singleton" CHECK ("group_settings"."id" = 1),
	CONSTRAINT "group_settings_name_length" CHECK (char_length("group_settings"."name") between 2 and 100),
	CONSTRAINT "group_settings_default_timezone" CHECK ("group_settings"."default_timezone" in ('Asia/Jakarta', 'Asia/Makassar', 'Asia/Jayapura')),
	CONSTRAINT "group_settings_default_locale" CHECK ("group_settings"."default_locale" in ('id', 'en'))
);
--> statement-breakpoint
ALTER TABLE "group_settings" ADD CONSTRAINT "group_settings_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;