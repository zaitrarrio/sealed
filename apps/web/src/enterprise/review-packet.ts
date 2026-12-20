import { exportReceipt, verifyReceipt, type AuditEntry, type Receipt } from "@sealed/core/enterprise/audit";
import { hash, sign, verify, type Device, type PublicDevice } from "@sealed/core/enterprise/crypto";
import {
  evaluateReadiness, evaluateRelease, gates, requiredEvidence,
  type Approval, type Authorities, type Gate, type Scope,
} from "@sealed/core/enterprise/readiness";

export type GateId = Gate["id"];
export const groups = [
  { name: "Build and field devices", ids: ["release", "device"] },
  { name: "Recovery and site controls", ids: ["recovery", "boundary"] },
  { name: "Independent assessment and trials", ids: ["assurance", "value"] },
  { name: "Prime and both partners", ids: ["prime", "partner1", "partner2"] },
  { name: "Sponsor authorization", ids: ["authorization"] },
] as const satisfies readonly { name: string; ids: readonly GateId[] }[];

type EvidenceFile = Pick<File, "size" | "webkitRelativePath" | "arrayBuffer">;
type Check = { id: GateId; issue?: string; until?: number; digest?: string };
export type Assessment = {
  checked: number;
  scope: Pick<Scope, "boundary" | "exceptions" | "reviewBy" | "sites" | "build" | "policy">;
  checks: Check[];
};

const MiB = 1024 * 1024;
const allowed = new Set(gates.flatMap(g => requiredEvidence[g.id].map(n => g.id + "/" + n)));

// Bind the existing independent verifier to local files. Never accept trust
// anchors, checkpoints or expected scope from a submitted review packet.
export async function assess(build: string, policy: string, scope: Scope, authorities: Authorities,
  approvals: Approval[], files: EvidenceFile[], now = Date.now()): Promise<Assessment> {
  if (scope.build !== build || scope.policy !== policy) throw new Error("Use the scope for this build and policy.");
  if (![scope.boundary, scope.sites, scope.exceptions].every(v => typeof v === "string" && /^[A-Za-z0-9_.:-]{1,96}$/.test(v))) {
    throw new Error("Use record identifiers for the boundary, sites and exceptions.");
  }
  if (!Number.isSafeInteger(scope.reviewBy) || scope.reviewBy <= now || scope.reviewBy > 8.64e15) {
    throw new Error("Use a current scope and check the workstation clock.");
  }
  if (!Array.isArray(approvals) || approvals.length > gates.length || !authorities ||
      approvals.some(a => !gates.some(g => g.id === a.record.gate))) throw new Error("Check the approval records.");
  const buffers = new Map<string, Uint8Array>();
  try {
    let total = 0;
    for (const file of files) {
      const key = file.webkitRelativePath.split("/").slice(1).join("/");
      if (!allowed.has(key)) continue;
      if (buffers.has(key)) throw new Error("Duplicate evidence file.");
      if (!file.size || file.size > 16 * MiB || (total += file.size) > 64 * MiB) {
        throw new Error("Use nonempty records up to 16 MiB each and 64 MiB total, or use the offline verifier.");
      }
      buffers.set(key, new Uint8Array(await file.arrayBuffer()));
    }
    if (!buffers.size) throw new Error("Choose the evidence folder containing the role subfolders listed below.");
    const signed = evaluateReadiness(scope, authorities, approvals, now);
    const result = evaluateRelease(scope, authorities, approvals, (id, name) => buffers.get(id + "/" + name)!, now);
    const checks = gates.map(({ id, role }): Check => {
      const match = approvals.filter(a => a.record.gate === id);
      const record = match[0]?.record;
      if (!authorities[role]) return { id, issue: "Missing trusted authority" };
      if (!record) return { id, issue: "Missing decision" };
      if (match.length !== 1) return { id, issue: "Duplicate decisions" };
      if (record.until <= now) return { id, issue: "Expired decision" };
      if (signed.missing.includes(id)) return { id, issue: "Check signer, scope and dates" };
      if (result.missing.includes(id)) return { id, issue: "Missing or changed evidence" };
      return { id, until: record.until, digest: record.evidenceDigest };
    });
    // Only retain validated, projected metadata. No file names, raw evidence,
    // trust store, other scope fields or user-provided JSON in the export.
    return { checked: now, scope: { build, policy, reviewBy: scope.reviewBy, boundary: scope.boundary,
      sites: scope.sites, exceptions: scope.exceptions }, checks };
  } finally {
    for (const bytes of buffers.values()) bytes.fill(0);
  }
}

export function decisions(assessment?: Assessment, now = Date.now()): Check[] {
  return gates.map(({ id }) => {
    const check = assessment?.checks.find(c => c.id === id);
    if (!assessment || !check) return { id, issue: "Awaiting evidence" };
    if (assessment.checked > now) return { id, issue: "Check the workstation clock" };
    if (assessment.scope.reviewBy <= now || (check.until && check.until <= now)) return { id, issue: "Expired" };
    return check;
  });
}

const domain = "sealed/enterprise/review-packet/v1";

export function reviewPacket(device: Device, log: AuditEntry[], build: string, policy: string,
  assessment?: Assessment, now = Date.now()) {
  if (assessment && (assessment.scope.build !== build || assessment.scope.policy !== policy)) {
    throw new Error("Review scope changed");
  }
  const receipt = exportReceipt(log);
  const manifest = {
    version: 1, build, policy, generated: now, pilot: "on hold",
    checked: assessment?.checked ?? null, scope: assessment?.scope ?? null,
    evidence: decisions(assessment, now).map(check => ({ ...check, required: requiredEvidence[check.id] })),
  };
  // Bind the summary to the complete receipt while leaving its checkpoint
  // outside the packet. Only independent inputs can verify either signature.
  return { manifest, receipt, signature: sign(device, domain, [manifest, hash(receipt)]) };
}

export function checkReceipt(signer: PublicDevice, submitted: unknown, checkpoint: string) {
  const data = submitted as ReturnType<typeof reviewPacket>;
  const packet = !!data && typeof data === "object" && "receipt" in data;
  const receipt = (packet ? data.receipt : submitted) as Receipt;
  if (!verifyReceipt(signer, receipt, checkpoint)) return null;
  if (packet && (Object.keys(data).sort().join() !== "manifest,receipt,signature" || data.manifest?.version !== 1 ||
    !verify(signer, domain, [data.manifest, hash(receipt)], data.signature))) return null;
  return { entries: receipt.entries, packet };
}
