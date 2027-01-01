import { activityStore, activityWindow, scheduleActivityRefresh, type FileActivity, type SentStatus } from "@sealed/core";
import { useEffect, useMemo, useState } from "react";
import { kvGet, kvSet } from "./idb";
import { session, useSession } from "./session";

const journal = activityStore({
  read: kvGet, write: kvSet,
  exclusive: async (key, run) => { await (navigator.locks ? navigator.locks.request(key, run) : run()); },
});
const owner = () => session.getSnapshot().profile.fingerprint ?? "local";

export const activityHistory = (fingerprint: string) => journal.read(fingerprint);

export function recordSent(id: string, status: SentStatus, peer?: string, expiresAt?: number) {
  return journal.record(owner(), { direction: "sent", id, status, at: Date.now(), ...(expiresAt && { expiresAt }), ...(peer && { peer }) });
}

export function recordReceived(id: string, peer?: string, unread = false, files?: string[]) {
  return journal.record(owner(), { direction: "received", status: unread ? "unread" : "opened", id,
    at: Date.now(), ...(peer && { peer }), ...(files && { files }) });
}

export function archiveDelivery(id: string, archived: boolean, direction: FileActivity["direction"] = "received") {
  return journal.archive(owner(), id, archived, direction);
}

export function useActivity() {
  const { profile } = useSession();
  const [history, setHistory] = useState<FileActivity[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    let version = 0;
    const load = () => {
      const id = ++version;
      journal.read(owner()).then(rows => {
        if (id === version) { setHistory(rows); setError(""); }
      }, () => { if (id === version) setError("Could not load local history."); });
    };
    load();
    const off = journal.subscribe(load);
    window.addEventListener("focus", load);
    return () => { ++version; off(); window.removeEventListener("focus", load); };
  }, [profile.fingerprint]);
  const [clock, tick] = useState(0);
  const { rows, next } = useMemo(() => activityWindow(history, Date.now()), [history, clock]);
  useEffect(() => scheduleActivityRefresh(next, () => tick(n => n + 1)), [next]);
  return { history: rows, error };
}
