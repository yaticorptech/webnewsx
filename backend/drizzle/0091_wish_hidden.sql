-- Birthday posts on the Editor Desk (owner 2026-12-14: "add one more section birthday posts manage delete and all
-- same like articles"): the desk can hide a wish from the feed and profiles with a reason, and undo it.
ALTER TABLE "wish" ADD COLUMN IF NOT EXISTS "hidden_at" timestamp (3) with time zone;
--> statement-breakpoint
ALTER TABLE "wish" ADD COLUMN IF NOT EXISTS "hidden_reason" text;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "wish_created_idx" ON "wish" ("created_at" DESC, "id" DESC);
