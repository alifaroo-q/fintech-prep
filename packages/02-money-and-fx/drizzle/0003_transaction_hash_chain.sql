ALTER TABLE "transactions" ADD COLUMN "chain_seq" bigint;--> statement-breakpoint
ALTER TABLE "transactions" ADD COLUMN "prev_hash" text;--> statement-breakpoint
ALTER TABLE "transactions" ADD COLUMN "hash" text;--> statement-breakpoint
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_chain_seq_unique" UNIQUE("chain_seq");