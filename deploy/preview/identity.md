# Connected identity for the Sealed preview

The standard client offers account sign-in at `/sign-in`. A person can continue through Gia Auth or select Google via Gia. Gia must return a verified email. The Sealed header then shows an account link, with the email and session deadline on the account page. **Disconnect this account** clears the Sealed browser session. The upstream Gia session and local device enrollment survive disconnect.

## Boundaries

- Keep `VITE_SEALED_SSO` unset for disconnected installations. Build the isolated enterprise client with its existing managed entry. This module is intended only for the connected preview Worker.
- Signed-in identity is optional. It confers no relay, organization, recovery, hardware, signing or vault permissions. Existing passkey approvals, pairings and local workspace unlocks still apply. No account sign-in is required to receive a file.
- An administrator can disable the connected feature by removing `GIA_CLIENT_ID` and rebuilding the standard client without `VITE_SEALED_SSO=1`. No additional organization identity providers or membership checks are configured here.

## Deployment

1. Register one public client with Gia Identity for the preview HTTPS origin. Supply the exact redirect URI `https://sealed-preview.gialabs.sh/auth/callback`, response type `code`, grant type `authorization_code`, token endpoint authentication method `none`, and scopes `openid` and `email`. Reuse this registration across preview updates. A different origin requires a matching registration.
2. Set Worker text bindings `SEALED_ORIGIN` to the exact HTTPS origin without a trailing slash and `GIA_CLIENT_ID` to the public client ID. Keep all other callback targets disabled. Build the standard web client with `VITE_SEALED_SSO=1`.
3. Route `/auth/*` to the Worker before assets, redirects or SPA fallback. Return the response from `await handleIdentity(request, env)` when non-null. Preserve redirects, no-store headers and all Set-Cookie values. Exclude request cookies, callback parameters and authentication payloads from logs and downstream proxy requests. The identity endpoints require no cross-origin browser requests.
4. Test a clean sign-in, canceled authorization, expired session and disconnect. Verify a first receive and a local unlock with the identity service unavailable. Use synthetic transfer data only.

## Protocol and checks

The Worker initiates an authorization code exchange with PKCE S256, a browser-bound state value and a fresh nonce. A five-minute, Secure, HttpOnly pending cookie accompanies the return navigation. The Worker requests no offline scope. It revokes a refresh credential if Gia returns one, discards the access token and verifies the signed Gia ID token against the fixed issuer’s public keys. It checks issuer, audience, token type, time limits, nonce, subject and verified email. The short-lived ID token stays in a Secure, HttpOnly, SameSite=Strict host cookie. A separate non-sensitive hint avoids checking an account on every signed-out page. It cannot establish identity.

Session reads revalidate the signed ID token. The response exposes only the verified email and expiration time. The maximum session lifetime is 15 minutes. Disconnect clears the browser cookies locally. The application does not maintain a centralized revocation registry. Any future workflow granting an organization privilege needs explicit current membership, role and revocation checks before each privileged action.

Run `node --test deploy/preview/identity.test.mjs` from the repository root. These tests use an ephemeral signing key, simulated provider endpoints and synthetic accounts. They do not exercise a live user’s credentials.

## Signal preview boundary

The preview account session supplies an optional account identity. Device enrollment, passkey prompts, signed invitations, file approvals and custodian votes still use their own keys. The local relay needs a matching WebAuthn RP ID, allowed origin and code origin. Preview app links require matching association files on that exact host. Build the assets locally with `bash deploy/preview/build.sh` and run `node --test deploy/preview/identity.test.mjs`. These checks do not exercise hosted provider login. Keep production bindings and credentials outside this exercise. See the [upgrade order](../../docs/signal-release.md).

The preview build emits an empty Android association list if the source still contains the placeholder fingerprint. This deliberately leaves verified Android links disabled on that host. The preview response for the extensionless Apple association file must use `application/json`. Check actual release identifiers and signing digests before enabling app links.

After traffic switches, the read-only `apps/web/e2e/preview-ready.mjs --once` check looks for Scan to receive, the preview relay and full revision in assets, and the short revision in the identity drawer. The separate hosted transfer workflow writes synthetic accounts, cards and deliveries.
