ALTER TABLE "attendance_days" DROP CONSTRAINT "attendance_days_flags";--> statement-breakpoint
ALTER TABLE "attendance_days" ADD COLUMN "leave_request_id" uuid;--> statement-breakpoint
ALTER TABLE "attendance_days" ADD COLUMN "leave_portion" text;--> statement-breakpoint
ALTER TABLE "attendance_days" ADD CONSTRAINT "attendance_days_leave_portion" CHECK ("attendance_days"."leave_portion" in ('full', 'first_half', 'second_half'));--> statement-breakpoint
ALTER TABLE "attendance_days" ADD CONSTRAINT "attendance_days_leave" CHECK (("attendance_days"."leave_request_id" is null) = ("attendance_days"."leave_portion" is null));--> statement-breakpoint
ALTER TABLE "attendance_days" ADD CONSTRAINT "attendance_days_flags" CHECK ("attendance_days"."flags" <@ '{outside_location,low_accuracy,no_location,offline,manual,clocked_on_leave}'::text[]);