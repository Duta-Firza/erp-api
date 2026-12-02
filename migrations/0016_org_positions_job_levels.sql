CREATE TABLE "job_levels" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"company_id" uuid NOT NULL,
	"name" text NOT NULL,
	"rank" smallint NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	CONSTRAINT "job_levels_company_id_id_key" UNIQUE("company_id","id"),
	CONSTRAINT "job_levels_name_length" CHECK (char_length("job_levels"."name") between 2 and 100),
	CONSTRAINT "job_levels_rank" CHECK ("job_levels"."rank" between 1 and 99)
);
--> statement-breakpoint
CREATE TABLE "positions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"company_id" uuid NOT NULL,
	"title" text NOT NULL,
	"code" text NOT NULL,
	"department_id" uuid,
	"job_level_id" uuid,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	CONSTRAINT "positions_company_id_id_key" UNIQUE("company_id","id"),
	CONSTRAINT "positions_company_code_key" UNIQUE("company_id","code"),
	CONSTRAINT "positions_title_length" CHECK (char_length("positions"."title") between 2 and 100),
	CONSTRAINT "positions_code_format" CHECK ("positions"."code" ~ '^[A-Z0-9-]{2,20}$')
);
--> statement-breakpoint
ALTER TABLE "job_levels" ADD CONSTRAINT "job_levels_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_levels" ADD CONSTRAINT "job_levels_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_levels" ADD CONSTRAINT "job_levels_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "positions" ADD CONSTRAINT "positions_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "positions" ADD CONSTRAINT "positions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "positions" ADD CONSTRAINT "positions_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "positions" ADD CONSTRAINT "positions_department_fk" FOREIGN KEY ("company_id","department_id") REFERENCES "public"."departments"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "positions" ADD CONSTRAINT "positions_job_level_fk" FOREIGN KEY ("company_id","job_level_id") REFERENCES "public"."job_levels"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "job_levels_company_name_key" ON "job_levels" USING btree ("company_id",lower("name"));--> statement-breakpoint
CREATE INDEX "job_levels_company_rank_idx" ON "job_levels" USING btree ("company_id","rank");--> statement-breakpoint
CREATE INDEX "positions_company_title_idx" ON "positions" USING btree ("company_id","title","id");--> statement-breakpoint
CREATE INDEX "positions_company_department_idx" ON "positions" USING btree ("company_id","department_id");--> statement-breakpoint
CREATE INDEX "positions_company_job_level_idx" ON "positions" USING btree ("company_id","job_level_id");