import { useEffect, useState } from "react";
import { usePairingInbox } from "./pairing-inbox";
import { useSession } from "./session";
import { listVaultTasks } from "./vault-picker";

/** Only server or signed local state produces tasks. Polls also remove expired items. */
export function useTasks() {
  const pairing = usePairingInbox();
  const { active, presence } = useSession();
  const [vaults, setVaults] = useState<Awaited<ReturnType<typeof listVaultTasks>>>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!active) return;
    let alive = true;
    let running = false;
    const sync = async () => {
      if (running) return;
      running = true;
      try {
        const tasks = await listVaultTasks();
        if (alive) { setVaults(tasks); setError(""); }
      } catch {
        if (alive) setError("Could not refresh vault requests.");
      } finally { running = false; }
    };
    void sync();
    const off = presence?.on(frame => { if (frame.type === "mailbox") void sync(); });
    const timer = setInterval(sync, 15000);
    return () => { alive = false; clearInterval(timer); off?.(); };
  }, [active, presence]);
  return {
    error: error || pairing.error,
    items: [
      ...vaults.map(v => ({ ...v, id: "vault:" + v.id, url: "/vaults?id=" + encodeURIComponent(v.id), actionable: true })),
      ...pairing.items.map(i => ({ ...i, id: "pair:" + i.id, url: "/i/" + encodeURIComponent(i.id) })),
    ],
  };
}
