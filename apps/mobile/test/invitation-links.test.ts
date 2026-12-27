import { invitationCode, randomBytes, toB64url } from "@sealed/core";
import { describe, expect, it, vi } from "vitest";
import { inAppRouteFor, peekCode, takeCode } from "../src/lib/code-stash";
import { redirectSystemPath } from "../app/+native-intent";
import { openInvitationComposer } from "../src/lib/invitation-composer";
import { codeOrigin } from "../src/lib/config";

describe("invitation handoff", () => {
  it("never displays a rejected native composer URI with the invitation secret", async () => {
    const link = invitationCode(codeOrigin(), toB64url(randomBytes(16)), randomBytes(16));
    for (const channel of ["sms", "email"] as const) {
      const result = await openInvitationComposer(channel, link, false, async (url) => {
        throw new Error("Could not open URL " + url);
      }).catch((e: Error) => e.message);
      expect(result).toContain("Copy the pairing link");
      expect(result).not.toContain(link.split("#")[1]!);
      expect(result).not.toContain("body=");
    }
  });

  it("keeps the fragment out of cold-start navigation and allows a single read", () => {
    const id = toB64url(randomBytes(16));
    const code = invitationCode(codeOrigin(), id, randomBytes(16));
    const path = redirectSystemPath({ path: code, initial: true })!;
    expect(path.startsWith("/i/" + id + "?ref=")).toBe(true);
    expect(path).not.toContain(code.split("#")[1]!);
    const ref = path.split("=")[1];
    expect(peekCode(ref)).toBe(code);
    expect(takeCode(ref)).toBe(code);
    expect(takeCode(ref)).toBeNull();
  });

  it("rejects unknown hosts, noncanonical secrets and custom-scheme fragments", () => {
    const id = toB64url(randomBytes(16));
    const code = invitationCode("https://example.invalid", id, randomBytes(16));
    expect(redirectSystemPath({ path: code, initial: false })).toBe("/unknown-code");
    expect(redirectSystemPath({ path: "sealed://i/" + id + "#secret", initial: true })).toBe("/unknown-code");
    expect(() => inAppRouteFor(code + "=", ["https://example.invalid"])).toThrow();
  });

  it("expires on read even when no further code was scanned", () => {
    vi.useFakeTimers();
    try {
      const code = invitationCode(codeOrigin(), toB64url(randomBytes(16)), randomBytes(16));
      const ref = inAppRouteFor(code, [codeOrigin()]).split("=")[1];
      vi.advanceTimersByTime(600_000);
      expect(peekCode(ref)).toBeNull();
      expect(takeCode(ref)).toBeNull();
    } finally { vi.useRealTimers(); }
  });
});
