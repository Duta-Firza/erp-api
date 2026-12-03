ALTER TABLE "attendance_days" DROP CONSTRAINT "attendance_days_flags";--> statement-breakpoint
ALTER TABLE "attendance_events" DROP CONSTRAINT "attendance_events_flags";--> statement-breakpoint
ALTER TABLE "attendance_events" DROP CONSTRAINT "attendance_events_source";--> statement-breakpoint
ALTER TABLE "attendance_days" ADD COLUMN "clock_out_reminded_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "attendance_policies" ADD COLUMN "clock_out_reminder_minutes" integer DEFAULT 60;--> statement-breakpoint
ALTER TABLE "attendance_days" ADD CONSTRAINT "attendance_days_flags" CHECK ("attendance_days"."flags" <@ '{outside_location,low_accuracy,no_location,offline,manual}'::text[]);--> statement-breakpoint
ALTER TABLE "attendance_events" ADD CONSTRAINT "attendance_events_flags" CHECK ("attendance_events"."flags" <@ '{outside_location,low_accuracy,no_location,offline,manual}'::text[]);--> statement-breakpoint
ALTER TABLE "attendance_events" ADD CONSTRAINT "attendance_events_source" CHECK ("attendance_events"."source" in ('online', 'offline', 'native', 'hr'));--> statement-breakpoint
ALTER TABLE "attendance_policies" ADD CONSTRAINT "attendance_policies_clock_out_reminder_minutes" CHECK ("attendance_policies"."clock_out_reminder_minutes" between 15 and 480);