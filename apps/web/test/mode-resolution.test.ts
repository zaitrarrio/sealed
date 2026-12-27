import { describe, expect, it } from "vitest";
import { resolveSendMode, sendModeChoice, sendModeLabel, sendModePath } from "../src/lib/mode-resolution";

describe("resolveSendMode", () => {
  it("defaults to direct when online", () => {
    expect(resolveSendMode({ online: true, allowRoom: false, preferOffline: false, anyoneWatching: false })).toBe("direct");
  });

  it("uses room when the multiple-people toggle is on", () => {
    expect(resolveSendMode({ online: true, allowRoom: true, preferOffline: false, anyoneWatching: false })).toBe("room");
  });

  it("falls back to airgap when offline", () => {
    expect(resolveSendMode({ online: false, allowRoom: false, preferOffline: false, anyoneWatching: false })).toBe("airgap");
  });

  it("uses broadcast when offline and anyone-watching", () => {
    expect(resolveSendMode({ online: false, allowRoom: false, preferOffline: true, anyoneWatching: true })).toBe("broadcast");
  });

  it("labels modes without jargon", () => {
    expect(sendModeLabel("direct")).not.toMatch(/SAS|DAK|Facet|CEK/i);
    expect(sendModeLabel("airgap")).toMatch(/screen/i);
  });

  it("keeps an explicit send choice and defaults to a private screen stream", () => {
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
