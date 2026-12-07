// Server-only wallet logic. Every balance change happens inside a database transaction that
// locks the customer's wallet row, and is recorded in the wallet_transactions ledger.
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db/index.js";
import { deposits, orders, wallets, walletTransactions } from "../db/schema.js";

export const MIN_DEPOSIT_GHS = 30;
export const MAX_DEPOSIT_GHS = 100_000;

// Error with a user-facing message and HTTP status; thrown inside a transaction to roll it back.
export class WalletError extends Error {
  constructor(message: string, public status = 400, public extra: Record<string, unknown> = {}) {
    super(message);
  }
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export async function ensureWallet(userId: string, email: string) {
  await db
    .insert(wallets)
    .values({ userId, email })
    .onConflictDoUpdate({ target: wallets.userId, set: { email } });
  const [w] = await db.select().from(wallets).where(eq(wallets.userId, userId));
  return w;
}

async function lockWallet(tx: Tx, userId: string, email = "") {
  await tx.insert(wallets).values({ userId, email }).onConflictDoNothing();
  const [w] = await tx.select().from(wallets).where(eq(wallets.userId, userId)).for("update");
  return w;
}

const toCents = (v: string | number) => Math.round(Number(v) * 100);
const fromCents = (c: number) => (c / 100).toFixed(2);

// Charges an order to the customer's wallet and creates it as "pending" (awaiting admin approval).
export async function placePaidOrder(
  user: { id: string; email: string },
  values: { code: string; platform: string; service: string; link: string; quantity: number; priceGhs: string; contact: string },
) {
  return db.transaction(async (tx) => {
    const w = await lockWallet(tx, user.id, user.email);
    const price = toCents(values.priceGhs);
    const balance = toCents(w.balanceGhs);
    if (toCents(w.totalDepositedGhs) < MIN_DEPOSIT_GHS * 100) {
      throw new WalletError(
        `You need to make a minimum deposit of GH₵${MIN_DEPOSIT_GHS} before you can place an order.`,
        402,
        { reason: "min_deposit", balance: fromCents(balance), needed: fromCents(Math.max(price - balance, MIN_DEPOSIT_GHS * 100)) },
      );
    }
    if (balance < price) {
      const needed = price - balance;
      throw new WalletError(
        `Insufficient balance. Your balance is GH₵${fromCents(balance)} and this order costs GH₵${fromCents(price)}. You need GH₵${fromCents(needed)} more — please deposit at least GH₵${fromCents(Math.max(needed, MIN_DEPOSIT_GHS * 100))}.`,
        402,
        { reason: "insufficient", balance: fromCents(balance), needed: fromCents(needed) },
      );
    }
    const newBalance = fromCents(balance - price);
    const [o] = await tx
      .insert(orders)
      .values({ ...values, userId: user.id, customerEmail: user.email })
      .returning();
    await tx
      .update(wallets)
      .set({ balanceGhs: newBalance, updatedAt: new Date() })
      .where(eq(wallets.userId, user.id));
    await tx.insert(walletTransactions).values({
      userId: user.id,
      type: "order",
      amountGhs: fromCents(-price),
      balanceAfterGhs: newBalance,
      orderId: o.id,
      description: `Order ${o.code} · ${o.platform} ${o.service} × ${o.quantity.toLocaleString()}`,
    });
    return { order: o, balance: newBalance };
  });
}

// Deposit statuses an admin may approve: "paid" (confirmed by Moolre's status API) and "unverified"
// (older manual requests from before Moolre verification — the admin must check Moolre first).
export const APPROVABLE_DEPOSIT = ["paid", "unverified", "initiated"];
export const REJECTABLE_DEPOSIT = ["paid", "unverified", "initiated"];

// Approves a deposit and credits the wallet with the amount Moolre confirmed. The status claim +
// unique ledger index make sure a deposit can only ever be credited once, even with double clicks.
export async function approveDeposit(depositId: number) {
  return db.transaction(async (tx) => {
    const [d] = await tx
      .update(deposits)
      .set({ status: "approved", reviewedAt: new Date() })
      .where(and(eq(deposits.id, depositId), inArray(deposits.status, APPROVABLE_DEPOSIT)))
      .returning();
    if (!d) throw new WalletError("Only deposits confirmed by Moolre (or older unverified requests) can be approved. It may already be processed.", 409);
    const credit = d.moolreAmountGhs ?? d.amountGhs;
    const w = await lockWallet(tx, d.userId, d.email);
    const newBalance = fromCents(toCents(w.balanceGhs) + toCents(credit));
    const newTotal = fromCents(toCents(w.totalDepositedGhs) + toCents(credit));
    await tx
      .update(wallets)
      .set({ balanceGhs: newBalance, totalDepositedGhs: newTotal, updatedAt: new Date() })
      .where(eq(wallets.userId, d.userId));
    await tx.insert(walletTransactions).values({
      userId: d.userId,
      type: "deposit",
      amountGhs: fromCents(toCents(credit)),
      balanceAfterGhs: newBalance,
      depositId: d.id,
      description: `Deposit ${d.code}` + (d.moolreTransactionId ? ` (Moolre tx ${d.moolreTransactionId})` : d.reference ? ` (ref ${d.reference})` : ""),
    });
    return { deposit: d, balance: newBalance };
  });
}

export async function rejectDeposit(depositId: number, note: string) {
  const [d] = await db
    .update(deposits)
    .set({ status: "rejected", adminNote: note || null, reviewedAt: new Date() })
    .where(and(eq(deposits.id, depositId), inArray(deposits.status, REJECTABLE_DEPOSIT)))
    .returning();
  if (!d) throw new WalletError("This deposit can no longer be rejected.", 409);
  return d;
}

// Rejects a pending/failed order. Orders paid from a wallet are refunded exactly once.
export async function rejectOrder(orderId: number) {
  return db.transaction(async (tx) => {
    const [o] = await tx
      .update(orders)
      .set({ status: "rejected", updatedAt: new Date() })
      .where(and(eq(orders.id, orderId), inArray(orders.status, ["pending", "failed"])))
      .returning();
    if (!o) throw new WalletError("Only pending or failed orders can be rejected.", 409);
    if (!o.userId) return o;
    const [charged] = await tx
      .select()
      .from(walletTransactions)
      .where(and(eq(walletTransactions.type, "order"), eq(walletTransactions.orderId, o.id)));
    if (!charged) return o;
    const w = await lockWallet(tx, o.userId);
    const refund = -toCents(charged.amountGhs);
    const newBalance = fromCents(toCents(w.balanceGhs) + refund);
    await tx.update(wallets).set({ balanceGhs: newBalance, updatedAt: new Date() }).where(eq(wallets.userId, o.userId));
    await tx.insert(walletTransactions).values({
      userId: o.userId,
      type: "refund",
      amountGhs: fromCents(refund),
      balanceAfterGhs: newBalance,
      orderId: o.id,
      description: `Refund for cancelled order ${o.code}`,
    });
    return o;
  });
}
