import test from "node:test";
import assert from "node:assert/strict";
import worker, { PairRoom } from "../worker.js";

const host = "https://sealed-optics.maximalize.workers.dev";
const id = "efa0201bdeadbeefb00bcafeacf8077a";
const url = host + "/pair/" + id;
const connect = (role, env, origin = host) =>
  worker.fetch(new Request(url + "/" + role, { headers: { Upgrade: "websocket", Origin: origin } }), env);

test("routes, browser policy and same-origin upgrade checks", async () => {
  const env = { ASSETS: { fetch: () => new Response("optical") } };
  const health = await worker.fetch(new Request(host + "/health"), env);
  assert.deepEqual(await health.json(), { service: "sealed-optics", version: "1" });
  const page = await worker.fetch(new Request(host), env);
  assert.equal(await page.text(), "optical");
  const csp = page.headers.get("Content-Security-Policy");
  assert.ok(csp.includes("connect-src 'self' wss://sealed-optics.maximalize.workers.dev"));
  assert.ok(csp.includes("worker-src 'self'"));
  assert.ok(!csp.includes("unsafe-inline"));
  assert.match(page.headers.get("Permissions-Policy"), /camera=\(self\)/);
  assert.equal(page.headers.get("Referrer-Policy"), "no-referrer");
  assert.equal((await worker.fetch(new Request(url + "/camera"), env)).status, 426);
  assert.equal((await connect("camera", env, "https://evil.example")).status, 403);
  assert.equal((await connect("camera?key=x", env)).status, 404);
  assert.equal((await connect("observer", env)).status, 404);
});

// Simulate Worker-only status 101 and hibernating attachments. Reconstruct the
// object before each call to exercise wake-up with no in-memory peer state.
function room(t) {
  const NativeResponse = globalThis.Response;
  class TestSocket {
    readyState = 1;
    sent = [];
    send(text) { this.sent.push(JSON.parse(text)); }
    close(code) { this.code = code; this.readyState = 2; }
    serializeAttachment(meta) { this.meta = structuredClone(meta); }
    deserializeAttachment() { return structuredClone(this.meta); }
  }
  globalThis.WebSocketPair = class { constructor() { return [{}, new TestSocket()]; } };
  globalThis.Response = class extends NativeResponse {
    constructor(body, init) {
      if (init?.status === 101) return init;
      super(body, init);
    }
  };
  t.after(() => {
    globalThis.Response = NativeResponse;
    delete globalThis.WebSocketPair;
  });
  const sockets = [];
  const state = {
    storage: { setAlarm(ms) { this.at = ms; }, deleteAlarm() { this.at = null; } },
    getWebSockets: role => sockets.filter(ws => !role || ws.role === role),
    acceptWebSocket(ws, [role]) { ws.role = role; sockets.push(ws); },
  };
  const env = { ROOMS: { getByName(name) { assert.equal(name, id); return new PairRoom(state); } } };
  return {
    env, state,
    async join(role) {
      assert.equal((await connect(role, env)).status, 101);
      return sockets.at(-1);
    },
    send(ws, msg) { new PairRoom(state).webSocketMessage(ws, JSON.stringify(msg)); },
    close(ws) { ws.close(1000); return new PairRoom(state).webSocketClose(ws); },
  };
}

test("pairs both ways, refuses replacement, reports disconnect and expires even while idle", async t => {
  const r = room(t);
  const s = await r.join("screen");
  const c = await r.join("camera");
  const offline = { type: "peer", online: false };
  const online = { type: "peer", online: true };
  assert.deepEqual(s.sent, [offline, online]);
  assert.deepEqual(c.sent, [online]);
  assert.equal((await connect("camera", r.env)).status, 409);
  assert.equal((await connect("screen", r.env)).status, 409);
  assert.equal(s.readyState, 1);
  assert.equal(c.readyState, 1);
  await r.close(c);
  assert.deepEqual(s.sent.at(-1), offline);
  const next = await r.join("camera");
  await r.close(c);
  assert.deepEqual(s.sent.at(-1), online);
  assert.equal(r.state.storage.at, next.meta.expires);
  t.mock.method(Date, "now", () => r.state.storage.at + 1);
  r.send(s, { type: "stop" });
  assert.equal(s.code, 4001);
  new PairRoom(r.state).alarm();
  assert.equal(next.code, 4001);
  await r.close(next);
  assert.equal(r.state.storage.at, null);
});

