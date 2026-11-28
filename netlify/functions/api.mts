import type { Config } from "@netlify/functions";
import { timingSafeEqual, randomBytes, createHash } from "node:crypto";
import { and, desc, eq, ilike, inArray, or, sql } from "drizzle-orm";
import { getUser } from "@netlify/identity";
import { getStore } from "@netlify/blobs";
import { db } from "../../db/index.js";
import { orders, serviceMappings, deposits, wallets, walletTransactions, customerProfiles } from "../../db/schema.js";
import { catalog, serviceKey, allServiceKeys } from "../../lib/catalog.js";
import { callReliableSMM, ProviderError } from "../../lib/reliablesmm.js";
import {
  MIN_DEPOSIT_GHS,
  MAX_DEPOSIT_GHS,
  WalletError,
  ensureWallet,
  placePaidOrder,
  approveDeposit,
  rejectDeposit,
  rejectOrder,
} from "../../lib/wallet.js";
import { createPaymentLink, checkPayment, moolreConfig, MoolreError } from "../../lib/moolre.js";
import { USERNAME_RE, usernameError, normalizeUsername, getProfile, isUsernameTaken, claimUsername, usernamesFor } from "../../lib/profiles.js";

const proofStore = () => getStore("deposit-proofs");

type Customer = { id: string; email: string; username: string | null };

// The signed-in customer (Netlify Identity), verified on the server from the nf_jwt cookie.
// On the first request after sign-up, the username chosen at registration is claimed for this account.
async function getCustomer(): Promise<Customer | null> {
  const u = await getUser();
  if (!u?.id) return null;
  const email = u.email || "";
  let profile = await getProfile(u.id);
  if (!profile) {
    const wanted = normalizeUsername(u.userMetadata?.username);
    if (USERNAME_RE.test(wanted)) profile = await claimUsername(u.id, email, wanted);
  }
  return { id: u.id, email, username: profile?.username ?? null };
}

// Signed-in customer with a username, or an error response.
async function requireCustomer(): Promise<Customer | Response> {
  const user = await getCustomer();
  if (!user) return json({ error: "Please sign in to your account.", reason: "auth" }, 401);
  if (!user.username) return json({ error: "Please choose a username for your account.", reason: "username" }, 409);
  return user;
}

function newDepositCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return "DP-" + Array.from(randomBytes(8), (b) => alphabet[b % alphabet.length]).join("");
}

type Deposit = typeof deposits.$inferSelect;

// Customer-facing deposit statuses.
// initiated → "Waiting for payment" (a real Moolre payment request exists)
// paid      → "Pending verification" (Moolre confirmed the money arrived; admin credits the wallet)
// Moolre POS payment page used for wallet deposits. POS payments don't carry our deposit code, so the
// customer submits the Moolre transaction ID afterwards and an admin checks it in Moolre before crediting.
const MOOLRE_POS_URL = "https://pos.moolre.com/uHdayvFRc6SI9PpDEl0rWK1Ao7NO43";
const isPos = (d: Deposit) => d.paymentUrl === MOOLRE_POS_URL;

const publicDeposit = (d: Deposit) => ({
  code: d.code,
  amount: Number(d.amountGhs),
  paidAmount: d.moolreAmountGhs != null ? Number(d.moolreAmountGhs) : null,
  status: d.status,
  paymentUrl: d.status === "initiated" ? d.paymentUrl : null,
  transactionId: d.moolreTransactionId ?? (isPos(d) && d.reference ? d.reference : null),
  pos: isPos(d),
  note: d.adminNote,
  createdAt: d.createdAt,
  paidAt: d.paidAt,
  reviewedAt: d.reviewedAt,
});

const MAX_OPEN_DEPOSITS = 3;
const LINK_LIFETIME_MS = 60 * 60 * 1000; // Moolre link expiration_time (60 min)
const EXPIRE_AFTER_MS = 3 * 60 * 60 * 1000; // unpaid requests are closed after 3 hours
const CHECKABLE = ["initiated", "expired", "cancelled"];

