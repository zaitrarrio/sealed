// Public OIDC client for the connected preview. Never import into the managed build.
// This identity has no authority to enroll devices, approve transfers or open a vault.
const ISSUER = "https://auth.gia.sh";
const SESSION = "__Host-sealed-user";
const PENDING = "__Host-sealed-authorization";
const HINT = "__Host-sealed-connected";
const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });
const now = () => Math.floor(Date.now() / 1000);
const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replaceAll("+","-").replaceAll("/","_").replace(/=+$/, "");
const random = () => b64url(crypto.getRandomValues(new Uint8Array(32)));
const decode = (s) => Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));

function response(status, data, cookies = []) {
  const headers = new Headers({
    "Cache-Control": "private, no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Content-Type": "application/json; charset=utf-8",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  });
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  if (status === 303) headers.set("Location", data);
  return new Response(status === 303 ? null : JSON.stringify(data), { status, headers });
}

function cookie(name, value = "", age = 0) {
  // Only the pending authorization needs to survive a top-level cross-site redirect.
  // HINT is a non-sensitive UI optimization, never an input to access decisions.
  const flags = name === PENDING ? "Lax" : "Strict";
  return `${name}=${value}; Path=/; Secure; SameSite=${flags}; Max-Age=${age}${name === HINT ? "" : "; HttpOnly"}`;
}

function getCookie(req, name) {
  const entries = (req.headers.get("cookie") ?? "").split(";").map(c => c.trim()).filter(c => c.startsWith(name + "="));
  return entries.length === 1 ? entries[0].slice(name.length + 1) : "";
}

async function upstream(path, fields) {
  const request = { redirect: "error", signal: AbortSignal.timeout(8000) };
  if (fields) Object.assign(request, { method: "POST", body: new URLSearchParams(fields) });
  const result = await fetch(ISSUER + path, request);
  if (!result.ok) throw new Error("Identity provider unavailable");
  return result;
}

// Accept only Gia ID tokens for this exact public client. No user-supplied discovery,
// key URLs, audience, or profile information. Check every /session read independently.
async function verify(token, client, nonce) {
  if (typeof token !== "string" || token.length > 3600 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) throw new Error("Bad token");
  const [head, body, signature] = token.split(".");
  const header = JSON.parse(dec.decode(decode(head)));
  if (header.alg !== "RS256" || header.typ !== "JWT" || !header.kid || header.crit !== undefined) throw new Error("Bad header");
  const { keys } = await (await upstream("/.well-known/jwks.json")).json();
  const jwk = keys.find(k => k.kid === header.kid && k.kty === "RSA" && k.use === "sig" && k.alg === "RS256");
  if (!jwk) throw new Error("Unknown signer");
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  if (!await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, decode(signature), enc.encode(head + "." + body))) throw new Error("Bad signature");
  const c = JSON.parse(dec.decode(decode(body)));
  const time = now();
  if (c.iss !== ISSUER || c.aud !== client || c.token_use !== "id" ||
      typeof c.sub !== "string" || !c.sub || c.sub.startsWith("svc:") ||
      typeof c.nonce !== "string" || !/^[\w-]{43}$/.test(c.nonce) || (nonce !== undefined && c.nonce !== nonce) ||
      !Number.isSafeInteger(c.exp) || !Number.isSafeInteger(c.iat) || c.iat > time + 30 ||
      c.exp <= time || c.exp <= c.iat || c.exp - c.iat > 900 ||
      (c.nbf !== undefined && (!Number.isSafeInteger(c.nbf) || c.nbf > time)) ||
      c.email_verified !== true || typeof c.email !== "string" || !/^[^\s@]+@[^\s@]+$/.test(c.email)) {
    throw new Error("Bad identity claims");
  }
  return { email: c.email, expiresAt: c.exp * 1000 };
}

