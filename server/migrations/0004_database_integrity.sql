CREATE TABLE "db_integrity_guard" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"revision" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "db_integrity_guard_singleton" CHECK ("db_integrity_guard"."singleton")
);
--> statement-breakpoint
CREATE INDEX "care_links_patient" ON "care_links" USING btree ("patient_id");--> statement-breakpoint
CREATE INDEX "care_links_physio" ON "care_links" USING btree ("physio_id");--> statement-breakpoint
CREATE INDEX "care_links_clinic_physio" ON "care_links" USING btree ("clinic_id","physio_id");--> statement-breakpoint
CREATE INDEX "clinic_members_user" ON "clinic_members" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "library_entries_stretch" ON "library_entries" USING btree ("stretch_id");--> statement-breakpoint
CREATE INDEX "routine_items_stretch" ON "routine_items" USING btree ("stretch_id");--> statement-breakpoint
CREATE INDEX "routines_owner" ON "routines" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "routines_assigned_by" ON "routines" USING btree ("assigned_by");--> statement-breakpoint
CREATE INDEX "stretches_owner" ON "stretches" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "stretches_clinic" ON "stretches" USING btree ("clinic_id");--> statement-breakpoint
ALTER TABLE "library_entries" ADD CONSTRAINT "library_entries_limits" CHECK (("library_entries"."reps" is null or "library_entries"."reps" between 1 and 1000) and ("library_entries"."hold_sec" is null or "library_entries"."hold_sec" between 1 and 3600));--> statement-breakpoint
ALTER TABLE "routine_items" ADD CONSTRAINT "routine_items_limits" CHECK ("routine_items"."sort_order" between 0 and 199 and "routine_items"."sets" between 1 and 100 and "routine_items"."reps" between 1 and 1000 and "routine_items"."hold_sec" between 1 and 3600 and "routine_items"."rest_sec" between 0 and 3600);--> statement-breakpoint
ALTER TABLE "routines" ADD CONSTRAINT "routines_timing_limits" CHECK ("routines"."lead_in_sec" between 0 and 3600 and "routines"."set_rest_sec" between 0 and 3600 and "routines"."transition_sec" between 0 and 3600);--> statement-breakpoint
ALTER TABLE "stretches" ADD CONSTRAINT "stretches_limits" CHECK ("stretches"."default_reps" <= 1000 and "stretches"."default_hold_sec" <= 3600);