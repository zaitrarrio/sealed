import { IDBFactory } from "fake-indexeddb";
import { beforeAll, expect, it } from "vitest";
import { activityHistory, archiveDelivery } from "../src/lib/activity";
import { persistDelivery, removeLocalCopy, reopenDelivery } from "../src/lib/delivery-cache";
import { closeDb, kvCompareAndSet, kvGet, kvSet } from "../src/lib/idb";
import { session } from "../src/lib/session";

beforeAll(async () => {
  await closeDb();
  globalThis.indexedDB = new IDBFactory();
  session.start();
  await new Promise<void>((resolve, reject) => {
    const off = session.subscribe(() => {
      const state = session.getSnapshot();
      if (state.status === "loading") return;
      off();
      if (state.status === "ready") resolve();
      else reject(new Error("Could not initialize local device"));
    });
  });
});

it("publishes just one competing catalog generation and preserves it on an aborted edit", async () => {
  const write = (revision: number) => kvCompareAndSet<number>("revision", old => old === undefined, revision);
  const results = await Promise.all([write(1), write(2)]);
  expect(results.filter(Boolean)).toHaveLength(1);
  const generation = await kvGet<number>("revision");
  await expect(kvCompareAndSet("revision", () => { throw Error("stale"); }, 3)).rejects.toThrow("stale");
  expect(await kvGet<number>("revision")).toBe(generation);
});

it("persists a verified anonymous delivery without a plaintext filename, rejects substitution and retains archived history", async () => {
  const bytes = new Uint8Array([0, 19, 241, 255]);
  const path = "local-synthetic-example.bin";
  const file = { path, size: bytes.length, mediaType: "application/octet-stream", blob: async () => new Blob([bytes]) };
  expect(await persistDelivery("one", [file])).toBe(true);
  const record = await kvGet("signal-received-v1:local:one");
  expect(JSON.stringify(record)).not.toContain(path);
  await kvSet("signal-received-v1:local:other", record);
  await expect(reopenDelivery("other")).rejects.toThrow("Wrong delivery");
  await closeDb();
  const [restored] = await reopenDelivery("one");
  expect(restored?.path).toBe(path);
  expect(new Uint8Array(await (await restored!.blob()).arrayBuffer())).toEqual(bytes);
  await archiveDelivery("one", true);
  await removeLocalCopy("one");
  await expect(reopenDelivery("one")).rejects.toThrow("No local copy");
  expect(await activityHistory("local")).toContainEqual(expect.objectContaining({ id: "one", archived: true }));
});

it("does not read an oversized file into memory or lose its delivery history", async () => {
  const file = { path: "oversized.bin", mediaType: "application/octet-stream", size: 8 * 1024 * 1024 + 1,
    blob: async (): Promise<Blob> => { throw Error("Unexpected read"); } };
  expect(await persistDelivery("big", [file])).toBe(false);
  await expect(reopenDelivery("big")).rejects.toThrow("No local copy");
  expect(await activityHistory("local")).toContainEqual(expect.objectContaining({ id: "big", status: "opened" }));
});
