import { expect, it } from "vitest";
import { incomingDeliveries, activityStore, mergeActivity, unreadDeliveries, type FileActivity } from "../../src/signal/activity";

it("reconciles duplicate, expired and already opened arrivals across reconnects", () => {
  const item = { transfer_id: "a", sender_fp: "sender", expires_at: 7, created_at: 2 };
  const items = [item, item, { ...item, transfer_id: "b", expires_at: 5 }];
  expect(unreadDeliveries(items, [], 5000)).toEqual([{ id: "a", peer: "sender", at: 2000 }]);
  const event = { direction: "received", status: "opened", id: "a", at: 1 } as const;
  const rows = mergeActivity([event], { ...event, status: "unread", at: 9 });
  expect(unreadDeliveries(items, rows, 5000)).toEqual([]);
  expect(rows).toEqual([event]);
});

it("serializes history writes by direction, preserves terminal states and survives failed storage", async () => {
  const values = new Map<string, FileActivity[]>();
  let fail = true;
  const history = activityStore({
    exclusive: (_, run) => run(), read: async key => values.get(key),
    write: async (key, rows) => { if (fail) throw Error("quota"); values.set(key, rows); },
  });
  const sent = { direction: "sent", status: "delivered", id: "a", at: 9 } as const;
  await expect(history.record("one", sent)).rejects.toThrow("quota");
  fail = false;
  await Promise.all([history.record("one", sent), history.record("one", { ...sent, status: "queued" }),
    history.record("one", { id: "a", direction: "received", status: "opened", at: 10 }),
    history.archive("one", "a", true)]);
  expect(await history.read("two")).toEqual([]);
  expect(await history.read("one")).toEqual([expect.objectContaining({ archived: true }), sent]);
});

it("hides only the local sending device's paired self-copy", () => {
  const item = { transfer_id: "abc", sender_fp: "self" };
  const sent = { id: "abc", direction: "sent", status: "queued", at: 1, peer: "friend" } as const;
  expect(incomingDeliveries([item], [sent], "self")).toEqual([]);
  expect(incomingDeliveries([item], [], "self")).toEqual([item]);
  expect(incomingDeliveries([item], [sent], "friend")).toEqual([item]);
});