// Asks Moolre whether this deposit was paid and updates its status. Only Moolre's status API can move
// a deposit to "paid"; nothing the customer submits can. Throttled so repeated calls don't spam Moolre.
async function verifyDeposit(d: Deposit, minGapMs = 15_000): Promise<Deposit> {
  if (!CHECKABLE.includes(d.status)) return d;
  if (isPos(d)) return d; // POS payments are matched by transaction ID and verified by an admin
  if (d.moolreCheckedAt && Date.now() - d.moolreCheckedAt.getTime() < minGapMs) return d;
  if (!moolreConfig()) return d;
  const r = await checkPayment(d.code);
  const now = new Date();

  if (r.state === "paid") {
    const mismatch = r.amountGhs !== Number(d.amountGhs).toFixed(2);
    try {
      const [u] = await db
        .update(deposits)
        .set({
          status: "paid",
          moolreTransactionId: r.transactionId,
          moolreAmountGhs: r.amountGhs,
          moolrePayer: r.payer.slice(0, 40),
          moolreCode: r.code,
          moolreCheckedAt: now,
          paidAt: now,
          reference: r.transactionId,
          adminNote: mismatch ? `Moolre received GH₵${r.amountGhs} (requested GH₵${Number(d.amountGhs).toFixed(2)})` : d.adminNote,
        })
        .where(and(eq(deposits.id, d.id), inArray(deposits.status, CHECKABLE)))
        .returning();
      return u ?? d;
    } catch (e: any) {
      // Unique index: this Moolre transaction is already matched to another deposit.
      const pgCode = String(e?.cause?.code ?? e?.code ?? "");
      if (pgCode === "23505" || /duplicate key/i.test(String(e?.cause?.message ?? e?.message))) {
        console.error("Duplicate Moolre transaction", r.transactionId, d.code);
        const [u] = await db
          .update(deposits)
          .set({ moolreCheckedAt: now, adminNote: `Moolre transaction ${r.transactionId} is already used by another deposit.` })
          .where(eq(deposits.id, d.id))
          .returning();
        return u ?? d;
      }
      throw e;
    }
  }

  const patch: Partial<Deposit> = { moolreCheckedAt: now, moolreCode: r.code };
  let from = CHECKABLE;
  if (r.state === "failed" && d.status === "initiated") {
    patch.status = "failed";
    patch.adminNote = "Moolre reported that the payment failed.";
    from = ["initiated"];
  } else if (r.state === "pending" && d.status === "initiated" && Date.now() - d.createdAt.getTime() > EXPIRE_AFTER_MS) {
    patch.status = "expired";
    from = ["initiated"];
  }
  const [u] = await db
    .update(deposits)
    .set(patch)
    .where(and(eq(deposits.id, d.id), inArray(deposits.status, from)))
    .returning();
  return u ?? d;
}

async function safeVerify(d: Deposit, minGapMs?: number) {
  try {
    return await verifyDeposit(d, minGapMs);
  } catch (e) {
    console.error("Moolre status check failed", d.code, e instanceof Error ? e.message : e);
    return d;
  }
}

const depositLabel: Record<string, string> = {
  initiated: "Waiting for payment",
  paid: "Payment received · pending verification",
  approved: "Credited",
  rejected: "Rejected",
  failed: "Payment failed",
  cancelled: "Cancelled",
  expired: "Not paid (expired)",
  unverified: "Not confirmed by Moolre",
};

