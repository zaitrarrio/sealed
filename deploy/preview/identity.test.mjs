import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { handleIdentity } from "./identity.mjs";

const env = { SEALED_ORIGIN: "https://sealed.example.test", GIA_CLIENT_ID: "gia_preview_fixture" };
const auth = "https://auth.gia.sh";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), use: "sig", kid: "test", alg: "RS256" };
const time = () => Math.floor(Date.now() / 1000);
const request = (path, init = {}) => new Request(env.SEALED_ORIGIN + path, init);
const run = (path, method = "GET", cookie = "") => handleIdentity(request("/auth/" + path, {
  method, headers: { origin: env.SEALED_ORIGIN, "X-Sealed-SSO": "1", cookie }
}), env);
const jar = response => response.headers.getSetCookie().map(v => v.split(";")[0]).join("; ");

function makeToken(nonce, extra = {}, override = {}) {
  const jwtPart = x => Buffer.from(JSON.stringify(x)).toString("base64url");
  const header = jwtPart({ alg: "RS256", kid: "test", typ: "JWT", ...override });
  const payload = jwtPart({
    email: "test@example.test", email_verified: true, sub: "test", token_use: "id",
    iss: auth, aud: env.GIA_CLIENT_ID, iat: time(), exp: time() + 900, nonce, ...extra,
  });
  const input = header + "." + payload;
  return input + "." + sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url");
}

async function start(provider = "gia") {
  const result = await run("start?provider=" + provider, "POST");
  assert.equal(result.status, 200);
  const { authorize } = await result.json();
  const url = new URL(authorize);
  assert.equal(url.origin, auth);
  const args = Object.fromEntries(url.searchParams);
  assert.equal(args.code_challenge_method, "S256");
  assert.equal(args.redirect_uri, env.SEALED_ORIGIN + "/auth/callback");
  assert.equal(args.client_id, env.GIA_CLIENT_ID);
  assert.equal(args.scope, "openid email");
  assert.equal(args.provider, provider === "google" ? "google" : undefined);
  assert.equal(args.prompt, provider === "google" ? "select_account" : undefined);
  assert.match(result.headers.get("Set-Cookie"), /Secure; SameSite=Lax; Max-Age=300; HttpOnly/);
  return { args, pending: jar(result), path: "callback?code=test&state=" + args.state };
}

function issuer(t, args, idToken) {
  const operations = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(init.redirect, "error");
    assert.equal(new URL(url).origin, auth);
    const path = new URL(url).pathname;
    operations.push(path);
    if (path === "/oauth/token") {
      assert.equal(init.body.get("redirect_uri"), args.redirect_uri);
      assert.equal(init.body.get("code"), "test");
      const hash = createHash("sha256").update(init.body.get("code_verifier")).digest("base64url");
      assert.equal(hash, args.code_challenge);
      return Response.json({ id_token: idToken, access_token: "unshared", refresh_token: "revoked" });
    }
    if (path === "/oauth/revoke") {
      assert.equal(init.body.get("token"), "revoked");
      return Response.json({ ok: true });
    }
    assert.equal(path, "/.well-known/jwks.json");
    return Response.json({ keys: [jwk] });
  });
  return operations;
}

test("explicit opt-in only, isolated origin, same-origin API, public app fallback", async () => {
  assert.equal(await handleIdentity(request("/offline/receive"), env), null);
  assert.equal((await handleIdentity(request("/auth/session"), {})).status, 503);
  assert.equal((await handleIdentity(new Request("https://other.example.test/auth/session"), env)).status, 503);
  assert.equal((await handleIdentity(request("/auth/start?provider=gia", { method: "POST" }), env)).status, 403);
  assert.equal((await handleIdentity(request("/auth/logout", { method: "POST", headers: {
    "X-Sealed-SSO": "1", origin: "https://other.example.test",
  }}), env)).status, 403);
  assert.equal((await run("start?provider=unknown", "POST")).status, 400);
  assert.equal((await run("logout")).status, 404);
  const result = await run("session");
  assert.equal(result.headers.get("Cache-Control"), "private, no-store");
  assert.deepEqual(await result.json(), { configured: true, user: null });
});

