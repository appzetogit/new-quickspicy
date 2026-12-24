-- The branch or city a broadcast was limited to, for the history; '' = everyone.
ALTER TABLE "food_notification_broadcasts" ADD COLUMN "branchLabel" TEXT NOT NULL DEFAULT '';
