import { useMemo } from "react";
import { MANAGED } from "../lib/managed";
import { hash } from "@sealed/core/enterprise/crypto";
import { InboxFacts, InboxSteps, InboxView } from "../components/InboxView";
import { custodyTasks, receiptTasks, type Task } from "./inbox-tasks";
import { timeLeft } from "./vault-status";
import { canExport, type Profile } from "./workspace";

export { pendingTasks } from "./inbox-tasks";

interface Props {
  profile: Profile;
  label: (id: string) => string;
  vault: (vaultId: string, requestId?: string) => void;
  receipt: (sequence: number) => void;
  transfer: () => void;
  importVault: () => void;
}

const date = (at: number) => new Date(at).toLocaleString();

function TaskDetail({ task, vault, receipt, now }: Pick<Props, "vault" | "receipt"> & { task: Task; now: number }) {
  if (task.kind === "receipt") {
    const e = task.event;
    return <>
      <InboxFacts rows={[
        ["Recorded", date(e.time)], ["Decision", e.action], ["Result", e.reason], ["Build", e.build],
        ["Request reference", e.request], ["Device reference", e.actor],
      ]}/>
      <p>Check the complete signed log with an enrolled signer and a checkpoint from a separate trusted channel.</p>
      <div className="iq-actions">
        <button type="button" onClick={() => receipt(e.sequence)}>Review signed log</button>
      </div>
    </>;
  }
  const v = task.vault;
  if (task.kind === "lease") {
    return <>
      <InboxFacts rows={[
        ["Vault", v.id], ["Revision", v.revision],
        ["Lease ends", date(v.leaseUntil!)], ["Time remaining", timeLeft(v.leaseUntil!, now)],
        ["Preservation hold", v.hold ? "Active" : "None"],
      ]}/>
      <p>Start a renewal request in Vaults. This device must collect fresh signatures from at least {v.threshold} custodians including the owner.</p>
      <div className="iq-actions"><button type="button" onClick={() => vault(v.id)}>Review lease</button></div>
    </>;
  }
  const { request } = task.entry;
  const p = task.progress;
  return <>
    <InboxFacts rows={[
      ["Purpose", request.purpose], ["Requester", request.requester.id], ["Request code", hash(request).slice(0, 10)],
      ["Revision", v.revision], ["Request expires", date(request.expiresAt)],
      ["Lease ends", v.leaseUntil === null ? "No lease" : date(v.leaseUntil)],
      ["Preservation hold", v.hold ? "Active" : "None"],
      ["Output policy", canExport ? "Clear export allowed" : "Verify and discard"],
    ]}/>
    {!p.stopped && !task.trusted && <p role="alert">A required device is expired or unverified. Check its enrollment before proceeding.</p>}
    <div className="iq-actions">
      <button type="button" onClick={() => vault(v.id, request.id)}>
        {p.stopped ? "View request history" : "Review request"}
      </button>
    </div>
    <InboxSteps steps={[
      ["Request", p.stopped || timeLeft(p.expiresAt, now)],
      ["Approvals", p.approvals + " of " + v.threshold + " required"],
      ["Decision", p.stopped || (!task.trusted ? "Recheck devices" : p.caption)],
    ]}/>
  </>;
}

/** The shell updates the clock and checks idle lock every five seconds. */
export function Inbox({ profile, label, vault, receipt, transfer, importVault }: Props) {
  const now = Date.now();
  const receipts = useMemo(() => receiptTasks(profile.log), [profile.log]);
  const tasks = custodyTasks(profile, label, now);
  const imported = profile.log.findLast(({ event }) => event.action === "verify" || event.action === "receive");
  return <InboxView<Task>
    description={<>Vault decisions and signed receipts on this device. {!MANAGED && <a href="/inbox">Personal deliveries</a>}</>}
    items={[...tasks, ...receipts]}
    filters={[
      { label: "Needs action", matches: t => t.needsAction },
      { label: "Vaults", matches: t => t.kind !== "receipt" },
      { label: "Receipts", matches: t => t.kind === "receipt" },
    ]}
    tools={<div className="iq-tools">
      <span>Manual exchange · {imported ? "Last import " + date(imported.event.time) : "No imports yet"}</span>
      <div className="iq-actions">
        <button type="button" className="secondary" onClick={importVault}>Import vault packet</button>
        <button type="button" onClick={transfer}>Receive a package</button>
      </div>
    </div>}
    empty={<>
      <h2>No requests or receipts yet</h2>
      <p>Import a signed vault packet or receive a package through an approved channel. This inbox does not sync automatically.</p>
    </>}
    detail={task => <TaskDetail task={task} now={now} vault={vault} receipt={receipt}/>}
  />;
}