test("Gia Auth with PKCE, one-use grant, fresh ID verification and local disconnect", async t => {
  const { args, pending, path } = await start("google");
  const token = makeToken(args.nonce);
  const operations = issuer(t, args, token);
  const result = await run(path, "GET", pending);
  assert.equal(result.status, 303);
  assert.equal(result.headers.get("location"), "/sign-in");
  assert.match(result.headers.get("set-cookie"), /__Host-sealed-user=[\w.-]+; Path=\/; Secure; SameSite=Strict; Max-Age=\d+; HttpOnly/);
  assert.doesNotMatch(jar(result), /unshared|revoked/);
  assert.deepEqual(operations, ["/oauth/token", "/oauth/revoke", "/.well-known/jwks.json"]);
  const session = await run("session", "GET", jar(result));
  const { user } = await session.json();
  assert.deepEqual(Object.keys(user), ["email", "expiresAt"]);
  assert.equal(user.email, "test@example.test");
  assert.ok(user.expiresAt > Date.now());
  assert.equal(operations.length, 4);
  const signedOut = await run("logout", "POST", jar(result));
  assert.ok(signedOut.headers.getSetCookie().every(c => c.includes("Max-Age=0")));
  assert.equal((await (await run("session", "GET", jar(signedOut))).json()).user, null);
});

test("state, expiry and duplicate callback values fail before exchange", async t => {
  const { args, pending, path } = await start();
  const operations = issuer(t, args, makeToken(args.nonce));
  for (const [uri, cookie] of [
    [path, ""], [path, pending + "; " + pending], [path, pending.replace(/\.\d+$/, ".0")],
    [path + "&code=again", pending], [path + "&state=wrong", pending], [path + "&error=denied", pending], [path + "x", pending],
  ]) {
    const result = await run(uri, "GET", cookie);
    assert.equal(result.headers.get("Location"), "/sign-in?error=identity");
    assert.doesNotMatch(jar(result), /__Host-sealed-user/);
  }
  assert.equal(operations.length, 0);
});

test("only signed ID tokens for this issuer, client, user and transaction", async t => {
  const { args, pending, path } = await start();
  for (const [name, claims, header] of [
    ["issuer", { iss: "https://other.example" }], ["audience", { aud: "other" }], ["nonce", { nonce: "x".repeat(43) }],
    ["unverified email", { email_verified: false }], ["expired", { exp: time() }], ["future", { iat: time() + 100 }],
    ["wrong token", { token_use: "access" }], ["service", { sub: "svc:other" }], ["alg", {}, { alg: "none" }],
    ["unknown key", {}, { kid: "missing" }], ["signature", {}],
  ]) {
    await t.test(name, async ctx => {
      let token = makeToken(args.nonce, claims, header);
      if (name === "signature") token = token.slice(0, -8) + "AA";
      issuer(ctx, args, token);
      const result = await run(path, "GET", pending);
      assert.equal(result.headers.get("Location"), "/sign-in?error=identity");
      assert.doesNotMatch(jar(result), /__Host-sealed-user/);
    });
  }
});

test("a broken provider or forged UI hint cannot create a verified session", async t => {
  t.mock.method(globalThis, "fetch", async () => { throw new Error("unavailable"); });
  const { pending, path } = await start();
  assert.equal((await run(path, "GET", pending)).headers.get("Location"), "/sign-in?error=identity");
  const hint = "__Host-sealed-connected=1";
  assert.equal((await (await run("session", "GET", hint)).json()).user, null);
  assert.equal((await run("session", "GET", hint + "; __Host-sealed-user=x.y.z")).status, 401);
});
