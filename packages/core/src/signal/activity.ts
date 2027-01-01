/** Local presentation history. A status here is never proof of delivery or authority to release. */
export type SentStatus = "queued" | "claimed" | "released" | "delivered" | "failed" | "expired" | "cancelled";
export type FileActivity = {
  id: string;
  at: number;
  peer?: string;
  archived?: boolean;
  files?: string[];
} & ({ direction: "sent"; status: SentStatus; expiresAt?: number } | { direction: "received"; status: "opened" | "unread" });

export function activityFolder(row: FileActivity) {
  return row.archived ? "archive" : row.direction === "sent" ? "sent" : "inbox";
}

const progress: Record<SentStatus, number> = {
  queued: 1, claimed: 2, released: 3, delivered: 4, cancelled: 4, expired: 4, failed: 4,
};

/** Derive the end of availability without recording an unobserved relay event.
 * Keep the journal unchanged so a late delivery receipt can still win. */
export function activityWindow(history: FileActivity[], now: number) {
  let next = Infinity;
  const rows = history.map((row): FileActivity => {
    if (row.direction !== "sent" || progress[row.status] >= 4 || !row.expiresAt || !Number.isSafeInteger(row.expiresAt)) return row;
    if (row.expiresAt <= now) return { ...row, status: "expired" };
    next = Math.min(next, row.expiresAt);
    return row;
  });
  return { rows, next };
}

/** Paired deadlines can exceed the maximum delay of a single JS timer. */
export function scheduleActivityRefresh(next: number, refresh: () => void) {
  if (!Number.isFinite(next)) return;
  let timer: ReturnType<typeof setTimeout>;
  const schedule = () => {
    const remaining = next - Date.now();
    if (remaining <= 0) refresh();
    else timer = setTimeout(schedule, Math.min(remaining, 2_147_483_647));
  };
  schedule();
  return () => clearTimeout(timer);
}

/** Replayed mailbox/live events may arrive after opening or archiving. Never roll back state. */
export function mergeActivity(rows: FileActivity[], event: FileActivity): FileActivity[] {
  const index = rows.findIndex(row => row.id === event.id && row.direction === event.direction);
  const previous = rows[index];
  if (!previous) return [event, ...rows];
  if (previous.direction === "sent" && event.direction === "sent" &&
    progress[previous.status] >= progress[event.status]) return rows;
  if (previous.direction === "received" && previous.status === "opened" && event.status === "unread") return rows;
  const next = rows.slice();
  next[index] = { ...previous, ...event, at: previous.at };
  return next;
}

/** A secondary device may still need an owner copy. Suppress only on the original sender. */
export function incomingDeliveries<T extends { transfer_id: string; sender_fp: string }>(
  items: readonly T[], history: FileActivity[], owner: string | undefined,
): T[] {
  const sent = new Set(history.filter(row => row.direction === "sent" && row.peer).map(row => row.id));
  return items.filter(item => item.sender_fp !== owner || !sent.has(item.transfer_id));
}

export function unreadDeliveries(items: readonly { transfer_id: string; sender_fp: string; expires_at: number; created_at: number }[],
  history: FileActivity[], now: number) {
  const incoming = history.filter(item => item.direction === "received");
  const seen = new Set(incoming.map(item => item.id));
  const unread = incoming.filter(item => item.status === "unread" && !item.archived)
    .map(item => ({ id: item.id, peer: item.peer, at: item.at }));
  for (const item of items) {
    if (seen.has(item.transfer_id) || item.expires_at * 1000 <= now) continue;
    seen.add(item.transfer_id);
    unread.push({ id: item.transfer_id, peer: item.sender_fp, at: item.created_at * 1000 });
  }
  return unread.sort((a, b) => b.at - a.at);
}

/** Serialize the complete read-modify-write cycle even after a storage failure. */
export function activityStore(adapter: {
  read(key: string): Promise<FileActivity[] | undefined>;
  write(key: string, value: FileActivity[]): Promise<void>;
  exclusive(key: string, run: () => Promise<void>): Promise<void>;
}) {
  let pending = Promise.resolve();
  const subscribers = new Set<() => void>();
  const key = (owner: string) => "signal-activity-v1:" + owner;
  const read = async (owner: string) => await adapter.read(key(owner)) ?? [];
  function change(owner: string, update: (rows: FileActivity[]) => FileActivity[]) {
    const run = pending.then(() => adapter.exclusive(key(owner), async () => {
      const rows = await read(owner);
      const next = update(rows);
      if (next === rows) return;
      await adapter.write(key(owner), next);
      for (const subscriber of subscribers) subscriber();
    }));
    pending = run.catch(() => undefined);
    return run;
  }
  return {
    read,
    subscribe(fn: () => void) { subscribers.add(fn); return () => { subscribers.delete(fn); }; },
    record: (owner: string, event: FileActivity) => change(owner, rows => mergeActivity(rows, event)),
    archive: (owner: string, id: string, archived: boolean, direction: FileActivity["direction"] = "received") => change(owner, rows =>
      rows.map(row => row.direction === direction && row.id === id ? { ...row, archived } : row)),
  };
}
