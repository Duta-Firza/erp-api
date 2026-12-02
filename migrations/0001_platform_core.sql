CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"email" "citext" NOT NULL,
	"password_hash" text,
	"full_name" text NOT NULL,
	"phone" text,
	"avatar_file_id" uuid,
	"locale" text DEFAULT 'id' NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"last_login_at" timestamp with time zone,
	"password_changed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_email_unique" UNIQUE("email"),
	CONSTRAINT "users_email_trimmed" CHECK ("users"."email" = btrim("users"."email") and "users"."email" like '_%@_%'),
	CONSTRAINT "users_full_name_length" CHECK (char_length("users"."full_name") between 2 and 120),
	CONSTRAINT "users_phone_e164" CHECK ("users"."phone" ~ '^\+[1-9][0-9]{6,14}$'),
	CONSTRAINT "users_locale" CHECK ("users"."locale" in ('id', 'en')),
	CONSTRAINT "users_status" CHECK ("users"."status" in ('active', 'disabled'))
);
--> statement-breakpoint
CREATE TABLE "companies" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"code" text NOT NULL,
	"legal_name" text NOT NULL,
	"display_name" text NOT NULL,
	"parent_company_id" uuid,
	"logo_file_id" uuid,
	"brand_color" text,
	"default_timezone" text NOT NULL,
	"address" text,
	"tax_id" text,
	"status" text DEFAULT 'active' NOT NULL,
	"archived_at" timestamp with time zone,
	"archived_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	CONSTRAINT "companies_code_unique" UNIQUE("code"),
	CONSTRAINT "companies_code_format" CHECK ("companies"."code" ~ '^[A-Z][A-Z0-9]{1,9}$'),
	CONSTRAINT "companies_legal_name_length" CHECK (char_length("companies"."legal_name") between 2 and 200),
	CONSTRAINT "companies_display_name_length" CHECK (char_length("companies"."display_name") between 2 and 60),
	CONSTRAINT "companies_not_own_parent" CHECK ("companies"."parent_company_id" <> "companies"."id"),
	CONSTRAINT "companies_brand_color_format" CHECK ("companies"."brand_color" ~ '^#[0-9A-F]{6}$'),
	CONSTRAINT "companies_default_timezone" CHECK ("companies"."default_timezone" in ('Asia/Jakarta', 'Asia/Makassar', 'Asia/Jayapura')),
	CONSTRAINT "companies_address_length" CHECK (char_length("companies"."address") <= 500),
	CONSTRAINT "companies_tax_id_format" CHECK ("companies"."tax_id" ~ '^[0-9]{15,16}$'),
	CONSTRAINT "companies_status" CHECK ("companies"."status" in ('active', 'archived')),
	CONSTRAINT "companies_archived_consistency" CHECK (("companies"."status" = 'archived') = ("companies"."archived_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "audit_logs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor_type" text NOT NULL,
	"actor_user_id" uuid,
	"company_id" uuid,
	"entity_type" text NOT NULL,
	"entity_id" text,
	"action" text NOT NULL,
	"changes" jsonb,
	"metadata" jsonb,
	"request_id" text,
	"ip" "inet",
	"user_agent" text,
	CONSTRAINT "audit_logs_actor_type" CHECK ("audit_logs"."actor_type" in ('user', 'system', 'cli')),
	CONSTRAINT "audit_logs_user_actor" CHECK ("audit_logs"."actor_type" <> 'user' or "audit_logs"."actor_user_id" is not null),
	CONSTRAINT "audit_logs_entity_type_format" CHECK ("audit_logs"."entity_type" ~ '^[a-z][a-z0-9_]*$'),
	CONSTRAINT "audit_logs_action_format" CHECK ("audit_logs"."action" ~ '^[a-z][a-z0-9_]*$'),
	CONSTRAINT "audit_logs_user_agent_length" CHECK (char_length("audit_logs"."user_agent") <= 500)
);
--> statement-breakpoint
ALTER TABLE "companies" ADD CONSTRAINT "companies_parent_company_id_companies_id_fk" FOREIGN KEY ("parent_company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "companies" ADD CONSTRAINT "companies_archived_by_users_id_fk" FOREIGN KEY ("archived_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "companies" ADD CONSTRAINT "companies_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "companies" ADD CONSTRAINT "companies_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "companies_tax_id_key" ON "companies" USING btree ("tax_id") WHERE "companies"."tax_id" is not null;--> statement-breakpoint
CREATE INDEX "companies_parent_company_id_idx" ON "companies" USING btree ("parent_company_id");--> statement-breakpoint
CREATE INDEX "companies_status_idx" ON "companies" USING btree ("status");--> statement-breakpoint
CREATE INDEX "audit_logs_company_occurred_idx" ON "audit_logs" USING btree ("company_id","occurred_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "audit_logs_entity_occurred_idx" ON "audit_logs" USING btree ("entity_type","entity_id","occurred_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "audit_logs_actor_occurred_idx" ON "audit_logs" USING btree ("actor_user_id","occurred_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "audit_logs_occurred_idx" ON "audit_logs" USING btree ("occurred_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);