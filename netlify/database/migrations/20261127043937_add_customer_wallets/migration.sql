CREATE TABLE "app_settings" (
	"key" text PRIMARY KEY,
	"value" jsonb NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "deposits" (
	"id" serial PRIMARY KEY,
	"code" text NOT NULL UNIQUE,
	"user_id" text NOT NULL,
	"email" text DEFAULT '' NOT NULL,
	"amount_ghs" numeric(12,2) NOT NULL,
	"reference" text NOT NULL,
	"sender_number" text DEFAULT '' NOT NULL,
	"proof_key" text,
	"proof_type" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"admin_note" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"reviewed_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "wallet_transactions" (
	"id" serial PRIMARY KEY,
	"user_id" text NOT NULL,
	"type" text NOT NULL,
	"amount_ghs" numeric(12,2) NOT NULL,
	"balance_after_ghs" numeric(12,2) NOT NULL,
	"deposit_id" integer,
	"order_id" integer,
	"description" text DEFAULT '' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "wallets" (
	"user_id" text PRIMARY KEY,
	"email" text DEFAULT '' NOT NULL,
	"balance_ghs" numeric(12,2) DEFAULT '0' NOT NULL,
	"total_deposited_ghs" numeric(12,2) DEFAULT '0' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "user_id" text;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "customer_email" text;--> statement-breakpoint
CREATE INDEX "deposits_user_idx" ON "deposits" ("user_id");--> statement-breakpoint
CREATE INDEX "deposits_status_idx" ON "deposits" ("status");--> statement-breakpoint
CREATE INDEX "wallet_tx_user_idx" ON "wallet_transactions" ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "wallet_tx_deposit_once" ON "wallet_transactions" ("type","deposit_id");--> statement-breakpoint
CREATE UNIQUE INDEX "wallet_tx_order_once" ON "wallet_transactions" ("type","order_id");