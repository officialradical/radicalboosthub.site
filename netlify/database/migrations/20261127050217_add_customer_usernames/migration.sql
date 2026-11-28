CREATE TABLE "customer_profiles" (
	"user_id" text PRIMARY KEY,
	"username" text NOT NULL,
	"username_lower" text NOT NULL UNIQUE,
	"email" text DEFAULT '' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