async function walletSummary(user: Customer) {
  // Refresh open payment requests from Moolre so the customer sees the real status.
  const open = await db
    .select()
    .from(deposits)
    .where(and(eq(deposits.userId, user.id), eq(deposits.status, "initiated")))
    .limit(MAX_OPEN_DEPOSITS);
  await Promise.all(open.map((d) => safeVerify(d)));

  const [deps, txs, wallet] = await Promise.all([
    db.select().from(deposits).where(and(eq(deposits.userId, user.id), inArray(deposits.status, Object.keys(depositLabel)))).orderBy(desc(deposits.createdAt)).limit(100),
    db
      .select()
      .from(walletTransactions)
      .where(eq(walletTransactions.userId, user.id))
      .orderBy(desc(walletTransactions.createdAt))
      .limit(200),
    ensureWallet(user.id, user.email),
  ]);
  const txByDeposit = new Map(txs.filter((t) => t.depositId).map((t) => [t.depositId, t]));
  // One history list: every deposit request (with its status) plus order payments and refunds.
  const history = [
    ...deps.map((d) => ({
      kind: "deposit",
      title: "Deposit",
      detail:
        `${d.code} · ${d.status === "unverified" && isPos(d) ? "Paid via Moolre · pending verification" : depositLabel[d.status]}` +
        (d.moolreTransactionId ? ` · Moolre tx ${d.moolreTransactionId}` : d.reference ? ` · Ref ${d.reference}` : "") +
        (d.adminNote ? ` · ${d.adminNote}` : ""),
      amount: Number(d.moolreAmountGhs ?? d.amountGhs),
      status: d.status,
      balanceAfter: txByDeposit.has(d.id) ? Number(txByDeposit.get(d.id)!.balanceAfterGhs) : null,
      date: d.createdAt,
    })),
    ...txs
      .filter((t) => t.type !== "deposit")
      .map((t) => ({
        kind: t.type,
        title: t.type === "order" ? "Order payment" : "Refund",
        detail: t.description,
        amount: Number(t.amountGhs),
        status: "completed",
        balanceAfter: Number(t.balanceAfterGhs),
        date: t.createdAt,
      })),
  ].sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

  const paid = deps.filter((d) => d.status === "paid" || (d.status === "unverified" && isPos(d)));
  const waiting = deps.filter((d) => d.status === "initiated");
  return {
    username: user.username,
    email: user.email,
    balance: Number(wallet.balanceGhs),
    totalDeposited: Number(wallet.totalDepositedGhs),
    pendingDeposits: paid.reduce((s, d) => s + Number(d.moolreAmountGhs ?? d.amountGhs), 0),
    pendingList: paid.map(publicDeposit),
    waitingList: waiting.map(publicDeposit),
    minDeposit: MIN_DEPOSIT_GHS,
    canOrder: Number(wallet.totalDepositedGhs) >= MIN_DEPOSIT_GHS,
    depositsEnabled: true,
    history,
  };
}

// The customer picks an amount. We create a real, single-use Moolre payment request for exactly that
// amount (externalref = deposit code). The deposit is "initiated" (waiting for payment) — it only
// becomes "paid" once Moolre's status API confirms the money arrived.
async function startDeposit(req: Request, user: Customer) {
  const b = await readJson(req);
  const amountRaw = String(b.amount ?? "").trim();
  const amount = Number(amountRaw);
  if (!/^\d+(\.\d{1,2})?$/.test(amountRaw) || !Number.isFinite(amount) || amount < MIN_DEPOSIT_GHS)
    return json({ error: `The minimum deposit is GH₵${MIN_DEPOSIT_GHS}.` }, 400);
  if (amount > MAX_DEPOSIT_GHS) return json({ error: `The maximum deposit is GH₵${MAX_DEPOSIT_GHS.toLocaleString()}.` }, 400);
  await ensureWallet(user.id, user.email);
  const amountGhs = amount.toFixed(2);
  const open = await db
    .select()
    .from(deposits)
    .where(and(eq(deposits.userId, user.id), inArray(deposits.status, ["initiated", "creating"])))
    .orderBy(desc(deposits.createdAt));

  // Same amount and still open → reuse it instead of creating a duplicate request.
  const reuse = open.find((d) => d.status === "initiated" && isPos(d) && d.amountGhs === amountGhs);
  if (reuse) return json(publicDeposit(reuse));
  if (open.length >= MAX_OPEN_DEPOSITS)
    return json({ error: "You already have unpaid deposit requests. Pay or cancel one of them first." }, 409);

  const [d] = await db
    .insert(deposits)
    .values({ code: newDepositCode(), userId: user.id, email: user.email, amountGhs, reference: "", status: "initiated", paymentUrl: MOOLRE_POS_URL })
    .returning();
  return json(publicDeposit(d), 201);
}

