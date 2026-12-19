-- The morning push (owner 2026-12-19: "send daily morning push notification to mobile phones that read todays latest
-- news and get updated like that in kannada and english"): one row per IST day it went out, so every phone gets it
-- once a day however many API instances run or restart (queries/morning-push.ts).
CREATE TABLE IF NOT EXISTS "morning_push" (
	"day" date PRIMARY KEY NOT NULL,
	"sent_at" timestamp with time zone DEFAULT now() NOT NULL,
	"devices" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
-- Owner 2026-12-19: "if not logged in also send after download app" — a phone is registered as soon as the app is
-- opened, with no account until someone logs in on it (and again after they log out).
ALTER TABLE "push_device" ALTER COLUMN "user_id" DROP NOT NULL;
