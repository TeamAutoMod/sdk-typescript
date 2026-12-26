// Checks a webhook from AutoMod (Standard Webhooks signature). Works in Node 18+, Deno, Bun,
// Cloudflare Workers and browsers. Pass the raw body exactly as received, before JSON.parse.
export interface WebhookHeaders {
  get(name: string): string | null;
}

const TOLERANCE_SECONDS = 300;

export async function verifyWebhook(secret: string, headers: WebhookHeaders | Record<string, string | undefined>, body: string, now = Math.floor(Date.now() / 1000)): Promise<boolean> {
  const read = (name: string) => (typeof (headers as WebhookHeaders).get === "function" ? (headers as WebhookHeaders).get(name) : (headers as Record<string, string | undefined>)[name]) ?? null;
  const id = read("webhook-id");
  const timestamp = Number(read("webhook-timestamp"));
  const signatures = read("webhook-signature");
  if (!id || !signatures || !Number.isInteger(timestamp) || Math.abs(now - timestamp) > TOLERANCE_SECONDS) return false;
  if (!secret.startsWith("whsec_")) throw new Error("Expected the endpoint's signing secret (whsec_...)");
  const key = await crypto.subtle.importKey("raw", base64ToBytes(secret.slice(6)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${timestamp}.${body}`)));
  const expected = `v1,${bytesToBase64(mac)}`;
  return signatures.split(" ").some((candidate) => constantTimeEqual(candidate, expected));
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function base64ToBytes(value: string): Uint8Array<ArrayBuffer> {
  const raw = atob(value);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let raw = "";
  for (const b of bytes) raw += String.fromCharCode(b);
  return btoa(raw);
}
