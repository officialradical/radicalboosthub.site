// Server-only Moolre client. Creates one payment link per deposit (externalref = deposit code) and
// verifies payments with Moolre's transaction status API. Callback bodies are never trusted on their own:
// a deposit is only marked as paid when Moolre's status API says the payment succeeded.

export class MoolreError extends Error {}

type MoolreConfig = { user: string; pubKey: string; accountNumber: string; email: string; base: string };

export function moolreConfig(): MoolreConfig | null {
  const user = Netlify.env.get("MOOLRE_API_USER") || "";
  const pubKey = Netlify.env.get("MOOLRE_API_PUBKEY") || "";
  const accountNumber = Netlify.env.get("MOOLRE_ACCOUNT_NUMBER") || "";
  const email = Netlify.env.get("MOOLRE_BUSINESS_EMAIL") || "";
  const base = (Netlify.env.get("MOOLRE_API_BASE") || "https://api.moolre.com").replace(/\/+$/, "");
  if (!user || !pubKey || !accountNumber) return null;
  return { user, pubKey, accountNumber, email, base };
}

async function call(cfg: MoolreConfig, path: string, body: Record<string, unknown>) {
  let res: Response;
  try {
    res = await fetch(cfg.base + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-USER": cfg.user, "X-API-PUBKEY": cfg.pubKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new MoolreError("Could not reach Moolre. Please try again.");
  }
  const data: any = await res.json().catch(() => null);
  if (!data || typeof data !== "object") throw new MoolreError(`Moolre returned an invalid response (HTTP ${res.status}).`);
  return data;
}

// Creates a single-use payment link for exactly this amount. Returns the Moolre checkout URL.
export async function createPaymentLink(opts: { reference: string; amountGhs: string; callbackUrl: string; redirectUrl: string; customerId: string; customerEmail: string }) {
  const cfg = moolreConfig();
  if (!cfg) throw new MoolreError("Online deposits are not configured yet.");
  const data = await call(cfg, "/embed/link", {
    type: 1,
    amount: opts.amountGhs,
    // FALLBACK: Moolre requires an email. Until MOOLRE_BUSINESS_EMAIL is set on Netlify, the customer's
    // account email is used instead. Setting the variable makes the business email take over.
    email: cfg.email || opts.customerEmail,
    externalref: opts.reference,
    callback: opts.callbackUrl,
    redirect: opts.redirectUrl,
    reusable: "0",
    expiration_time: 60,
    currency: "GHS",
    accountnumber: cfg.accountNumber,
    metadata: { customer_id: opts.customerId, deposit: opts.reference },
  });
  const url = data?.data?.authorization_url;
  if (Number(data.status) !== 1 || typeof url !== "string" || !/^https:\/\//.test(url)) {
    console.error("Moolre link error", data?.code, data?.message);
    throw new MoolreError("Could not create the Moolre payment request. Please try again.");
  }
  return url;
}

export type PaymentCheck =
  | { state: "paid"; transactionId: string; amountGhs: string; payer: string; code: string }
  | { state: "failed"; code: string; message: string }
  | { state: "pending"; code: string; message: string };

// Asks Moolre for the status of the payment made with our reference (deposit code).
export async function checkPayment(reference: string): Promise<PaymentCheck> {
  const cfg = moolreConfig();
  if (!cfg) throw new MoolreError("Online deposits are not configured yet.");
  const r = await call(cfg, "/open/transact/status", { type: 1, idtype: 1, id: reference, accountnumber: cfg.accountNumber });
  const d = r?.data && typeof r.data === "object" && !Array.isArray(r.data) ? r.data : {};
  const code = String(r.code ?? "");
  const message = String(r.message ?? "");
  const txstatus = Number(d.txstatus);

  if (Number(r.status) === 1 && txstatus === 1) {
    // Make sure the confirmation really belongs to this deposit and to our Moolre account.
    if (String(d.externalref ?? "") !== reference) return { state: "pending", code, message: "Reference mismatch" };
    if (d.accountnumber && String(d.accountnumber) !== cfg.accountNumber) return { state: "pending", code, message: "Account mismatch" };
    const amount = Number(d.amount);
    const transactionId = String(d.transactionid ?? "").trim();
    if (!Number.isFinite(amount) || amount <= 0 || !transactionId) return { state: "pending", code, message: "Incomplete confirmation" };
    return { state: "paid", transactionId, amountGhs: amount.toFixed(2), payer: String(d.payer ?? ""), code };
  }
  if (txstatus === 2) return { state: "failed", code, message };
  return { state: "pending", code, message };
}
