import type { Vault } from "@sealed/core/enterprise/vault";
import type { Case } from "./vault-book";

// A display model for already-verified local packets. The signed exchange still
// checks every vote, role, revision and deadline again at the point of use.
type CaseSummary = Pick<Case, "completed" | "withdrawals"> & {
  request: Pick<Case["request"], "action" | "vaultId" | "createdAt" | "expiresAt">;
  votes: Pick<Case["votes"][number], "approved" | "voter">[];
};

export function vaultStatus(v: Vault, entry: CaseSummary, now: number) {
  const r = entry.request;
  const voters = new Set(entry.votes.filter(vote => vote.approved).map(vote => vote.voter));
  const missingOwner = (v.circle || r.action !== "open") && !voters.has(v.owner.id);
  const missingOfficer = r.action === "recover" && (!v.emergency || !voters.has(v.emergency.id));
  const leaseBound = r.action === "open" || r.action === "rotate";
  const expiresAt = leaseBound && v.leaseUntil !== null ? Math.min(r.expiresAt, v.leaseUntil) : r.expiresAt;
  const invalid = r.vaultId !== v.id || now < r.createdAt || r.createdAt < v.updatedAt;
  const stopped = entry.withdrawals.length ? "Withdrawn" : entry.completed ? "Completed"
    : entry.votes.some(vote => !vote.approved) ? "Denied" : invalid ? "Unavailable" : now >= expiresAt ? "Expired" : "";
  const required = Number(missingOwner) + Number(missingOfficer);
  const remaining = Math.max(v.threshold - voters.size, required);
  const ready = !stopped && remaining === 0;
  return {
    approvals: voters.size,
    progress: voters.size / Math.max(v.threshold, voters.size + required),
    remaining, ready, missingOwner, missingOfficer, expiresAt, stopped,
    caption: stopped || (ready ? "Approved" : missingOwner ? "Owner needed" : missingOfficer ? "Officer needed" : "Pending"),
  };
}

export function timeLeft(end: number, now: number) {
  if (now >= end) return "Expired";
  const minutes = Math.ceil((end - now) / 60_000);
  if (minutes < 60) return minutes + " min left";
  return Math.floor(minutes / 60) + "h " + minutes % 60 + "m left";
}
