import { useState, type FormEvent } from "react";
import {
  checkpoint, exportReceipt, verifyReceipt, type AuditEntry, type Receipt,
} from "@sealed/core/enterprise/audit";
import { encode, random, type PublicDevice } from "@sealed/core/enterprise/crypto";
import { compareTrials, gates, requiredEvidence, type Metrics, type Trial } from "@sealed/core/enterprise/readiness";
import { saveJSON } from "./workspace";

interface Props {
  log: AuditEntry[];
  trusted: PublicDevice[];
  label: (id: string) => string;
  trials: Trial[];
  record: (trials: Trial[]) => Promise<void>;
  build: string;
  policy: string;
}

const sections = ["Signed log", "Verify receipt", "Paired trials", "Evidence"] as const;
const short = (id: string) => id.slice(0, 10);

export function Review(props: Props) {
  const [section, select] = useState<(typeof sections)[number]>("Signed log");
  return <>
    <div className="row" role="group" aria-label="Review tools">
      {sections.map(s => <button key={s} aria-pressed={s === section}
        className={s === section ? "" : "secondary"} onClick={() => select(s)}>{s}</button>)}
    </div>
    {section === "Signed log" && <SignedLog log={props.log}/>}
    {section === "Verify receipt" && <Verifier trusted={props.trusted} label={props.label}/>}
    {section === "Paired trials" && <Trials {...props}/>}
    {section === "Evidence" && <Evidence build={props.build} policy={props.policy}/>}
  </>;
}

function Entries({ log }: Pick<Props, "log">) {
  const size = 8;
  const [page, change] = useState(0);
  const end = Math.max(0, log.length - page * size);
  const first = Math.max(0, end - size);
  return <div className="list">
    <h2>Decisions · {log.length}</h2>
    {log.slice(first, end).reverse().map(({ event: e }) =>
      <details key={e.sequence}>
        <summary>#{e.sequence} · {e.action} · {e.reason} · {new Date(e.time).toLocaleString()}</summary>
        <p>Build {e.build} · Policy {e.policy}</p>
        <p>Request reference</p><code style={{ overflowWrap: "anywhere" }}>{e.request}</code>
        <p>Device reference</p><code style={{ overflowWrap: "anywhere" }}>{e.actor}</code>
      </details>)}
    {log.length > size && <div className="row">
      <button className="secondary" disabled={!page} onClick={() => change(page - 1)}>Newer</button>
      <button className="secondary" disabled={!first} onClick={() => change(page + 1)}>Older</button>
    </div>}
  </div>;
}

function SignedLog({ log }: Pick<Props, "log">) {
  const [error, fail] = useState(false);
  function download() {
    try {
      saveJSON("sealed-receipt.json", exportReceipt(log));
      fail(false);
    } catch { fail(true); }
  }
  if (!log.length) return <section className="panel"><h2>No decisions yet</h2>
    <p>Signed decisions from this device will appear here.</p></section>;
  return <section className="panel split">
    <div>
      <p className="eyebrow">This device</p><h2>Share a receipt</h2>
      <p>Send the signed decisions to your reviewer. The receipt excludes keys, file contents and device names.</p>
      <button onClick={download}>Save receipt</button>
      {error && <p className="error" role="alert">Could not export this log.</p>}
      <label>Checkpoint for decision #{log.length}
        <input readOnly value={checkpoint(log)} onFocus={e => e.currentTarget.select()}/>
      </label>
      <p className="muted">Give the reviewer this checkpoint separately through a trusted channel. Keep it with the review record.</p>
    </div>
    <Entries log={log}/>
  </section>;
}

