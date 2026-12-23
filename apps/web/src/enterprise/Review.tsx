import { useEffect, useRef, useState, type FormEvent } from "react";
import { checkpoint, exportReceipt, type AuditEntry } from "@sealed/core/enterprise/audit";
import { encode, random, type Device, type PublicDevice } from "@sealed/core/enterprise/crypto";
import { compareTrials, gates, requiredEvidence, type Metrics, type Trial } from "@sealed/core/enterprise/readiness";
import { canExport, saveJSON } from "./workspace";
import { assess, checkReceipt, decisions, groups, reviewPacket, type Assessment, type GateId } from "./review-packet";
import "./review.css";

interface Props {
  device: Device;
  log: AuditEntry[];
  trusted: PublicDevice[];
  label: (id: string) => string;
  trials: Trial[];
  record: (trials: Trial[]) => Promise<void>;
  build: string;
  policy: string;
  initialSequence?: number;
}

const sections = ["Readiness", "Signed log", "Evidence", "Paired trials"] as const;
type Section = typeof sections[number] | "Verify receipt" | "Packet";
const short = (id: string) => id.slice(0, 10);

export function Review(props: Props) {
  const [section, select] = useState<Section>(props.initialSequence ? "Signed log" : "Readiness");
  const [assessment, report] = useState<Assessment>();
  const [selectedGroup, target] = useState<number>();
  const checks = decisions(assessment);
  const open = groups.filter(group => group.ids.some(id => checks.some(c => c.id === id && c.issue))).length;
  const { build, policy, log } = props;
  const step = (next: Section, group?: number) => { target(group); select(next); };
  return <div className="review-workspace">
    <div className="panel review-head">
      <div>
        <div className="review-meta">
          <span className="review-badge">Pilot on hold</span>
          <span>{open} of 5 checks open</span>
          <span>Build {short(build)}</span>
        </div>
        <h1>Enterprise &amp; government readiness</h1>
        <p>Review site evidence, signed decisions and paired trials.</p>
      </div>
      <div className="row">
        <button onClick={() => step("Packet")} aria-pressed={section === "Packet"}>Export review packet</button>
        <button className="secondary" onClick={() => step("Verify receipt")} aria-pressed={section === "Verify receipt"}>Verify receipt</button>
      </div>
    </div>
    <div className="review-nav" role="group" aria-label="Review tools">
      {sections.map(s => <button key={s} aria-pressed={s === section} aria-label={s}
        onClick={() => step(s)}>{s}{s === "Signed log" && <span> ({log.length})</span>}</button>)}
    </div>
    {section === "Readiness" && <>
      <div className="review-grid">
        <section className="panel review-checks">
          <div className="review-title"><h2>Authorization checklist</h2><small>{5 - open} of 5 checked</small></div>
          {groups.map((group, i) => {
            const passed = group.ids.filter(id => checks.some(c => c.id === id && !c.issue)).length;
            const complete = passed === group.ids.length;
            return <button className="review-group" key={group.name} onClick={() => step("Evidence", i)}>
              <span>{group.name}<small>{group.ids.map(id => gates.find(g => g.id === id)!.role).join(" · ")}</small></span>
              <span className="review-badge" data-complete={complete}>{passed}/{group.ids.length} checked</span>
            </button>;
          })}
        </section>
        <section className="panel">
          <h2>Active workspace policy</h2>
          <dl className="review-policy">
            <div><dt>Delivery</dt><dd>Hybrid V2</dd></div>
            <div><dt>Device keys</dt><dd>Software</dd></div>
            <div><dt>Clear downloads</dt><dd>{canExport ? "Exercise enabled" : "Blocked"}</dd></div>
            <div><dt>Open broadcasts</dt><dd>Blocked here</dd></div>
            <div><dt>Idle lock</dt><dd>5 minutes</dd></div>
          </dl>
          <small>Applies to this workspace only. Use synthetic files.</small>
          <details>
            <summary>Build and protection details</summary>
            <code>{build}</code><p>{policy}</p>
            <p>P-256 + ML-KEM-1024 · AES-256-GCM · ML-DSA-87</p>
          </details>
          <ScopeStatus assessment={assessment}/>
          <button className="secondary" onClick={() => step("Evidence")}>Check signed evidence</button>
        </section>
      </div>
      <section className="panel"><ReceiptExport log={log}/></section>
    </>}
    {section === "Signed log" && <section className="panel split"><ReceiptExport log={log}/>
      <Entries log={log} initialSequence={props.initialSequence}/></section>}
    {section === "Verify receipt" && <Verifier trusted={props.trusted} label={props.label}/>}
    {section === "Paired trials" && <Trials {...props}/>}
    {section === "Packet" && <PacketExport {...props} assessment={assessment}/>}
    {section === "Evidence" && <Evidence build={build} policy={policy} assessment={assessment}
      report={report} selectedGroup={selectedGroup}/>}
  </div>;
}

