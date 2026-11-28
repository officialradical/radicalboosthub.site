CREATE TABLE "orders" (
	"id" serial PRIMARY KEY,
	"code" text NOT NULL UNIQUE,
	"platform" text NOT NULL,
	"service" text NOT NULL,
	"link" text NOT NULL,
	"quantity" integer NOT NULL,
	"price_ghs" numeric(12,2) NOT NULL,
	"contact" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"provider_service_id" integer,
	"provider_order_id" integer,
	"provider_status" text,
	"provider_remains" text,
	"provider_charge" text,
	"error" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "service_mappings" (
	"key" text PRIMARY KEY,
	"provider_service_id" integer NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