function Verifier({ trusted, label }: Pick<Props, "trusted" | "label">) {
  const [signer, choose] = useState("");
  const [expected, setExpected] = useState("");
  const [file, setFile] = useState<File>();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<AuditEntry[] | null>();
  const device = trusted.find(d => d.id === signer);
  async function check(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!device || !file || busy) return;
    setBusy(true);
    setResult(undefined);
    try {
      if (!file.size || file.size > 16 * 1024 * 1024) throw new Error();
      const receipt: unknown = JSON.parse(await file.text());
      setResult(verifyReceipt(device, receipt, expected.trim()) ? (receipt as Receipt).entries : null);
    } catch { setResult(null); }
    finally { setBusy(false); }
  }
  return <section className="panel split">
    <form className="list" onSubmit={check} onChange={() => setResult(undefined)}>
      <h2>Check a signed receipt</h2>
      <label>Enrolled signer
        <select required disabled={busy} value={device?.id ?? ""} onChange={e => choose(e.target.value)}>
          <option value="">Choose a device</option>
          {trusted.map((d, i) => <option key={d.id} value={d.id}>
            {i ? label(d.id) : "This device"} · {short(d.id)}</option>)}
        </select>
      </label>
      {device && <code style={{ overflowWrap: "anywhere" }}>{device.id}</code>}
      <label>Expected checkpoint
        <input required disabled={busy} autoComplete="off" spellCheck={false} value={expected}
          onChange={e => setExpected(e.target.value)} placeholder="From the trusted channel"/>
      </label>
      <label>Receipt file · JSON up to 16 MiB
        <input required disabled={busy} type="file" accept=".json,application/json" onChange={e => setFile(e.target.files?.[0])}/>
      </label>
      <button disabled={busy || !file || !device || !expected.trim()}>{busy ? "Checking…" : "Check receipt"}</button>
    </form>
    <div aria-live="polite">
      {device && result ? <>
        <h2>Receipt verified</h2>
        <p>All signatures and the event order match the checkpoint.</p>
        <Entries log={result}/>
      </> : <>
        <h2>Independent review</h2>
        <p>On a second workstation, confirm the device ID before enrollment. Use a checkpoint obtained separately from the file.</p>
        {result === null && <p className="error" role="alert">Verification failed. Check the signer, checkpoint, file size and receipt integrity.</p>}
      </>}
      <p className="muted">Verification covers the recorded chain through this checkpoint. Offline actions outside the log cannot be detected.</p>
    </div>
  </section>;
}

const measures = [
  ["elapsedMs", "Elapsed time (ms)"], ["retries", "Retries"], ["interventions", "Interventions"],
  ["copies", "Residual copies"], ["staffMinutes", "Staff minutes"], ["supportMinutes", "Support minutes"],
] as const;
const methodName = { baseline: "Current method", sealed: "Sealed" };
const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });

function Summary({ name, metrics: m, priced }: { name: string; metrics: Metrics; priced: boolean }) {
  return <div>
    <h2>{name}</h2>
    <p>{m.completed} of {m.attempts} completed · {m.attempts - m.completed} failed</p>
    {m.medianMs !== null && m.slowestMs !== null && <>
      <p>Median {number.format(m.medianMs)} ms · Slowest {number.format(m.slowestMs)} ms</p>
      <p>{m.retries} retries · {m.interventions} interventions · {m.copies} copies</p>
      <p>{number.format(m.staffMinutes)} staff minutes · {number.format(m.supportMinutes)} support minutes</p>
      {priced && <p>{money.format(m.totalCost)} labor · {m.costPerSuccess === null
        ? "No completed handoffs" : money.format(m.costPerSuccess) + " per completed handoff"}</p>}
    </>}
  </div>;
}

