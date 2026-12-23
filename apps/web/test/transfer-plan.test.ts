import { describe, expect, it } from "vitest";
import { SEND_MODES } from "../src/lib/mode-resolution";
import { methods, transferPlan } from "../src/routes/transfer-plan";

describe("Transfer workspace", () => {
  it.each(SEND_MODES)("receives privately on a fresh start with %s saved", (mode) => {
    const plan = transferPlan(new URLSearchParams(), mode);
    expect(plan.direction).toBe("receive");
    expect(plan.step.path).toBe("/offline/receive");
    expect(plan.saved).toBe(mode);
  });

  it.each([
    ["optical", "/offline/receive", "/offline/send"],
    ["sound", "/acoustic/receive", "/acoustic/send"],
    ["contact", "/inbox", "/contacts"],
    ["packet", "/enterprise?direction=receive", "/enterprise?direction=send"],
    ["code", "/receive", "/share"],
  ])("keeps %s decisions bound to their direction", (method, receive, send) => {
    expect(transferPlan(new URLSearchParams({ method, direction: "receive" }), "code").step.path).toBe(receive);
    const plan = transferPlan(new URLSearchParams({ method, direction: "send" }), "sound-open");
    expect(plan.step.path).toBe(send);
  });

  it("never resolves a stale method, injected URL or saved public preference to a broadcast", () => {
    for (const mode of SEND_MODES) {
      for (const method of [...methods, "screen-open", "sound-open", "/send", "constructor"]) {
        const { step } = transferPlan(new URLSearchParams({ method, direction: "send" }), mode);
        expect(step.path).not.toMatch(/^(\/send$|.*broadcast)/);
        expect(step.preference ?? "").not.toMatch(/-open/);
      }
    }
  });

  it("uses the saved channel when a sender first opens the workspace", () => {
    expect(transferPlan(new URLSearchParams("direction=send"), "sound-open").step.path).toBe("/acoustic/send");
    expect(transferPlan(new URLSearchParams("direction=send"), "code").step.path).toBe("/share");
    expect(transferPlan(new URLSearchParams("direction=invalid"), "code").step.path).toBe("/offline/receive");
  });
});
