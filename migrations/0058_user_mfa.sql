CREATE TABLE "user_mfa" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"secret_encrypted" "bytea" NOT NULL,
	"key_id" text NOT NULL,
	"pending_expires_at" timestamp with time zone,
	"confirm_attempts" smallint DEFAULT 0 NOT NULL,
	"last_used_step" bigint,
	"enabled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_mfa_status" CHECK ("user_mfa"."status" in ('pending', 'active')),
	CONSTRAINT "user_mfa_pending_consistency" CHECK (("user_mfa"."status" = 'pending') = ("user_mfa"."pending_expires_at" is not null)),
	CONSTRAINT "user_mfa_enabled_consistency" CHECK (("user_mfa"."status" = 'active') = ("user_mfa"."enabled_at" is not null)),
	CONSTRAINT "user_mfa_secret_length" CHECK (octet_length("user_mfa"."secret_encrypted") = 48),
	CONSTRAINT "user_mfa_key_id" CHECK ("user_mfa"."key_id" ~ '^[0-9a-f]{8}$'),
	CONSTRAINT "user_mfa_confirm_attempts" CHECK ("user_mfa"."confirm_attempts" between 0 and 5),
	CONSTRAINT "user_mfa_last_used_step" CHECK ("user_mfa"."last_used_step" >= 0)
);
--> statement-breakpoint
CREATE TABLE "user_recovery_codes" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"user_id" uuid NOT NULL,
	"code_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"used_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "sessions" DROP CONSTRAINT "sessions_revoked_reason";--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "mfa_verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "mfa_method" text;--> statement-breakpoint
ALTER TABLE "user_mfa" ADD CONSTRAINT "user_mfa_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_recovery_codes" ADD CONSTRAINT "user_recovery_codes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "user_recovery_codes_user_id_idx" ON "user_recovery_codes" USING btree ("user_id");--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_mfa_method" CHECK ("sessions"."mfa_method" in ('totp', 'recovery_code', 'setup'));--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_mfa_consistency" CHECK (("sessions"."mfa_verified_at" is null) = ("sessions"."mfa_method" is null));--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_revoked_reason" CHECK ("sessions"."revoked_reason" in ('logout', 'password_reset', 'user_disabled', 'revoked_by_user', 'revoked_by_admin', 'mfa_enabled', 'mfa_reset'));