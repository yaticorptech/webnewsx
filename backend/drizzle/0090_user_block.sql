-- Blocked accounts (owner 2026-12-01, Google Play's user-generated-content rule): stories, comments, follows and
-- messages stay apart between the two accounts, both ways (queries/blocks.ts).
CREATE TABLE IF NOT EXISTS "user_block" (
  "blocker_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "blocked_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "user_block_blocker_id_blocked_id_pk" PRIMARY KEY ("blocker_id", "blocked_id"),
  CONSTRAINT "user_block_not_self" CHECK ("blocker_id" <> "blocked_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "user_block_blocked_idx" ON "user_block" ("blocked_id");