async function begin(client, redirectUri, provider) {
  const verifier = random(), state = random(), nonce = random();
  const url = new URL("/oauth/authorize", ISSUER);
  url.search = new URLSearchParams({
    client_id: client, redirect_uri: redirectUri, response_type: "code", scope: "openid email",
    code_challenge_method: "S256", code_challenge: b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(verifier)))),
    state, nonce, ...(provider === "google" ? { provider: "google", prompt: "select_account" } : {}),
  });
  return response(200, { authorize: url.href }, [cookie(PENDING, [state, verifier, nonce, now()].join("."), 300)]);
}

async function finish(req, query, client, redirectUri) {
  const [state, verifier, nonce, started] = getCookie(req, PENDING).split(".");
  const clear = cookie(PENDING);
  const failed = () => response(303, "/sign-in?error=identity", [clear]);
  const code = query.get("code");
  if (![state, verifier, nonce].every(x => x?.length === 43 && /^[\w-]+$/.test(x)) ||
      !Number.isInteger(+started) || +started > now() || now() - Number(started) >= 300 ||
      query.getAll("state").length !== 1 || query.get("state") !== state ||
      query.has("error") || query.getAll("code").length !== 1 ||
      !code || code.length > 512 || !/^[\w.-]+$/.test(code)) return failed();
  try {
    const result = await upstream("/oauth/token", {
      grant_type: "authorization_code", client_id: client, redirect_uri: redirectUri, code, code_verifier: verifier,
    });
    const { id_token, refresh_token } = await result.json();
    // Gia may issue a refresh credential even for this short interactive session.
    // Do not persist it, send it to the browser or use it to renew silently.
    if (refresh_token) await upstream("/oauth/revoke", { token: refresh_token });
    const identity = await verify(id_token, client, nonce);
    const ttl = identity.expiresAt / 1000 - now();
    if (ttl <= 0) return failed();
    return response(303, "/sign-in", [clear, cookie(SESSION, id_token, ttl), cookie(HINT, "1", ttl)]);
  } catch {
    return failed();
  }
}

export async function handleIdentity(req, env) {
  const { origin, pathname, searchParams } = new URL(req.url);
  if (!pathname.startsWith("/auth/")) return null;
  const client = env.GIA_CLIENT_ID;
  const configured = origin.startsWith("https://") && origin === env.SEALED_ORIGIN &&
    typeof client === "string" && /^gia_[\w-]+$/.test(client);
  const reset = [cookie(SESSION), cookie(HINT)];
  if (!configured) return response(503, { configured: false });
  const redirectUri = origin + "/auth/callback";
  if (pathname === "/auth/callback" && req.method === "GET") return finish(req, searchParams, client, redirectUri);
  // Browser requests are same-origin fetches. A form or cross-site navigation
  // cannot send this custom header. Never grant cross-origin preflight access.
  if (req.headers.get("X-Sealed-SSO") !== "1" ||
      (req.headers.has("Origin") && req.headers.get("Origin") !== origin) ||
      (req.headers.has("Sec-Fetch-Site") && req.headers.get("Sec-Fetch-Site") !== "same-origin")) {
    return response(403, { error: "Invalid origin" });
  }
  if (pathname === "/auth/session" && req.method === "GET") {
    const token = getCookie(req, SESSION);
    if (!token) return response(200, { configured: true, user: null });
    try {
      return response(200, { configured: true, user: await verify(token, client) });
    } catch {
      return response(401, { configured: true, user: null }, reset);
    }
  }
  if (pathname === "/auth/logout" && req.method === "POST") {
    return response(200, { configured: true, user: null }, [...reset, cookie(PENDING)]);
  }
  if (pathname === "/auth/start" && req.method === "POST") {
    const provider = searchParams.get("provider");
    if (!["gia", "google"].includes(provider)) return response(400, { error: "Invalid provider" });
    return begin(client, redirectUri, provider);
  }
  return response(404, { error: "Unknown operation" });
}
