import { describe, expect, it } from "vitest";
import { newDevice, sign } from "@sealed/core/enterprise/crypto";
import { card } from "../src/enterprise/workspace";
import { currentCard, handleCard, publicEntry, type CardEnv, type Entry } from "../../../deploy/preview/cards";

const origin = "https://preview.example.org";
const device = newDevice();
const issue = Date.now() - 10;
const proof = card(device, issue);
const data = new Map<string, Entry>();
const env: CardEnv = {
  SEALED_ORIGIN: origin,
  CARD_LIMIT: { limit: async () => ({ success: true }) },
  CARDS: { getByName: id => ({
    store: async entry => { data.set(id, entry); },
    read: async () => currentCard(data.get(id)),
  }) },
};
const send = (path: string, body?: unknown, site = origin, config = env) =>
  handleCard(new Request(origin + path, {
    method: body === undefined ? "GET" : "POST", body: JSON.stringify(body),
    headers: { Origin: site, "Content-Type": "application/json", "X-Sealed-Card": "1" },
  }), config);

describe("connected public card exchange", () => {
  it("exchanges only the signed public card and enforces expiry before cleanup", async () => {
    const response = await send("/cards", proof);
    expect(response.status).toBe(201);
    const { id, expires } = await response.json();
    expect(id).toMatch(/^[\w-]{32}$/);
    expect(expires).toBe(issue + 900000);
    const r = await send("/cards/" + id);
    expect(r.headers.get("Cache-Control")).toContain("no-store");
    expect(await r.json()).toEqual(proof);
    expect(currentCard(data.get(id), expires)).toBeNull();
    expect(currentCard(data.get(id), issue - 1)).toBeNull();
  });
  it("refuses altered proofs, additional data, bad clocks, and other policies", async () => {
    expect(publicEntry({ ...proof, secret: "forbidden" })).toBeNull();
    expect(publicEntry({ ...proof, issued: issue - 1 })).toBeNull();
    expect(publicEntry(proof, issue - 1)).toBeNull();
    expect(publicEntry(proof, issue + 900000)).toBeNull();
    const signature = sign(device, "sealed/enrollment/software/2/pilot-v2-isolated-verify", [device.public, issue]);
    expect(publicEntry({ ...proof, signature })).toBeNull();
    expect((await send("/cards", "x".repeat(16500))).status).toBe(400);
    expect((await send("/cards", { ...proof, device: { ...proof.device, secret: "x" } })).status).toBe(400);
  });
  it("fails closed on missing links, missing bindings, throttling and foreign origins", async () => {
    expect((await send("/cards/" + "a".repeat(32))).status).toBe(404);
    expect((await send("/cards", proof, "https://other.example.org")).status).toBe(403);
    expect((await send("/cards", proof, origin, { ...env, CARDS: undefined } as unknown as CardEnv)).status).toBe(503);
    expect((await send("/cards", proof, origin, { ...env, CARD_LIMIT: { limit: async () => ({ success: false }) } })).status).toBe(429);
  });
});