function Trials({ trials, record, build, policy }: Pick<Props, "trials" | "record" | "build" | "policy">) {
  const [pair, choose] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");
  const [saved, setSaved] = useState("");
  const [staff, setStaff] = useState("");
  const [support, setSupport] = useState("");
  const [decision, decide] = useState("");
  const pending = new Map<string, Trial["method"]>();
  for (const t of trials) {
    if (pending.has(t.pair)) pending.delete(t.pair);
    else pending.set(t.pair, t.method === "sealed" ? "baseline" : "sealed");
  }
  const needed = pending.get(pair);
  const priced = [staff, support].every(s => s !== "" && Number(s) >= 0 && Number(s) <= 1e9);
  const report = compareTrials(trials, priced ? Number(staff) : 0, priced ? Number(support) : 0);
  const canExpand = report.paired && report.sealed.completed > 0;
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const form = e.currentTarget;
    const data = new FormData(form);
    setBusy(true);
    fail("");
    setSaved("");
    try {
      const row: Trial = {
        pair: pair || encode(random(12)),
        method: needed ?? (data.get("method") === "sealed" ? "sealed" : "baseline"),
        success: data.get("result") === "completed",
        elapsedMs: Number(data.get("elapsedMs")), retries: Number(data.get("retries")),
        interventions: Number(data.get("interventions")), copies: Number(data.get("copies")),
        staffMinutes: Number(data.get("staffMinutes")), supportMinutes: Number(data.get("supportMinutes")),
      };
      const next = [...trials, row];
      compareTrials(next, 0, 0);
      await record(next);
      form.reset();
      choose(needed ? "" : row.pair);
      decide("");
      setSaved(needed ? "Pair complete." : "Attempt saved. Record the other method for this pair.");
    } catch { fail("Could not record this attempt. Check the measurements and workspace."); }
    finally { setBusy(false); }
  }
  function download() {
    if (!priced || !decision || (decision === "expand" && !canExpand)) return;
    try {
      saveJSON("sealed-trial-report.json", {
        version: 1, build, policy, currency: "USD", recommendation: decision, comparison: report,
        missing: Array.from(pending, ([pair, method]) => ({ pair, method })),
        trials, pilot: "on hold",
      });
      fail("");
    } catch { fail("Could not export the report."); }
  }

  return <section className="panel split">
    <form className="list" onSubmit={submit}>
      <h2>Record an attempt</h2>
      <p>Use the same sample, people and equipment for both methods. Record failed attempts too.</p>
      <label>Trial pair
        <select value={pair} disabled={busy} onChange={e => choose(e.target.value)}>
          <option value="">Start a pair</option>
          {Array.from(pending, ([id, method]) => <option key={id} value={id}>{short(id)} · needs {methodName[method]}</option>)}
        </select>
      </label>
      {needed ? <strong>{methodName[needed]}</strong> : <label>First method
        <select name="method" disabled={busy}><option value="baseline">Current method</option><option value="sealed">Sealed</option></select>
      </label>}
      <label>Outcome
        <select required name="result" disabled={busy}>
          <option value="">Choose outcome</option><option value="completed">Completed</option><option value="failed">Failed</option>
        </select>
      </label>
      <div className="split">
        {measures.map(([name, label]) => <label key={name}>{label}
          <input name={name} required type="number" disabled={busy} min="0" max="1000000000" step={name.endsWith("Minutes") || name === "elapsedMs" ? "any" : 1}/>
        </label>)}
      </div>
      <p className="muted">Exclude support time from staff minutes. Enter zero for measures with no activity.</p>
      <button disabled={busy}>{busy ? "Saving…" : "Save attempt"}</button>
      {saved && <p role="status">{saved}</p>}
      {error && <p role="alert" className="error">{error}</p>}
    </form>
    <div className="list">
      <p className="eyebrow">{report.pairs} matched · {report.unmatched} incomplete</p>
      {trials.length === 0 ? <p>Save an attempt to start comparing handoffs.</p> : <>
        <Summary name="Current method" metrics={report.baseline} priced={priced}/>
        <Summary name="Sealed" metrics={report.sealed} priced={priced}/>
        <p>All attempts count, including failures and incomplete pairs. Labor excludes implementation, hardware, training and service charges.</p>
        <div className="split">
          <label>Staff USD/hour<input type="number" min="0" max="1000000000" step="any"
            value={staff} onChange={e => { setStaff(e.target.value); decide(""); }}/></label>
          <label>Support USD/hour<input type="number" min="0" max="1000000000" step="any"
            value={support} onChange={e => { setSupport(e.target.value); decide(""); }}/></label>
        </div>
        <label>Recommendation
          <select value={decision} onChange={e => decide(e.target.value)}>
            <option value="">Choose after review</option>
            <option value="repeat">Repeat</option><option value="stop">Stop</option>
            <option value="expand" disabled={!canExpand}>Expand subject to approval</option>
          </select>
        </label>
        <button disabled={busy || !decision || !priced} onClick={download}>Save report as JSON</button>
        {!canExpand && <p className="muted">Expansion requires complete pairs and a successful Sealed handoff.</p>}
        <p className="muted">Enter both rates to export. This recommendation does not authorize deployment.</p>
      </>}
    </div>
  </section>;
}

function Evidence({ build, policy }: Pick<Props, "build" | "policy">) {
  return <section className="panel split">
    <div>
      <p className="eyebrow">Build {build} · Policy {policy}</p>
      <h2>Pilot on hold</h2>
      <p>Gather evidence for the exact sites, data, configuration and operating boundary. Keep live data out of the pilot.</p>
      <p>Have independent reviewers sign each decision. Use the readiness CLI with separately trusted authority keys to check scope, signatures and expiry.</p>
      <details>
        <summary>Offline review commands</summary>
        <p>Build the verifier using docs/enterprise-review.md, then run these commands from packages/core.</p>
        <p><code style={{ overflowWrap: "anywhere" }}>node dist/verify-enterprise.mjs requirements</code></p>
        <p><code style={{ overflowWrap: "anywhere" }}>node dist/verify-enterprise.mjs gates scope.json authorities.json approvals.json evidence</code></p>
      </details>
      <p className="muted">The workspace cannot grant deployment approval.</p>
    </div>
    <div className="list">
      <h2>Required evidence</h2>
      {gates.map(g => <details key={g.id}>
        <summary><strong>{g.role}</strong> · {g.label}</summary>
        <ul>{requiredEvidence[g.id].map(name => <li key={name}>
          <code style={{ overflowWrap: "anywhere" }}>{g.id}/{name}</code>
        </li>)}</ul>
      </details>)}
    </div>
  </section>;
}
