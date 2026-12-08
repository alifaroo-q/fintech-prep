-- Handbook vocabulary: value time (when it happened) and booking time (when it was recorded).
ALTER TABLE "transactions" RENAME COLUMN "effective_at" TO "value_at";
--> statement-breakpoint
ALTER TABLE "transactions" RENAME COLUMN "recorded_at" TO "booked_at";
