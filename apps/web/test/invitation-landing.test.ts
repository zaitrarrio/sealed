import { describe, expect, it, vi } from "vitest";
import { InvitationLanding } from "../src/lib/invitation-landing";

const id = "A".repeat(22);
const secret = "B".repeat(21) + "A";
const link = "https://sealed.example/i/" + id + "#" + secret;

describe("invitation bootstrap", () => {
  it("strips the fragment before unlock and persists it only for its own route", async () => {
    const landing = new InvitationLanding();
    const history = { state: { idx: 1 }, replaceState: vi.fn() };
    const workspace = { capture: vi.fn(async (_link: string, expected: string) => expected) };
    landing.scrub(new URL(link), history);
    expect(history.replaceState).toHaveBeenCalledWith(history.state, "", "/i/" + id);
    expect(JSON.stringify(history.replaceState.mock.calls)).not.toContain(secret);
    await landing.persist("Z".repeat(22), workspace);
    expect(workspace.capture).not.toHaveBeenCalled();
    workspace.capture.mockRejectedValueOnce(new Error("storage unavailable"));
    await expect(landing.persist(id, workspace)).rejects.toThrow("storage unavailable");
    await Promise.all([landing.persist(id, workspace), landing.persist(id, workspace)]);
    await landing.persist(id, workspace);
    expect(workspace.capture).toHaveBeenCalledTimes(2);
    expect(workspace.capture).toHaveBeenCalledWith(link, id);
  });

  it("forgets an unpersisted link on expiry and leaves unrelated routes intact", async () => {
    vi.useFakeTimers();
    try {
      const landing = new InvitationLanding();
      const history = { state: null, replaceState: vi.fn() };
      const workspace = { capture: vi.fn(async () => id) };
      landing.scrub(new URL(link.replace("/i/", "/c/")), history);
      expect(history.replaceState).not.toHaveBeenCalled();
      landing.scrub(new URL(link), history);
      vi.advanceTimersByTime(60 * 60_000);
      await landing.persist(id, workspace);
      expect(workspace.capture).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
});