const mode = { type: "mode", run: 0xffffffff, epoch: 0, profile: 31, phase: "probe" };
const stats = { type: "stats", width:1280, height:720, run: 0xffffffff, epoch: 1, ms: 1, seen: 1, locked: 0, valid: 0, unique: 0, washed: 0, decodeUs: 33, dropped: 0 };
test("all supported control shapes reach the opposite peer only", async t => {
  const r = room(t);
  const c = await r.join("camera");
  const s = await r.join("screen");
  c.sent.length = 0;
  s.sent.length = 0;
  const fromCamera = [{ type: "ready" }, stats, {...stats, span:760, rings:0}, {...stats, decodeUs:5_000_000_000}, { type: "ack", run: 0, ids: Array(1024).fill(0xffffffff) }, { type: "done", run: 42, ok: true }];
  const fromScreen = [mode, { ...mode, phase: "data" }, { ...mode, phase: "idle" }, { type: "stop" }];
  for (const msg of fromCamera) r.send(c, msg);
  for (const msg of fromScreen) r.send(s, msg);
  assert.deepEqual(s.sent, fromCamera);
  assert.deepEqual(c.sent, fromScreen);
});

test("camera can report supported optics and adjustments without a run", async t => {
  const r = room(t);
  const s = await r.join("screen");
  const c = await r.join("camera");
  s.sent.length = 0;
  const messages = [
    { type:"optics", available:0 },
    { type:"optics", available:63, zoom:1.2, focusDistance:0.6, exposureTime:500,
      exposureCompensation:-0.5, focusMode:"manual", exposureMode:"continuous" },
    { type:"optics", available:7, zoom:0, focusDistance:0, exposureTime:0 },
    { type:"optics", available:60, focusMode:"single-shot", exposureMode:"none", exposureCompensation:1e12 },
  ];
  for (const msg of messages) r.send(c, msg);
  assert.deepEqual(s.sent,messages);
  r.send(s,messages[1]);
  assert.equal(s.code,4008);
  assert.ok(c.sent.every(msg => msg.type === "peer"));
});

test("optics rejects unknown fields, device IDs, malformed controls and numeric overflow", async t => {
  const r = room(t);
  const s = await r.join("screen");
  for (const patch of [
    { available:undefined }, { available:-1 }, { available:64 }, { available:1.5 }, { available:"1" },
    { run:1 }, { deviceId:"secret" }, { groupId:"private" }, { label:"camera" }, { ignored:1 },
    { focusMode:["manual"] }, { exposureMode:"auto" }, { zoom:{min:1} }, { zoom:"1" },
    { exposureCompensation:null }, { exposureCompensation:-1e13 }, { focusDistance:-1 },
    { zoom:-0.1 }, { exposureTime:-1 }, { exposureTime:1e13 },
  ]) {
    const c = await r.join("camera");
    r.send(c,{ type:"optics", available:1, ...patch });
    assert.equal(c.code,4008);
  }
  const c = await r.join("camera");
  new PairRoom(r.state).webSocketMessage(c,'{"type":"optics","available":1,"zoom":1e999}');
  assert.equal(c.code,4008);
  assert.ok(s.sent.every(msg => msg.type === "peer"));
});

test("rejects arbitrary data, role confusion, unknown fields, invalid values, binary and oversized messages", async t => {
  const r = room(t);
  const s = await r.join("screen");
  for (const msg of [mode, { ...stats, ms: -1 }, { ...stats, decodeUs:14_400_000_001 }, { ...stats, decodeUs:0.5 }, { ...stats, epoch: 1.5 }, { ...stats, seen: 0x100000000 },
    { ...stats, span:760, rings:9 }, { ...stats, span:-1, rings:8 }, { ...stats, span:760 },
    { ...stats, image: "forbidden" }, { type: "done", run: 0, ok: 1 }, { type: "peer", online: false },
    { type: "ack", run: 0, ids: Array(1025).fill(1) }, { type: "ack", run: 0, ids: ["1"] }, null, "x"]) {
    const c = await r.join("camera");
    r.send(c, msg);
    assert.equal(c.code, 4008);
  }
  for (const raw of [new ArrayBuffer(12), " ".repeat(16385)]) {
    const c = await r.join("camera");
    new PairRoom(r.state).webSocketMessage(c, raw);
    assert.equal(c.code, 4009);
  }
  assert.ok(s.sent.every(msg => msg.type === "peer"));
  r.send(s, { ...mode, profile: 32 });
  assert.equal(s.code, 4008);
});

test("rate limit survives hibernation and frees slots after one second", async t => {
  const r = room(t);
  const c = await r.join("camera");
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  for (let i = 0; i < 60; i++) r.send(c, stats);
  now += 1000;
  for (let i = 0; i < 60; i++) r.send(c, stats);
  assert.equal(c.readyState, 1);
  r.send(c, stats);
  assert.equal(c.code, 4029);
});