function ScopeStatus({ assessment }: { assessment?: Assessment }) {
  if (!assessment) return <p>Check the ten signed decisions against records for this site. Results clear when you leave Review.</p>;
  return <div className="review-scope">
    <p>Boundary {assessment.scope.boundary} · Sites {assessment.scope.sites}</p>
    <p>Exceptions {assessment.scope.exceptions}</p>
    <small>Checked {new Date(assessment.checked).toLocaleString()} · Review by {new Date(assessment.scope.reviewBy).toLocaleString()}</small>
  </div>;
}

function Entries({ log, initialSequence }: Pick<Props, "log" | "initialSequence">) {
  const size = 8;
  const selected = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!initialSequence) return;
    const target = requestAnimationFrame(() => {
      selected.current?.focus({ preventScroll: true });
      selected.current?.scrollIntoView({ block: "center" });
    });
    return () => cancelAnimationFrame(target);
  }, [initialSequence]);
  const [filter, setFilter] = useState("");
  const [page, change] = useState(initialSequence && log.some(e => e.event.sequence === initialSequence)
    ? Math.floor((log.length - initialSequence) / size) : 0);
  const results = filter ? log.filter(({ event }) => event.action === filter) : log;
  const end = Math.max(0, results.length - page * size);
  const first = Math.max(0, end - size);
  return <div className="list review-entries">
    <h2>Decisions · {results.length}</h2>
    <label>Filter by action
      <select value={filter} onChange={e => { setFilter(e.target.value); change(0); }}>
        <option value="">All actions</option>
        {[...new Set(log.map(l => l.event.action))].sort().map(action => <option key={action}>{action}</option>)}
      </select>
    </label>
    {results.slice(first, end).reverse().map(({ event: e }) =>
      <details key={e.sequence} open={initialSequence === e.sequence}>
        <summary ref={initialSequence === e.sequence ? selected : undefined}>#{e.sequence} · {e.action} · {e.reason} · {new Date(e.time).toLocaleString()}</summary>
        <p>Build {e.build} · Policy {e.policy}</p>
        <p>Request reference</p><code>{e.request}</code>
        <p>Device reference</p><code>{e.actor}</code>
      </details>)}
    {results.length > size && <div className="row">
      <button className="secondary" disabled={!page} onClick={() => change(page - 1)}>Newer</button>
      <button className="secondary" disabled={!first} onClick={() => change(page + 1)}>Older</button>
    </div>}
  </div>;
}

function ReceiptExport({ log }: Pick<Props, "log">) {
  const [error, fail] = useState(false);
  function download() {
    try {
      saveJSON("sealed-receipt.json", exportReceipt(log));
      fail(false);
    } catch { fail(true); }
  }
  if (!log.length) return <h2>No decisions yet</h2>;
  return <div className="list">
    <h2>Share a signed receipt</h2>
    <p>Send the complete log to your reviewer. The receipt excludes keys, file contents and device names.</p>
    <button onClick={download}>Save receipt</button>
    {error && <p className="error" role="alert">Could not export this log.</p>}
    <Checkpoint log={log}/>
  </div>;
}

