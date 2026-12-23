import type { AuditEntry } from "@sealed/core/enterprise/audit";
import type { Vault } from "@sealed/core/enterprise/vault";
import type { InboxRow } from "../components/InboxView";
import type { Case, Shelf } from "./vault-book";
import { vaultStatus } from "./vault-status";
import { active, type Profile } from "./workspace";

const actions = { open: "Open file", renew: "Renew lease", rotate: "Replace custodians", recover: "Emergency recovery" };
const short = (id: string) => id.slice(0, 10);

type LocalTask = InboxRow & { needsAction: boolean; at: number };
type CustodyTask = LocalTask & { vault: Vault } & (
  | { kind: "request"; entry: Case; progress: ReturnType<typeof vaultStatus>; trusted: boolean }
  | { kind: "lease" }
);
export type Task = CustodyTask | LocalTask & { kind: "receipt"; event: AuditEntry["event"] };

/** A view of the existing encrypted shelf. Never persist a second copy, or infer a remote approval. */
export function custodyTasks(profile: Profile, label: (id: string) => string, now: number) {
  const tasks: CustodyTask[] = [];
  const me = profile.device.public.id;
  const enrolled = new Set(active(profile, now).map(d => d.id));
  for (const { vault, cases } of (profile.vaults ?? []) as Shelf) {
    const base = [me, vault.id, vault.revision].join("/");
    const title = (vault.circle ? "Circle Vault" : "Data Vault") + " · " + short(vault.id);
    let renewing = false;
    for (const entry of cases) {
      const { request, votes } = entry;
      const progress = vaultStatus(vault, entry, now);
      if (request.action === "renew" && !progress.stopped) renewing = true;
      const trusted = [me, vault.owner.id, request.requester.id, ...votes.map(v => v.voter)].every(id => enrolled.has(id));
      const canVote = vault.holders.some(h => h.id === me) && !votes.some(v => v.voter === me);
      const needsAction = !progress.stopped && trusted && (progress.ready ? request.requester.id === me : canVote);
      tasks.push({
        key: base + "/" + request.id, kind: "request", vault, entry, progress, trusted, needsAction,
        at: request.createdAt, title: actions[request.action] + " · " + title,
        context: label(request.requester.id) + " · " + progress.approvals + " of " + vault.threshold + " required approvals",
        status: progress.stopped || (!trusted ? "Recheck devices" : needsAction ?
          (progress.ready ? "Ready to review" : "Your decision needed") : progress.caption),
        tone: progress.stopped ? progress.stopped === "Completed" ? "quiet" : "blocked" :
          !trusted ? "blocked" : needsAction ? "attention" : "quiet",
      });
    }
    // Give the owner a full request window to renew. An expired Circle can still be renewed.
    if (vault.circle && vault.owner.id === me && vault.leaseUntil !== null && !renewing &&
      vault.leaseUntil - now <= 30 * 60_000) {
      tasks.push({
        key: base + "/lease", kind: "lease", vault, at: vault.updatedAt, needsAction: enrolled.has(me),
        title: "Lease renewal · " + title, context: "Fresh approvals including the owner are required.",
        status: now >= vault.leaseUntil ? "Lease expired" : "Lease ending", tone: "attention",
      });
    }
  }
  return tasks.sort((a, b) => Number(b.needsAction) - Number(a.needsAction) || b.at - a.at);
}

export function pendingTasks(profile: Profile) {
  return custodyTasks(profile, () => "", Date.now()).filter(t => t.needsAction).length;
}

/** The full log, including unlocks, enrollment and trials, remains in Review. */
export function receiptTasks(log: AuditEntry[]): Task[] {
  return log.filter(({ event }) => !["enroll", "revoke", "lock", "unlock", "trial"].includes(event.action))
    .reverse().map(({ event }) => ({
      key: [event.actor, "receipt", event.sequence, event.request].join("/"),
      kind: "receipt", event, needsAction: false, at: event.time,
      title: "Signed receipt #" + event.sequence + " · " + event.action,
      context: "This device · " + event.policy,
      status: event.reason === "ok" ? "Recorded" : event.reason, tone: event.reason === "ok" ? "quiet" : "blocked",
    }));
}
