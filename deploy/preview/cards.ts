import { encode, random, verify, type PublicDevice } from "../../packages/core/src/enterprise/crypto";

const lifetime = 15 * 60_000;
const scope = "sealed/enrollment/software/2/pilot-v2-preview-export";
type Card = { device: PublicDevice; issued: number; signature: string };
export interface Entry { card: Card; expires: number }
export interface CardEnv {
  SEALED_ORIGIN: string;
  CARD_LIMIT: { limit: (options: { key: string }) => Promise<{ success: boolean }> };
  CARDS: { getByName: (name: string) => { store: (entry: Entry) => Promise<void>; read: () => Promise<Card | null> } };
}

// Accept one signed public card for the connected preview. Exclude extra fields,
// local profile data, files, other enrollment policies and future-dated cards.
export function publicEntry(value: unknown, now = Date.now()): Entry | null {
  const card = value as Card;
  if (!card || typeof card !== "object" || Object.keys(card).sort().join() !== "device,issued,signature" ||
      !Number.isSafeInteger(card.issued) || now < card.issued || now - card.issued >= lifetime ||
      !verify(card.device, scope, [card.device, card.issued], card.signature)) return null;
  return { card, expires: card.issued + lifetime };
}

export function currentCard(entry: Entry | undefined, now = Date.now()) {
  return entry && now >= entry.card.issued && now < entry.expires ? entry.card : null;
}

function reply(status: number, data: unknown = { error: "Card unavailable" }) {
  return Response.json(data, { status, headers: {
    "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer", "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  } });
}

async function parse(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const buf = new Uint8Array(16_384);
  let at = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    if (at + chunk.value.length > buf.length) { await reader.cancel(); return null; }
    buf.set(chunk.value, at);
    at += chunk.value.length;
  }
  return publicEntry(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, at))));
}

export async function handleCard(request: Request, env: CardEnv) {
  const { origin, pathname, search } = new URL(request.url);
  const h = request.headers;
  if (origin !== env.SEALED_ORIGIN || search || h.get("X-Sealed-Card") !== "1" ||
      (h.has("Origin") && h.get("Origin") !== origin) ||
      (h.has("Sec-Fetch-Site") && h.get("Sec-Fetch-Site") !== "same-origin")) return reply(403);
  if (!env.CARD_LIMIT || !env.CARDS) return reply(503);
  const key = h.get("CF-Connecting-IP") ?? "unknown";
  if (!(await env.CARD_LIMIT.limit({ key })).success) return reply(429);
  if (request.method === "POST" && pathname === "/cards") {
    if (h.get("Origin") !== origin || h.get("Content-Type") !== "application/json") return reply(403);
    const entry = await parse(request).catch(() => null);
    if (!entry) return reply(400);
    const id = encode(random(24));
    await env.CARDS.getByName(id).store(entry);
    return reply(201, { id, expires: entry.expires });
  }
  const id = /^\/cards\/([A-Za-z0-9_-]{32})$/.exec(pathname)?.[1];
  if (request.method === "GET" && id) {
    const card = await env.CARDS.getByName(id).read();
    if (card) return reply(200, card);
  }
  return reply(404);
}
