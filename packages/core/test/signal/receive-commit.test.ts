import { expect, it, vi } from "vitest";
import {
  commitHybridDownload, commitLiveDownload, liveDeliveryId, releaseNativeSink, retryHybridAcknowledgements, stagedReceive,
} from "../../src/signal/receive-commit";

it("never acknowledges a hybrid delivery before durable replay protection succeeds", async () => {
  const acknowledge = vi.fn(async (_id: string) => undefined);
  const failed = async () => { throw new Error("storage quota"); };
  await expect(commitHybridDownload("a", failed, acknowledge)).rejects.toThrow("storage quota");
  expect(acknowledge).not.toHaveBeenCalled();
  const events: string[] = [];
  await commitHybridDownload("a", async id => {
    await Promise.resolve();
    events.push("commit " + id);
  }, async id => { events.push("ack " + id); });
  expect(events).toEqual(["commit a", "ack a"]);
});

it("keeps verified files on a lost ACK and retries only committed mailbox entries", async () => {
  const handled: string[] = [];
  const offline = async () => { throw Error("offline"); };
  await commitHybridDownload("a", id => { handled.push(id); }, offline);
  await expect(commitHybridDownload("b", undefined, offline)).rejects.toThrow("offline");
  const ack = vi.fn(async (_id: string) => undefined);
  const entries = ["a", "b", "a"].map(transfer_id => ({ transfer_id }));
  const hidden = retryHybridAcknowledgements(entries, [...handled, "not-listed"], ack);
  expect([...hidden]).toEqual(["a"]);
  expect(ack.mock.calls).toEqual([["a"]]);
});

it("preserves staging across navigation while ACK or cache writes are pending", async () => {
  const sink = { discard: vi.fn(async () => undefined) };
  const job = stagedReceive(sink);
  job.assertAttached();
  await commitHybridDownload("a", () => undefined, async () => { job.detach(); });
  expect(job.attached).toBe(false);
  expect(sink.discard).not.toHaveBeenCalled();
  job.finish();
  job.detach();
  expect(sink.discard).toHaveBeenCalledTimes(1);
});

it("stops unverified downloads when detached and keeps completed files while visible", () => {
  const sink = { discard: vi.fn(async () => undefined) };
  const cancelled = stagedReceive(sink);
  cancelled.detach();
  expect(cancelled.assertAttached).toThrow("cancelled");
  cancelled.finish();
  expect(sink.discard).toHaveBeenCalledTimes(1);
  const complete = stagedReceive(sink);
  complete.finish();
  expect(sink.discard).toHaveBeenCalledTimes(1);
  complete.detach();
  expect(sink.discard).toHaveBeenCalledTimes(2);
});

it("never deletes indexed native files on Live dismissal or detach", () => {
  const sink = { discard: vi.fn(async () => undefined) };
  releaseNativeSink(sink, true);
  expect(sink.discard).not.toHaveBeenCalled();
  releaseNativeSink(sink, false);
  expect(sink.discard).toHaveBeenCalledTimes(1);
});

it("uses the verified transfer ID for completed Live history across transport sessions", () => {
  const live = { id: "rtc", status: "receiving", manifest: { transferId: new Uint8Array(16) } };
  expect(liveDeliveryId(live)).toBe("rtc");
  const done = { ...live, status: "done" };
  expect(liveDeliveryId(done)).toBe("AAAAAAAAAAAAAAAAAAAAAA");
  expect(liveDeliveryId({ ...done, id: "another-rtc" })).toBe(liveDeliveryId(done));
});

it("keeps a verified Live sink through disconnect while the replay write is in flight", async () => {
  const sink = { discard: vi.fn(async () => undefined) };
  const pending = new Map([["rtc", sink]]);
  let release!: () => void;
  const replay = new Promise<void>(resolve => { release = resolve; });
  const commit = commitLiveDownload(pending, "rtc", sink, () => replay);
  // Disconnect occurs while persistence is blocked.
  await pending.get("rtc")?.discard();
  pending.delete("rtc");
  release();
  await expect(commit).resolves.toBe(true);
  expect(sink.discard).not.toHaveBeenCalled();
  const duplicate = vi.fn(async () => undefined);
  await expect(commitLiveDownload(pending, "rtc", sink, duplicate)).resolves.toBe(false);
  expect(duplicate).not.toHaveBeenCalled();
});

it("cleans up a Live sink if replay persistence fails before ACK", async () => {
  const sink = { discard: vi.fn(async () => undefined) };
  const pending = new Map([["rtc", sink]]);
  await expect(commitLiveDownload(pending, "rtc", sink, async () => {
    throw new Error("quota");
  })).rejects.toThrow("quota");
  expect(pending.size).toBe(0);
  expect(sink.discard).toHaveBeenCalledTimes(1);
});
