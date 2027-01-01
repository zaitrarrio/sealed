import { expect, it, vi } from "vitest";
import { activityFolder, scheduleActivityRefresh, activityWindow, incomingDeliveries, activityStore, mergeActivity, unreadDeliveries, type FileActivity } from "../../src/signal/activity";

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

it("projects deadlines without overwriting receipts or inferring expiry for old sends", () => {
  const sent = { id: "x", at: 1, direction: "sent", status: "queued", expiresAt: 100 } as const;
  const claimed = mergeActivity([sent], { id: "x", at: 3, direction: "sent", status: "claimed" });
  expect(activityWindow(claimed, 99).next).toBe(100);
  expect(activityWindow(claimed, 100).rows[0]?.status).toBe("expired");
  expect(claimed[0]?.status).toBe("claimed");
  const delivered = mergeActivity(claimed, { ...sent, status: "delivered" });
  const legacy = { direction: "sent", status: "queued", at: 1, id: "old" } as const;
  const rows = [...delivered, legacy, { ...sent, id: "y", status: "cancelled" as const }];
  expect(activityWindow(rows, 200)).toEqual({ rows, next: Infinity });
});

it("wakes once for a 30-day deadline and cancels superseded timers", () => {
  vi.useFakeTimers();
  try {
    const duration = 30 * 86400000;
    const wake = vi.fn();
    scheduleActivityRefresh(Date.now() + duration, wake);
    scheduleActivityRefresh(Date.now() + 100, wake)?.();
    vi.advanceTimersByTime(duration - 1);
    expect(wake).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(wake).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});

it("archives by direction, preserves later status and restores to the original folder", async () => {
  let rows: FileActivity[] = [];
  const store = activityStore({
    read: async () => rows, write: async (_, next) => { rows = next; },
    exclusive: (_, run) => run(),
  });
  const sent = { id: "shared", direction: "sent", at: 10, status: "queued" } as const;
  await store.record("one", sent);
  await store.record("one", { id: sent.id, direction: "received", at: 11, status: "unread" });
  await store.archive("one", sent.id, true, "sent");
  await store.record("one", { ...sent, status: "delivered" });
  expect(rows.map(activityFolder)).toEqual(["inbox", "archive"]);
  expect(unreadDeliveries([], rows, 20)).toHaveLength(1);
  await store.archive("one", sent.id, true);
  await store.archive("one", sent.id, false, "sent");
  expect(rows.map(activityFolder)).toEqual(["archive", "sent"]);
  expect(rows[1]?.status).toBe("delivered");
  expect(unreadDeliveries([], rows, 20)).toHaveLength(0);
});
