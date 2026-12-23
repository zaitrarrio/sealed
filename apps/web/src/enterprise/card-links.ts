import type { Card } from "./workspace";

const route = "/enterprise/devices#card=";
const validId = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z0-9_-]{32}$/.test(value);

export function reference(link: string, origin: string) {
  const prefix = origin + route;
  const id = link.slice(prefix.length);
  if (!link.startsWith(prefix) || !validId(id)) throw new Error("Use a device card link from this Sealed site.");
  return id;
}

export function cardLink(reply: { id?: unknown; expires?: unknown }, origin: string, proof: Card, now: number) {
  if (!validId(reply?.id) || typeof reply.expires !== "number" || !Number.isSafeInteger(reply.expires)) {
    throw new Error("Unable to create a device link. Use the signed card file.");
  }
  const expires = Math.min(reply.expires, proof.issued + 15 * 60_000);
  if (now < proof.issued || now >= expires) throw new Error("The link already expired. Check your clock.");
  return { link: origin + route + reply.id, expires };
}

async function exchange(path: string, signal: AbortSignal, proof?: Card) {
  const response = await fetch(path, {
    method: proof ? "POST" : "GET",
    headers: { "X-Sealed-Card": "1", ...(proof ? { "Content-Type": "application/json" } : {}) },
    body: proof ? JSON.stringify(proof) : undefined,
    credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer", signal,
  }).catch(() => { throw new Error("Card exchange is offline. Exchange signed card files instead."); });
  if (!response.ok || !response.headers.get("Content-Type")?.toLowerCase().startsWith("application/json")) {
    throw new Error(proof ? "Unable to create a link. Exchange signed card files instead." :
      "Card unavailable or expired. Request a fresh code or import a signed card file.");
  }
  return response;
}

export async function shareCard(proof: Card, signal: AbortSignal) {
  const response = await exchange("/cards", signal, proof);
  return cardLink(await response.json(), location.origin, proof, Date.now());
}

export async function downloadCard(link: string, signal: AbortSignal) {
  const id = reference(link, location.origin);
  const response = await exchange("/cards/" + id, signal);
  return response.blob();
}