// After paying on the Moolre POS page the customer submits the Moolre transaction ID. The deposit then
// waits for an admin to confirm the payment in Moolre; nothing is credited automatically.
async function submitPosReference(req: Request, user: Customer, code: string) {
  const d = await findOwnDeposit(user, code);
  if (!d || !isPos(d)) return json({ error: "Deposit request not found." }, 404);
  if (!["initiated", "expired", "cancelled"].includes(d.status)) return json(publicDeposit(d));
  const b = await readJson(req);
  const ref = String(b.reference ?? "").trim().replace(/\s+/g, " ");
  if (ref.length < 4 || ref.length > 80) return json({ error: "Enter the Moolre transaction ID from your payment receipt or SMS." }, 400);
  const [used] = await db
    .select({ id: deposits.id })
    .from(deposits)
    .where(and(or(sql`lower(${deposits.reference}) = lower(${ref})`, sql`lower(${deposits.moolreTransactionId}) = lower(${ref})`), sql`${deposits.id} <> ${d.id}`))
    .limit(1);
  if (used) return json({ error: "This transaction ID has already been used for another deposit." }, 409);
  const [u] = await db
    .update(deposits)
    .set({ status: "unverified", reference: ref.slice(0, 80), paidAt: new Date(), adminNote: "Paid via Moolre POS link. Check this transaction ID and amount in Moolre before approving." })
    .where(and(eq(deposits.id, d.id), inArray(deposits.status, ["initiated", "expired", "cancelled"])))
    .returning();
  return json(publicDeposit(u ?? d));
}


async function findOwnDeposit(user: Customer, code: string) {
  const [d] = await db.select().from(deposits).where(and(eq(deposits.code, code), eq(deposits.userId, user.id)));
  return d ?? null;
}

// "I've paid" — re-checks the payment with Moolre. Never marks anything as paid by itself.
async function checkDeposit(user: Customer, code: string) {
  const d = await findOwnDeposit(user, code);
  if (!d || d.status === "creating") return json({ error: "Deposit request not found." }, 404);
  return json(publicDeposit(await verifyDeposit(d, 5_000)));
}

// Cancels an unpaid request. Checks Moolre first so a payment that did go through is never lost.
async function cancelDeposit(user: Customer, code: string) {
  const d = await findOwnDeposit(user, code);
  if (!d || d.status === "creating") return json({ error: "Deposit request not found." }, 404);
  const v = await verifyDeposit(d, 0);
  if (v.status !== "initiated") return json(publicDeposit(v));
  const [u] = await db
    .update(deposits)
    .set({ status: "cancelled" })
    .where(and(eq(deposits.id, d.id), eq(deposits.status, "initiated")))
    .returning();
  return json(publicDeposit(u ?? v));
}

// Moolre payment callback. The body is only used to find the deposit; its status is then confirmed
// directly with Moolre's status API, so a forged callback cannot mark a deposit as paid.
async function moolreCallback(req: Request) {
  const b = await readJson(req);
  const ref = String(b?.data?.externalref ?? b?.externalref ?? "");
  if (/^DP-[A-Z0-9]{8}$/.test(ref)) {
    const [d] = await db.select().from(deposits).where(eq(deposits.code, ref));
    if (d) await safeVerify(d, 3_000);
  }
  return json({ ok: true });
}

type Order = typeof orders.$inferSelect;

const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store" } });