function Checkpoint({ log }: Pick<Props, "log">) {
  return <label>Checkpoint for decision #{log.length}
    <input readOnly value={checkpoint(log)} onFocus={e => e.currentTarget.select()}/>
    <small>Give your reviewer this value separately through a trusted channel.</small>
  </label>;
}

function PacketExport({ device, log, build, policy, assessment }: Props & { assessment?: Assessment }) {
  const [error, fail] = useState(false);
  function download() {
    try {
      saveJSON("sealed-review-packet.json", reviewPacket(device, log, build, policy, assessment));
      fail(false);
    } catch { fail(true); }
  }
  return <section className="panel split">
    <div>
      <h2>Review packet</h2>
      <p>This device will sign a summary of {log.length} decisions and attach the full signed receipt. Treat the packet as sensitive metadata.</p>
      <p>Includes build, policy, evidence requirements and available check results, record IDs, deadlines and digests.</p>
      <p>Excludes keys, device names, file contents, raw evidence, trial measurements and the trusted checkpoint.</p>
      <button onClick={download} disabled={!log.length}>Download signed packet</button>
      {error && <p className="error" role="alert">Could not export this packet. Recheck the workspace.</p>}
    </div>
    <div>
      <h2>Independent review</h2>
      {log.length > 0 && <Checkpoint log={log}/>}
      <p>Use Verify receipt with the packet and an independently enrolled signer. Recheck the original role decisions and evidence separately.</p>
      {assessment ? <ScopeStatus assessment={assessment}/> : <small>All evidence will be marked pending. Open Evidence to check signed decisions before export.</small>}
    </div>
  </section>;
}

