import { CodeError, claimCode, createReverseKeyOffer, parseCode, randomBytes, SoftwareAgreementKey, toB64url } from "@sealed/core";
import { describe, expect, it } from "vitest";
import { tierForMeasurement } from "../src/lib/capability";
import { sendModeChoice, sendModePath } from "../src/lib/mode-resolution";
import { inAppRouteFor, peekCode, takeCode } from "../src/lib/code-stash";
import { isSupportedFormat, toRgba } from "../src/lib/frame-convert";

const ORIGIN = "https://sealed.to";

describe("frame conversion", () => {
  it("unpacks padded BGRA rows into tight RGBA", () => {
    const w = 3;
    const h = 2;
    const stride = 16; // 12 bytes of pixels + 4 padding
    const src = new Uint8Array(stride * h).fill(0xee);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const p = y * stride + x * 4;
        src[p] = 10 * x; // B
        src[p + 1] = 100 + y; // G
        src[p + 2] = 200; // R
        src[p + 3] = 7; // A (ignored)
      }
    const img = toRgba(src, w, h, stride, "rgb-bgra-8-bit");
    expect(img.width).toBe(3);
    expect(img.height).toBe(2);
    expect([...img.data.slice(0, 4)]).toEqual([200, 100, 0, 255]);
    expect([...img.data.slice(20, 24)]).toEqual([200, 101, 20, 255]);
  });

  it("reads RGBA and packed RGB, and box-downsamples large frames", () => {
    const rgb = new Uint8Array([1, 2, 3, 5, 6, 7, 9, 10, 11, 13, 14, 15]);
    const one = toRgba(rgb, 2, 2, 6, "rgb-rgb-8-bit", 1);
    expect(one.width).toBe(1);
    expect([...one.data]).toEqual([7, 8, 9, 255]);
    const rgba = new Uint8Array([9, 8, 7, 0]);
    expect([...toRgba(rgba, 1, 1, 4, "rgb-rgba-8-bit").data]).toEqual([9, 8, 7, 255]);
  });

  it("rejects short buffers and unknown formats", () => {
    expect(() => toRgba(new Uint8Array(10), 4, 4, 16, "rgb-rgba-8-bit")).toThrow(/shorter/);
    expect(() => toRgba(new Uint8Array(64), 4, 4, 8, "rgb-rgba-8-bit")).toThrow(/bytesPerRow/);
    expect(isSupportedFormat("yuv-420-8-bit-video")).toBe(false);
    expect(isSupportedFormat("rgb-bgra-8-bit")).toBe(true);
  });
});

describe("capability tier", () => {
  it("defaults to T0 (platform QR detector) and offers grid tiers only when a pixel decode keeps up", () => {
    expect(tierForMeasurement(undefined)).toBe(0);
    expect(tierForMeasurement({ captureFps: 30, decodeMsPerFrame: 550 })).toBe(0);
    expect(tierForMeasurement({ captureFps: 30, decodeMsPerFrame: 90 })).toBe(1);
    expect(tierForMeasurement({ captureFps: 60, decodeMsPerFrame: 60 })).toBe(2);
    expect(tierForMeasurement({ captureFps: 120, decodeMsPerFrame: 40 })).toBe(3);
    expect(tierForMeasurement({ captureFps: 12, decodeMsPerFrame: 40 })).toBe(0);
  });
  it("offers grid tier 1 with the native decoder before any measurement, and follows a measurement after", () => {
    expect(tierForMeasurement(undefined, true)).toBe(1);
    expect(tierForMeasurement({ captureFps: 60, decodeMsPerFrame: 60 }, true)).toBe(2);
    expect(tierForMeasurement({ captureFps: 30, decodeMsPerFrame: 400 }, true)).toBe(0);
  });
});

describe("code stash and routing", () => {
  it("routes each code kind to its screen without putting the secret in the route", () => {
    const tid = randomBytes(16);
    const claim = claimCode(ORIGIN, tid, randomBytes(16));
    const route = inAppRouteFor(claim, [ORIGIN]);
    expect(route.startsWith(`/c/${toB64url(tid)}?ref=`)).toBe(true);
    expect(route).not.toContain("#");
    expect(route).not.toContain(claim.split("#")[1]!);
    const ref = route.split("ref=")[1]!;
    expect(peekCode(ref)).toBe(claim);
    expect(takeCode(ref)).toBe(claim);
    expect(takeCode(ref)).toBeNull();

    const rk = createReverseKeyOffer(ORIGIN, { agreement: new SoftwareAgreementKey() }, "Phone", 1);
    expect(inAppRouteFor(rk.code, [ORIGIN]).startsWith("/k?ref=")).toBe(true);
  });

  it("advertises AprilTag v3 in the reverse key only when the experiment is on (Phase 4)", () => {
    const apriltagOf = (code: string): boolean => {
      const parsed = parseCode(code, [ORIGIN]);
      expect(parsed.kind).toBe("reverse-key");
      if (parsed.kind !== "reverse-key") throw new Error("not a reverse key");
      return parsed.apriltag;
    };
    const off = createReverseKeyOffer(ORIGIN, { agreement: new SoftwareAgreementKey() }, "Phone", 1);
    const on = createReverseKeyOffer(ORIGIN, { agreement: new SoftwareAgreementKey() }, "Phone", 1, { apriltag: true });
    expect(apriltagOf(off.code)).toBe(false);
    expect(apriltagOf(on.code)).toBe(true);
    expect(apriltagOf(createReverseKeyOffer(ORIGIN, { agreement: new SoftwareAgreementKey() }, "Phone", 1, { apriltag: false }).code)).toBe(false);
  });

  it("rejects codes from untrusted origins", () => {
    const claim = claimCode("https://evil.example", randomBytes(16), randomBytes(16));
    expect(() => inAppRouteFor(claim, [ORIGIN])).toThrow(CodeError);
  });
});