function isAdmin(req: Request): boolean {
  const expected = Netlify.env.get("ADMIN_PASSWORD");
  if (!expected) return false;
  const given = req.headers.get("x-admin-password") || "";
  // Hash both so lengths match for a constant-time compare.
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

function newCode() {
  // e.g. RB-7K3QX9MD — hard to guess, easy to read out
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return "RB-" + Array.from(randomBytes(8), (b) => alphabet[b % alphabet.length]).join("");
}

// Fields that are safe to show a customer (no provider IDs, charges or contact details).
const publicOrder = (o: Order) => ({
  code: o.code,
  platform: o.platform,
  service: o.service,
  link: o.link,
  quantity: o.quantity,
  price: Number(o.priceGhs),
  status: o.status,
  providerStatus: o.providerStatus,
  remains: o.providerRemains,
  createdAt: o.createdAt,
});

const FINAL_PROVIDER_STATUSES = ["Completed", "Canceled", "Cancelled", "Refunded", "Partial"];

async function refreshFromProvider(o: Order): Promise<Order> {
  if (o.status !== "submitted" || !o.providerOrderId) return o;
  if (FINAL_PROVIDER_STATUSES.includes(o.providerStatus || "")) return o;
  try {
    const s = await callReliableSMM({ action: "status", order: o.providerOrderId });
    const [updated] = await db
      .update(orders)
      .set({
        providerStatus: s.status ?? o.providerStatus,
        providerRemains: s.remains != null ? String(s.remains) : o.providerRemains,
        providerCharge: s.charge != null ? String(s.charge) : o.providerCharge,
        updatedAt: new Date(),
      })
      .where(eq(orders.id, o.id))
      .returning();
    return updated;
  } catch {
    return o; // keep last known status if the provider is unreachable
  }
}

async function readJson(req: Request): Promise<any> {
  try {
    return await req.json();
  } catch {
    return {};
  }
}

async function handlePublic(req: Request, path: string): Promise<Response | null> {
  if (path === "/username-available" && req.method === "GET") {
    const u = normalizeUsername(new URL(req.url).searchParams.get("u"));
    if (!USERNAME_RE.test(u)) return json({ available: false, error: usernameError });
    const taken = await isUsernameTaken(u);
    return json({ available: !taken, error: taken ? "This username is already taken. Please choose another." : null });
  }

  if (path === "/me" && req.method === "GET") {
    const user = await getCustomer();
    if (!user) return json({ error: "Please sign in.", reason: "auth" }, 401);
    return json({ id: user.id, email: user.email, username: user.username });
  }

  // Lets a signed-in customer pick a username if the one from registration was taken meanwhile.
  if (path === "/profile" && req.method === "POST") {
    const user = await getCustomer();
    if (!user) return json({ error: "Please sign in.", reason: "auth" }, 401);
    if (user.username) return json({ username: user.username });
    const b = await readJson(req);
    const u = normalizeUsername(b.username);
    if (!USERNAME_RE.test(u)) return json({ error: usernameError }, 400);
    const p = await claimUsername(user.id, user.email, u);
    if (!p) return json({ error: "This username is already taken. Please choose another." }, 409);
    return json({ username: p.username });
  }

  if (path === "/orders" && req.method === "POST") {
    const user = await requireCustomer();
    if (user instanceof Response) return user;
    const b = await readJson(req);
    const platform = String(b.platform || "");
    const service = String(b.service || "");
    const link = String(b.link || "").trim().slice(0, 500);
    const contact = String(b.contact || "").trim().slice(0, 60);
    const quantity = Number(b.quantity);

    const rate = Object.hasOwn(catalog, platform) && Object.hasOwn(catalog[platform], service)
      ? catalog[platform][service]
      : undefined;
    if (rate === undefined) return json({ error: "Unknown service." }, 400);
    if (!Number.isInteger(quantity) || quantity < 100 || quantity > 1_000_000)
      return json({ error: "Quantity must be a whole number of at least 100." }, 400);
    try {
      const u = new URL(link);
      if (!["http:", "https:"].includes(u.protocol)) throw new Error();
    } catch {
      return json({ error: "Please enter a valid link starting with https://" }, 400);
    }
    if (contact.replace(/\D/g, "").length < 9)
      return json({ error: "Please enter your WhatsApp / MoMo number." }, 400);

    // Price is always recalculated on the server from the official price list.
    const price = ((quantity * rate) / 1000).toFixed(2);
    const { order, balance } = await placePaidOrder(user, {
      code: newCode(),
      platform,
      service,
      link,
      quantity,
      priceGhs: price,
      contact,
    });
    return json({ ...publicOrder(order), balance: Number(balance) }, 201);
  }

  if (path === "/wallet" && req.method === "GET") {
    const user = await requireCustomer();
    if (user instanceof Response) return user;
    return json(await walletSummary(user));
  }

  if (path === "/wallet/deposits" && req.method === "POST") {
    const user = await requireCustomer();
    if (user instanceof Response) return user;
    return startDeposit(req, user);
  }

  const dc = path.match(/^\/wallet\/deposits\/(DP-[A-Z0-9]{8})\/(check|cancel|reference)$/);
  if (dc && req.method === "POST") {
    const user = await requireCustomer();
    if (user instanceof Response) return user;
    if (dc[2] === "reference") return submitPosReference(req, user, dc[1]);
    return dc[2] === "check" ? checkDeposit(user, dc[1]) : cancelDeposit(user, dc[1]);
  }

  if (path === "/moolre/callback" && req.method === "POST") return moolreCallback(req);

  if (path === "/my/orders" && req.method === "GET") {
    const user = await requireCustomer();
    if (user instanceof Response) return user;
    const list = await db.select().from(orders).where(eq(orders.userId, user.id)).orderBy(desc(orders.createdAt)).limit(100);
    return json(await Promise.all(list.map(async (o) => publicOrder(await refreshFromProvider(o)))));
  }

  // Track by code: customers can only look up orders on their own account.
  const m = path.match(/^\/orders\/(RB-[A-Z0-9]{8})$/);
  if (m && req.method === "GET") {
    const user = await requireCustomer();
    if (user instanceof Response) return user;
    const [o] = await db.select().from(orders).where(and(eq(orders.code, m[1]), eq(orders.userId, user.id)));
    if (!o) return json({ error: "Order not found on your account." }, 404);
    return json(publicOrder(await refreshFromProvider(o)));
  }
  return null;
}

async function approve(o: Order): Promise<Response> {
  const [m] = await db
    .select()
    .from(serviceMappings)
    .where(eq(serviceMappings.key, serviceKey(o.platform, o.service)));
  if (!m) return json({ error: `Set a ReliableSMM service ID for ${o.platform} • ${o.service} first.` }, 400);

  // Atomically claim the order so a double-click can't send it to ReliableSMM twice.
  const claimed = await db
    .update(orders)
    .set({ status: "sending", updatedAt: new Date() })
    .where(and(eq(orders.id, o.id), inArray(orders.status, ["pending", "failed"])))
    .returning();
  if (!claimed.length) return json({ error: "This order was already processed." }, 409);

  try {
    const r = await callReliableSMM({ action: "add", service: m.providerServiceId, link: o.link, quantity: o.quantity });
    const providerOrderId = Number(r?.order);
    if (!Number.isInteger(providerOrderId)) throw new ProviderError("ReliableSMM did not return an order ID");
    const [u] = await db
      .update(orders)
      .set({
        status: "submitted",
        providerServiceId: m.providerServiceId,
        providerOrderId,
        providerStatus: "Pending",
        error: null,
        updatedAt: new Date(),
      })
      .where(eq(orders.id, o.id))
      .returning();
    return json(u);
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Unknown error";
    const [u] = await db
      .update(orders)
      .set({ status: "failed", providerServiceId: m.providerServiceId, error: msg, updatedAt: new Date() })
      .where(eq(orders.id, o.id))
      .returning();
    return json({ ...u, error: msg }, 502);
  }
}

async function handleAdmin(req: Request, path: string): Promise<Response | null> {
  if (!Netlify.env.get("ADMIN_PASSWORD")) return json({ error: "ADMIN_PASSWORD is not configured on Netlify." }, 503);
  if (!isAdmin(req)) return json({ error: "Wrong admin password." }, 401);
  const method = req.method;

  if (path === "/admin/login" && method === "POST") return json({ ok: true });

  if (path === "/admin/balance" && method === "GET") return json(await callReliableSMM({ action: "balance" }));

  if (path === "/admin/provider-services" && method === "GET") {
    const list = await callReliableSMM({ action: "services" });
    return json(Array.isArray(list) ? list : []);
  }

  if (path === "/admin/mappings" && method === "GET") {
    const rows = await db.select().from(serviceMappings);
    const map = new Map(rows.map((r) => [r.key, r.providerServiceId]));
    return json(allServiceKeys().map((s) => ({ ...s, providerServiceId: map.get(s.key) ?? null })));
  }

  if (path === "/admin/mappings" && method === "PUT") {
    const b = await readJson(req);
    const key = String(b.key || "");
    if (!allServiceKeys().some((s) => s.key === key)) return json({ error: "Unknown service." }, 400);
    if (b.providerServiceId === null || b.providerServiceId === "") {
      await db.delete(serviceMappings).where(eq(serviceMappings.key, key));
      return json({ ok: true });
    }
    const id = Number(b.providerServiceId);
    if (!Number.isInteger(id) || id <= 0) return json({ error: "Service ID must be a positive whole number." }, 400);
    await db
      .insert(serviceMappings)
      .values({ key, providerServiceId: id })
      .onConflictDoUpdate({ target: serviceMappings.key, set: { providerServiceId: id, updatedAt: new Date() } });
    return json({ ok: true });
  }

  if (path === "/admin/orders" && method === "GET") {
    const list = await db.select().from(orders).orderBy(desc(orders.createdAt)).limit(200);
    const names = await usernamesFor(list.map((o) => o.userId || ""));
    return json(list.map((o) => ({ ...o, username: o.userId ? names.get(o.userId) ?? null : null })));
  }

  const a = path.match(/^\/admin\/orders\/(\d+)\/(approve|reject|refresh)$/);
  if (a && method === "POST") {
    const [o] = await db.select().from(orders).where(eq(orders.id, Number(a[1])));
    if (!o) return json({ error: "Order not found." }, 404);

    if (a[2] === "refresh") return json(await refreshFromProvider(o));
    if (a[2] === "approve") return approve(o);

    return json(await rejectOrder(o.id));
  }

  if (path === "/admin/deposits" && method === "GET") {
    // Optional search by username (or deposit code, payment reference, email).
    const q = (new URL(req.url).searchParams.get("q") || "").trim().slice(0, 80);
    let where;
    if (q) {
      const like = "%" + q.replace(/[\\%_]/g, (c) => "\\" + c) + "%";
      const matchedUsers = await db
        .select({ userId: customerProfiles.userId })
        .from(customerProfiles)
        .where(ilike(customerProfiles.username, like));
      const conds = [ilike(deposits.code, like), ilike(deposits.reference, like), ilike(deposits.email, like)];
      if (matchedUsers.length) conds.push(inArray(deposits.userId, matchedUsers.map((u) => u.userId)));
      where = or(...conds);
    }
    const visible = sql`${deposits.status} <> 'creating'`;
    const list = await db.select().from(deposits).where(where ? and(where, visible) : visible).orderBy(desc(deposits.createdAt)).limit(300);
    const names = await usernamesFor(list.map((d) => d.userId));
    const ws = list.length
      ? await db.select().from(wallets).where(inArray(wallets.userId, [...new Set(list.map((d) => d.userId))]))
      : [];
    const wm = new Map(ws.map((w) => [w.userId, w]));
    return json(
      list.map((d) => ({
        ...d,
        username: names.get(d.userId) ?? null,
        walletBalance: wm.has(d.userId) ? Number(wm.get(d.userId)!.balanceGhs) : 0,
        walletTotalDeposited: wm.has(d.userId) ? Number(wm.get(d.userId)!.totalDepositedGhs) : 0,
      })),
    );
  }

  const dp = path.match(/^\/admin\/deposits\/(\d+)\/(approve|reject|proof|recheck)$/);
  if (dp) {
    const id = Number(dp[1]);
    if (dp[2] === "proof" && method === "GET") {
      const [d] = await db.select().from(deposits).where(eq(deposits.id, id));
      if (!d?.proofKey) return json({ error: "No payment proof found." }, 404);
      const blob = await proofStore().get(d.proofKey, { type: "arrayBuffer" });
      if (!blob) return json({ error: "No payment proof found." }, 404);
      return new Response(blob, {
        headers: { "Content-Type": d.proofType || "application/octet-stream", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
      });
    }
    if (method === "POST" && dp[2] === "recheck") {
      const [d] = await db.select().from(deposits).where(eq(deposits.id, id));
      if (!d) return json({ error: "Deposit not found." }, 404);
      if (!moolreConfig()) return json({ error: "Moolre API credentials are not configured on Netlify." }, 503);
      return json(await verifyDeposit(d, 0));
    }
    if (method === "POST" && dp[2] === "approve") return json(await approveDeposit(id));
    if (method === "POST" && dp[2] === "reject") {
      const b = await readJson(req);
      return json(await rejectDeposit(id, String(b.note || "").trim().slice(0, 200)));
    }
  }

  return null;
}

export default async (req: Request) => {
  const path = new URL(req.url).pathname.replace(/^\/api/, "").replace(/\/+$/, "") || "/";
  try {
    const res = path.startsWith("/admin") ? await handleAdmin(req, path) : await handlePublic(req, path);
    return res ?? json({ error: "Not found." }, 404);
  } catch (e) {
    if (e instanceof WalletError) return json({ error: e.message, ...e.extra }, e.status);
    if (e instanceof MoolreError) return json({ error: e.message }, 502);
    if (e instanceof ProviderError) return json({ error: `ReliableSMM: ${e.message}` }, 502);
    console.error(e);
    return json({ error: "Something went wrong. Please try again." }, 500);
  }
};

export const config: Config = {
  path: "/api/*",
};