function Verifier({ trusted, label }: Pick<Props, "trusted" | "label">) {
  const [signer, choose] = useState("");
  const [expected, setExpected] = useState("");
  const [file, setFile] = useState<File>();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ReturnType<typeof checkReceipt>>();
  const device = trusted.find(d => d.id === signer);
  async function check(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!device || !file || busy || !expected.trim()) return;
    setBusy(true);
    setResult(undefined);
    try {
      if (!file.size || file.size > 16 * 1024 * 1024) throw new Error();
      setResult(checkReceipt(device, JSON.parse(await file.text()), expected.trim()));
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
      {device && <code>{device.id}</code>}
      <label>Expected checkpoint
        <input required disabled={busy} autoComplete="off" spellCheck={false} value={expected}
          onChange={e => setExpected(e.target.value)} placeholder="From the trusted channel"/>
      </label>
      <label>Receipt file or review packet · JSON up to 16 MiB
        <input required disabled={busy} type="file" accept=".json,application/json" onChange={e => setFile(e.target.files?.[0])}/>
      </label>
      <button disabled={busy || !file || !device || !expected.trim()}>{busy ? "Checking…" : "Check receipt"}</button>
    </form>
    <div aria-live="polite">
      {device && result ? <>
        <h2>Receipt verified</h2>
        <p>All signatures and the event order match the checkpoint.</p>
        {result.packet && <p>The device signed the attached summary. Verify external approvals and evidence separately.</p>}
        <Entries log={result.entries}/>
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
      <p>{m.retries} {m.retries === 1 ? "retry" : "retries"} · {m.interventions} {m.interventions === 1 ? "intervention" : "interventions"} · {m.copies} {m.copies === 1 ? "copy" : "copies"}</p>
      <p>Staff {number.format(m.staffMinutes)} min · Support {number.format(m.supportMinutes)} min</p>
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

function Evidence({ build, policy, assessment, report, selectedGroup }: Pick<Props, "build" | "policy"> & {
  assessment?: Assessment; report: (result?: Assessment) => void; selectedGroup?: number;
}) {
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");
  const folder = useRef<HTMLInputElement>(null);
  const checks = decisions(assessment);
  const selected = selectedGroup === undefined ? undefined : groups[selectedGroup];
  const [filter, choose] = useState<"all" | "open" | "group">(selected ? "group" : "all");
  const displayed = gates.filter(({ id }) =>
    filter === "group" ? selected?.ids.some(g => g === id) : filter === "all" || checks.find(c => c.id === id)?.issue);
  async function check(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const form = e.currentTarget;
    const data = new FormData(form);
    const files = Array.from(folder.current?.files ?? []);
    const read = async (key: string, limit: number) => {
      const file = data.get(key);
      if (!(file instanceof File) || !file.size || file.size > limit) throw new Error("Check the size of " + key + ".json.");
      try { return JSON.parse(await file.text()); }
      catch { throw new Error("Choose a readable " + key + ".json file."); }
    };
    setBusy(true); fail(""); report(undefined);
    try {
      const checked = await assess(build, policy, await read("scope", 8192),
        await read("authorities", 131072), await read("approvals", 131072), files);
      if (form.isConnected) { report(checked); form.reset(); choose("all"); }
    } catch (err) {
      fail(err instanceof Error && !(err instanceof TypeError) ? err.message : "Check the role decisions and trusted files.");
    } finally { setBusy(false); }
  }
  const count = checks.filter(c => !c.issue).length;
  function outcome(id: GateId) {
    const check = checks.find(c => c.id === id)!;
    return <small className="review-result" data-complete={!check.issue}>
      {check.issue ?? "Checked until " + new Date(check.until!).toLocaleString()}
    </small>;
  }
  return <div className="review-grid">
    <section className="panel">
      <h2>Required evidence</h2>
      <label>Show decisions
        <select value={filter} onChange={e => choose(e.target.value as typeof filter)}>
          <option value="all">All ten roles</option>
          <option value="open">Open checks</option>
          {selected && <option value="group">{selected.name}</option>}
        </select>
      </label>
      <div className="review-roles">
        {!displayed.length && <p>No open checks in this snapshot. Independent authorization is still required.</p>}
        {displayed.map(g => <details key={g.id}>
          <summary><strong>{g.role}</strong> · {g.label}{outcome(g.id)}</summary>
          <ul>{requiredEvidence[g.id].map(name => <li key={name}><code>{g.id}/{name}</code></li>)}</ul>
        </details>)}
      </div>
    </section>
    <section className="panel">
      <form className="list" onSubmit={check} onChange={() => { report(undefined); fail(""); }}>
        <h2>Check signed evidence</h2>
        <p>Use your independently approved scope and pinned authority keys. Obtain each from your trusted records, separately from submitted decisions.</p>
        <small>Build {build} · Policy {policy}</small>
        <label>Expected scope · scope.json
          <input required disabled={busy} type="file" name="scope" accept=".json,application/json"/>
        </label>
        <label>Trusted public keys · authorities.json
          <input required disabled={busy} type="file" name="authorities" accept=".json,application/json"/>
        </label>
        <label>Signed decisions · approvals.json
          <input required disabled={busy} type="file" name="approvals" accept=".json,application/json"/>
        </label>
        <label>Evidence folder · select the parent of the listed folders
          <input required disabled={busy} type="file" multiple ref={el => {
            folder.current = el;
            if (el) el.webkitdirectory = true;
          }}/>
        </label>
        <small>Read locally. Up to 16 MiB per record and 64 MiB total. If folder selection is unavailable use the offline commands below.</small>
        <button disabled={busy}>{busy ? "Checking…" : "Check decisions and files"}</button>
        {error && <p role="alert">{error}</p>}
        {assessment && <>
          <p role="status">{count} of {gates.length} decisions checked. Review any open items in Required evidence.</p>
          <ScopeStatus assessment={assessment}/>
          <button type="button" className="secondary" onClick={() => report(undefined)}>Clear check results</button>
        </>}
      </form>
      <details>
        <summary>Offline review commands</summary>
        <p>Build the verifier using docs/enterprise-review.md, then run these commands from packages/core.</p>
        <p><code>node dist/verify-enterprise.mjs requirements</code></p>
        <p><code>node dist/verify-enterprise.mjs gates scope.json authorities.json approvals.json evidence</code></p>
      </details>
      <p className="muted">These checks match file bytes and signed decisions to the supplied records. Review their substance independently. This workspace cannot authorize deployment.</p>
    </section>
  </div>;
}