describe("trusted code origins", () => {
  it("accepts a web client's codes only after its origin is trusted, and explains the rejection", async () => {
    const { acceptedOrigins, setTrustedOrigins, trustableOrigin } = await import("../src/lib/config");
    const { friendlyCodeError } = await import("../src/lib/routing");
    const lan = "http://192.168.1.10:5173";
    const code = claimCode(lan, randomBytes(16), randomBytes(16));
    setTrustedOrigins([]);
    let message = "";
    try {
      inAppRouteFor(code, acceptedOrigins());
    } catch (e) {
      message = friendlyCodeError(e);
    }
    expect(message).toBe(`That code was made by ${lan}, which this app does not trust yet.`);
    setTrustedOrigins([trustableOrigin(`${lan}/`)]);
    expect(inAppRouteFor(code, acceptedOrigins()).startsWith("/c/")).toBe(true);
    setTrustedOrigins([]);
  });

  it("trusts https anywhere but plain http only on local networks", async () => {
    const { trustableOrigin } = await import("../src/lib/config");
    expect(trustableOrigin("https://files.example.org/path")).toBe("https://files.example.org");
    expect(trustableOrigin("http://10.0.0.4:5173")).toBe("http://10.0.0.4:5173");
    expect(() => trustableOrigin("http://files.example.org")).toThrow(/https/);
    expect(() => trustableOrigin("not a url")).toThrow();
  });
});

describe("code layout", () => {
  it("stacks two codes in portrait, places them side by side in landscape, and makes a 2 × 2 grid of four", async () => {
    const { layoutCodes } = await import("../src/lib/frame-scheduler");
    const portrait = layoutCodes(2, 400, 800, 8);
    expect(portrait.map((s) => s.x)).toEqual([2, 2]); // 396-wide codes centred in 400
    expect(portrait[1]!.y).toBe(portrait[0]!.y + portrait[0]!.side + 8);
    expect(portrait[0]!.side).toBe(396);
    const landscape = layoutCodes(2, 800, 400, 8);
    expect(landscape[0]!.y).toBe(landscape[1]!.y);
    const four = layoutCodes(4, 800, 800, 8);
    expect(new Set(four.map((s) => s.x)).size).toBe(2);
    expect(new Set(four.map((s) => s.y)).size).toBe(2);
    expect(layoutCodes(1, 300, 500)[0]).toEqual({ x: 0, y: 100, side: 300 });
  });

  it("dualGridSlots sizes two grid codes by the placement gate, or null when they do not fit", async () => {
    const { dualGridSlots } = await import("../src/lib/frame-scheduler");
    // 1920×1080 device px (e.g. 640×360 CSS at dpr 3): T1 scale 7, side 868 device px = 289.3 CSS px.
    const wide = dualGridSlots(1, 640, 360, 3);
    expect(wide).not.toBeNull();
    expect(wide![0]!.y).toBe(wide![1]!.y);
    expect(wide![1]!.x).toBeGreaterThan(wide![0]!.x);
    expect(wide![0]!.side).toBeCloseTo((7 * 124) / 3, 6);
    // A 4:3 area fails the placement area test.
    expect(dualGridSlots(1, 341, 256, 3)).toBeNull();
  });
});

describe("send mode choice", () => {
  it("keeps an explicit choice and defaults to a private screen stream", () => {
    expect(sendModeChoice(undefined)).toBe("screen-secure");
    expect(sendModeChoice("nope")).toBe("screen-secure");
    expect(sendModePath(sendModeChoice(null))).toBe("/offline/send");
    expect(sendModeChoice("screen-open")).toBe("screen-open");
    expect(sendModePath(sendModeChoice("screen-open"))).toBe("/public-broadcast");
    expect(sendModeChoice("sound-secure")).toBe("sound-secure");
    expect(sendModePath("code")).toBe("/share");
    expect(sendModePath("screen-secure")).toBe("/offline/send");
  });
});
