// Thin server-only client for the ReliableSMM API v2. The API key never leaves the server.
const API_URL = "https://reliablesmm.com/api/v2";

export class ProviderError extends Error {}

export async function callReliableSMM(params: Record<string, string | number>): Promise<any> {
  const key = Netlify.env.get("RELIABLESMM_API_KEY");
  if (!key) throw new ProviderError("RELIABLESMM_API_KEY is not configured");

  const body = new URLSearchParams({ key });
  for (const [k, v] of Object.entries(params)) body.set(k, String(v));

  const res = await fetch(API_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    throw new ProviderError(`ReliableSMM returned an unexpected response (HTTP ${res.status})`);
  }
  if (data && typeof data === "object" && !Array.isArray(data) && data.error) {
    throw new ProviderError(String(data.error));
  }
  return data;
}
