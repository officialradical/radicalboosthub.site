ALTER TABLE "deposits" ADD COLUMN "payment_url" text;--> statement-breakpoint
ALTER TABLE "deposits" ADD COLUMN "moolre_transaction_id" text;--> statement-breakpoint
ALTER TABLE "deposits" ADD COLUMN "moolre_payer" text;--> statement-breakpoint
ALTER TABLE "deposits" ADD COLUMN "moolre_amount_ghs" numeric(12,2);--> statement-breakpoint
ALTER TABLE "deposits" ADD COLUMN "moolre_code" text;--> statement-breakpoint
ALTER TABLE "deposits" ADD COLUMN "moolre_checked_at" timestamp;--> statement-breakpoint
ALTER TABLE "deposits" ADD COLUMN "paid_at" timestamp;--> statement-breakpoint
ALTER TABLE "deposits" ALTER COLUMN "status" SET DEFAULT 'initiated';--> statement-breakpoint
CREATE UNIQUE INDEX "deposits_moolre_tx_once" ON "deposits" ("moolre_transaction_id");--> statement-breakpoint
-- Older deposit requests were "pending" without any confirmation from Moolre. They must not look verified.
UPDATE "deposits" SET "status" = 'unverified' WHERE "status" = 'pending';
