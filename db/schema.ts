import { pgTable, serial, text, integer, numeric, timestamp, jsonb, uniqueIndex, index } from "drizzle-orm/pg-core";

// Customer orders. Created as "pending" and only sent to ReliableSMM after admin approval.
export const orders = pgTable("orders", {
  id: serial().primaryKey(),
  code: text().notNull().unique(), // public tracking code given to the customer
  platform: text().notNull(),
  service: text().notNull(),
  link: text().notNull(),
  quantity: integer().notNull(),
  priceGhs: numeric("price_ghs", { precision: 12, scale: 2 }).notNull(),
  contact: text().notNull().default(""),
  userId: text("user_id"), // Netlify Identity user who paid for this order from their wallet (null for older orders)
  customerEmail: text("customer_email"),
  status: text().notNull().default("pending"), // pending | submitted | rejected | failed
  providerServiceId: integer("provider_service_id"),
  providerOrderId: integer("provider_order_id"),
  providerStatus: text("provider_status"),
  providerRemains: text("provider_remains"),
  providerCharge: text("provider_charge"),
  error: text(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// Links each storefront service ("Platform|Service") to a ReliableSMM service ID.
export const serviceMappings = pgTable("service_mappings", {
  key: text().primaryKey(),
  providerServiceId: integer("provider_service_id").notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// One wallet per customer account (Netlify Identity user). Balances only change on the server.
export const wallets = pgTable("wallets", {
  userId: text("user_id").primaryKey(),
  email: text().notNull().default(""),
  balanceGhs: numeric("balance_ghs", { precision: 12, scale: 2 }).notNull().default("0"),
  totalDepositedGhs: numeric("total_deposited_ghs", { precision: 12, scale: 2 }).notNull().default("0"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// Deposit requests, paid through a per-deposit Moolre payment link (externalref = code).
// initiated  → Moolre payment link created, waiting for the customer to pay
// paid       → Moolre's status API confirmed the payment ("Pending verification" for the admin)
// approved   → admin approved, wallet credited exactly once
// rejected | failed (Moolre reported failure) | cancelled (customer cancelled / never paid)
// unverified → older manual requests (transaction ID typed by the customer, never confirmed by Moolre)
export const deposits = pgTable(
  "deposits",
  {
    id: serial().primaryKey(),
    code: text().notNull().unique(),
    userId: text("user_id").notNull(),
    email: text().notNull().default(""),
    amountGhs: numeric("amount_ghs", { precision: 12, scale: 2 }).notNull(),
    reference: text().notNull(),
    senderNumber: text("sender_number").notNull().default(""),
    proofKey: text("proof_key"),
    proofType: text("proof_type"),
    status: text().notNull().default("initiated"),
    adminNote: text("admin_note"),
    paymentUrl: text("payment_url"),
    moolreTransactionId: text("moolre_transaction_id"),
    moolrePayer: text("moolre_payer"),
    moolreAmountGhs: numeric("moolre_amount_ghs", { precision: 12, scale: 2 }),
    moolreCode: text("moolre_code"),
    moolreCheckedAt: timestamp("moolre_checked_at"),
    paidAt: timestamp("paid_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    reviewedAt: timestamp("reviewed_at"),
  },
  (t) => [
    index("deposits_user_idx").on(t.userId),
    index("deposits_status_idx").on(t.status),
    // A single Moolre payment can only ever be matched to one deposit.
    uniqueIndex("deposits_moolre_tx_once").on(t.moolreTransactionId),
  ],
);

// Ledger of every change to a wallet balance. Unique indexes guarantee a deposit is credited once,
// an order is charged once and refunded at most once.
export const walletTransactions = pgTable(
  "wallet_transactions",
  {
    id: serial().primaryKey(),
    userId: text("user_id").notNull(),
    type: text().notNull(), // deposit | order | refund
    amountGhs: numeric("amount_ghs", { precision: 12, scale: 2 }).notNull(), // + credit, - debit
    balanceAfterGhs: numeric("balance_after_ghs", { precision: 12, scale: 2 }).notNull(),
    depositId: integer("deposit_id"),
    orderId: integer("order_id"),
    description: text().notNull().default(""),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("wallet_tx_user_idx").on(t.userId),
    uniqueIndex("wallet_tx_deposit_once").on(t.type, t.depositId),
    uniqueIndex("wallet_tx_order_once").on(t.type, t.orderId),
  ],
);

// Small key/value settings editable from /admin (e.g. payment instructions shown to customers).
export const appSettings = pgTable("app_settings", {
  key: text().primaryKey(),
  value: jsonb().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// One profile per customer account. Usernames are unique (case-insensitive, via username_lower).
export const customerProfiles = pgTable("customer_profiles", {
  userId: text("user_id").primaryKey(),
  username: text().notNull(),
  usernameLower: text("username_lower").notNull().unique(),
  email: text().notNull().default(""),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});
