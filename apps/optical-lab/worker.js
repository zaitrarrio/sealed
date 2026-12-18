// A high-entropy room ID is a capability to join this test. It is not a file key.
// Only the expiry alarm uses durable storage. Nothing queues for an absent peer.
const ROOM = /^\/pair\/([a-f0-9]{32})\/(screen|camera)$/;
const TTL = 4 * 60 * 60 * 1000;
const counters = ["width", "height", "run", "epoch", "ms", "seen", "locked", "valid", "unique", "washed", "decodeUs", "dropped"];
const uint = n => Number.isInteger(n) && n >= 0 && n <= 0xffffffff;

// Before a transfer starts the camera can report supported controls and
// actual settings. Never forward arbitrary track settings or device IDs.
function optics(msg) {
  if (!uint(msg.available) || msg.available > 63) return false;
  return Object.entries(msg).every(([key, value]) => {
    if (key === "type" || key === "available") return true;
    if (key === "focusMode" || key === "exposureMode")
      return ["none", "manual", "single-shot", "continuous"].includes(value);
    if (!Number.isFinite(value) || Math.abs(value) > 1e12) return false;
    return key === "exposureCompensation" ||
      (["zoom", "focusDistance", "exposureTime"].includes(key) && value >= 0);
  });
}

function allowed(role, msg) {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) return false;
  const count = Object.keys(msg).length;
  if (role === "screen") {
    if (msg.type === "stop") return count === 1;
    return msg.type === "mode" && count === 5 && uint(msg.run) && uint(msg.epoch)
      && uint(msg.profile) && msg.profile <= 31 && ["probe", "data", "idle"].includes(msg.phase);
  }
  if (role !== "camera") return false;
  if (msg.type === "ready") return count === 1;
  if (msg.type === "optics") return optics(msg);
  if (!uint(msg.run)) return false;
  if (msg.type === "stats") {
    // Older tabs omit both fields. Do not admit arbitrary telemetry.
    const geometry = count === counters.length + 3 && uint(msg.span) && msg.span <= 65535 &&
      uint(msg.rings) && msg.rings <= 8;
    return (count === counters.length + 1 || geometry) && counters.every(key =>
      key === "decodeUs" ? Number.isSafeInteger(msg[key]) && msg[key] >= 0 && msg[key] <= TTL * 1000 : uint(msg[key]));
  }
  if (msg.type === "ack") return count === 3 && Array.isArray(msg.ids) && msg.ids.length <= 1024 && msg.ids.every(uint);
  if (msg.type === "done") return count === 3 && typeof msg.ok === "boolean";
  return false;
}

function protect(response, url) {
  // Explicit WebSocket origin for browsers that do not match wss: with 'self'.
  const socket = (url.protocol === "https:" ? "wss://" : "ws://") + url.host;
  const out = new Response(response.body, response);
  out.headers.set("Content-Security-Policy", [
    "default-src 'none'", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'none'",
    "script-src 'self'", "style-src 'self'", "worker-src 'self'", "media-src 'self' blob:",
    "img-src 'self' data: blob:", "font-src 'self'", "connect-src 'self' " + socket,
  ].join("; "));
  out.headers.set("Permissions-Policy", "camera=(self), microphone=(), geolocation=()");
  out.headers.set("X-Content-Type-Options", "nosniff");
  out.headers.set("Referrer-Policy", "no-referrer");
  out.headers.set("Cache-Control", "no-store");
  return out;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405 });
    if (url.pathname === "/health") {
      return protect(Response.json({ service: "sealed-optics", version: "1" }), url);
    }
    const match = ROOM.exec(url.pathname);
    if (match && !url.search) {
      if (request.method !== "GET" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response(null, { status: 426 });
      }
      const origin = url.origin.replace(/^ws/, "http");
      if (request.headers.get("Origin") !== origin) return new Response(null, { status: 403 });
      return env.ROOMS.getByName(match[1]).fetch(request);
    }
    if (url.pathname.startsWith("/pair/") || request.headers.has("Upgrade")) return new Response(null, { status: 404 });
    return protect(await env.ASSETS.fetch(request), url);
  },
};

const opposite = role => role === "screen" ? "camera" : "screen";
const presence = online => JSON.stringify({ type: "peer", online });

export class PairRoom {
  constructor(state) {
    this.state = state;
  }

  socket(role) {
    return this.state.getWebSockets(role).find(ws => ws.readyState === 1);
  }

  async fetch(request) {
    const role = new URL(request.url).pathname.split("/").pop();
    if (this.socket(role)) return new Response(null, { status: 409 });
    const peer = this.socket(opposite(role));
    const expires = peer ? peer.deserializeAttachment().expires : Date.now() + TTL;
    if (expires <= Date.now()) return new Response(null, { status: 410 });

    const [client, server] = Object.values(new WebSocketPair());
    this.state.acceptWebSocket(server, [role]);
    server.serializeAttachment({ role, expires, times: [] });
    server.send(presence(!!peer));
    peer?.send(presence(true));
    if (!peer) await this.state.storage.setAlarm(expires);
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, message) {
    if (ws.readyState !== 1) return;
    const now = Date.now();
    const meta = ws.deserializeAttachment();
    if (now >= meta.expires) return ws.close(4001, "Session expired");
    if (typeof message !== "string" || message.length > 16384 || /[^\x00-\x7f]/.test(message)) {
      return ws.close(4009, "Expected small ASCII control");
    }
    meta.times = meta.times.filter(t => now - t < 1000);
    if (meta.times.length >= 60) return ws.close(4029, "Rate limit");
    meta.times.push(now);
    ws.serializeAttachment(meta);

    let msg;
    try { msg = JSON.parse(message); } catch { return ws.close(4008, "Invalid JSON"); }
    if (!allowed(meta.role, msg)) return ws.close(4008, "Invalid control");
    // Re-encode instead of forwarding the original input, including duplicate keys.
    this.socket(opposite(meta.role))?.send(JSON.stringify(msg));
  }

  async webSocketClose(ws) {
    // The closed socket's attachment may already be gone. A late close event
    // must not report an already reconnected role as disconnected.
    const open = this.state.getWebSockets().filter(p => p !== ws && p.readyState === 1);
    if (open.length === 1) open[0].send(presence(false));
    if (open.length === 0) await this.state.storage.deleteAlarm();
  }

  webSocketError(ws) {
    if (ws.readyState === 1) ws.close(4011, "Connection error");
    return this.webSocketClose(ws);
  }

  alarm() {
    for (const ws of this.state.getWebSockets()) {
      if (ws.readyState === 1 && Date.now() >= ws.deserializeAttachment().expires) ws.close(4001, "Session expired");
    }
  }
}
