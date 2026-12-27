import {
  LIBRARY_FILE_MAX, LIBRARY_MAX_FILES, toggleVaultChoice, vaultFilters, vaultSorts,
  type VaultBrowser, type VaultFile, type VaultRow,
} from "@sealed/core";
import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { Drawer } from "../components/Drawer";
import { Notice, PageTitle, Spinner, errorMessage } from "../components/ui";
import { fromDataTransfer, type PickedFile } from "../lib/files";
import { saveBlob } from "../lib/received";
import { useSession } from "../lib/session";
import { recoverCiphertext, useVaultBrowser } from "../lib/use-vault-browser";
import "../styles/vaults.css";

const paths = {
  Folder: "M4 5h5l2 2h9q2 0 2 2v10q0 2-2 2H4q-2 0-2-2V7q0-2 2-2Z",
  Document: "M5 2h9l5 5v15H5z M14 3v5h5M9 12h6M9 16h6",
  Add: "M5 2h9l5 5v15H5z M14 3v5h5M9 14h6M12 11v6",
  New: "M4 5h5l2 2h9q2 0 2 2v10q0 2-2 2H4q-2 0-2-2V7q0-2 2-2ZM9 14h6m-3-3v6",
  Search: "M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0ZM16 16l5 5",
  Delete: "M3 6h18M5 6l1 15h12l1-15M9 6V3h6v3M10 10v7m4-7v7",
  Grid: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  List: "M4 5h16M4 12h16M4 19h16",
  Sort: "M7 4v16M3 8l4-4 4 4M17 20V4m-4 12 4 4 4-4",
  Filter: "M2 3h20l-8 10v9l-4-3v-6Z",
  Settings: "M4 7h6m4 0h6M4 17h2m4 0h10M10 4v6M14 4v6M6 14v6M10 14v6",
  Down: "M6 9l6 6 6-6",
};
function Icon({ name }: { name: keyof typeof paths }) {
  return <svg width={20} height={20} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6}
    strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={paths[name]} /></svg>;
}
function FileLabel({ row, full = false }: { row: VaultRow; full?: boolean }) {
  return <>
    <span className={"v-mark " + row.type}><Icon name={row.type === "Folder" ? "Folder" : "Document"} /></span>
    <span className="v-label">{full ? row.path : row.name}
      <small>{row.type === "Folder" ? row.empty ? "Empty folder" : "Folder" : row.size.toLocaleString() + " bytes"}</small>
    </span>
  </>;
}

async function readFiles(files: Pick<PickedFile, "blob" | "mediaType" | "path">[]) {
  if (files.length > LIBRARY_MAX_FILES || files.some(f => f.blob.size > LIBRARY_FILE_MAX)) throw new Error("Choose up to 256 files of 16 MiB each.");
  return Promise.all(files.map(async f => ({ path: f.path, mediaType: f.mediaType, bytes: new Uint8Array(await f.blob.arrayBuffer()) })));
}

function Preview({ file, personal }: { file: VaultFile; personal: boolean }) {
  const [url, setUrl] = useState("");
  const image = /^image\/(png|jpeg|webp|gif)$/.test(file.mediaType);
  const pdf = personal && file.mediaType === "application/pdf";
  useEffect(() => {
    if (!image && !pdf) return;
    const src = URL.createObjectURL(new Blob([new Uint8Array(file.bytes)], { type: file.mediaType }));
    setUrl(src);
    return () => URL.revokeObjectURL(src);
  }, [file, image, pdf]);
  if (image) return url ? <img draggable={false} alt={file.path} src={url} style={{ maxWidth: "100%" }}/> : null;
  if (pdf) return url ? <iframe title={file.path} src={url} className="v-pdf" /> : null;
  if (/^(text\/|application\/json$)/.test(file.mediaType) && file.bytes.length <= 1024 * 1024) {
    return <pre tabIndex={0} aria-label="Document preview" className="v-text">{new TextDecoder().decode(file.bytes)}</pre>;
  }
  return <Notice>Preview supports images and text up to 1 MiB. PDF viewing requires export permission and a browser PDF reader.</Notice>;
}

function Libraries({ b, manage = false }: { b: VaultBrowser; manage?: boolean }) {
  return <nav className="v-rail" aria-label="Vault list">
    {b.libraryNames.map(lib => <button key={lib.id} aria-current={lib.id === b.selected && !manage ? "true" : undefined}
      onClick={() => {
        if (manage) {
          b.choose(lib.id);
          b.show("Manage vaults");
          b.show("Vault settings");
        } else b.choose(lib.id);
      }}>
      <Icon name="Folder" /><span className="v-label">{lib.name}<small>{lib.detail}</small></span>
      {manage ? "›" : lib.id === b.selected ? "✓" : null}
    </button>)}
    {!manage && <button className="v-manage" onClick={() => b.show("Manage vaults")}><Icon name="Settings"/> Manage vaults</button>}
  </nav>;
}

function Policy({ b }: { b: VaultBrowser }) {
  const rotate = b.screen === "Replace custodians";
  const rename = b.screen === "Rename vault";
  return <form className="stack-lg" onSubmit={e => {
    e.preventDefault();
    if (!b.busy && (rename || b.validPolicy)) void (rename ? b.rename() : b.save());
  }}>
    {!rotate && <label className="field">Vault name<input required autoComplete="off" maxLength={180} value={b.name}
      onChange={e => b.change(() => b.name = e.target.value)}/></label>}
    {rename ? <p>This changes the name on this device. The signed policy stays the same.</p> : <>
      {!rotate && <label className="field">Vault type<select value={b.kind}
        onChange={e => b.change(() => { b.kind = e.target.value as typeof b.kind; b.threshold = b.minimum; })}>
        <option value="data">Data Vault</option><option value="circle">Circle Vault</option>
      </select></label>}
      <p>{b.kind === "circle" ? "Circle requires the owner and at least three approvals. The lease lasts four hours." :
        "Data requires at least two approvals. Policy changes also require the owner."}</p>
      <fieldset className="v-choices"><legend>Custodians</legend>
        <p>✓ This device · Owner</p>
        {b.unavailableHolders.map(id => <button className="btn" key={id} type="button"
          onClick={() => b.change(() => b.holders = toggleVaultChoice(b.holders, id))}>Remove unavailable custodian {b.label(id)}</button>)}
        {b.contacts.map(c => <label key={c.id}><input type="checkbox" checked={b.holders.includes(c.id)}
          onChange={() => b.change(() => b.holders = toggleVaultChoice(b.holders, c.id))}/>{c.name}</label>)}
      </fieldset>
      {!b.contacts.length && <Notice><Link to="/pair">Pair a contact</Link> to verify their custodian device. Earlier contacts may need to pair again.</Notice>}
      <label className="field">Approvals required<select value={b.threshold} disabled={b.busy}
        onChange={e => b.change(() => b.threshold = Number(e.target.value))}>
        {Array.from({ length: Math.max(b.minimum, b.threshold, Math.min(30, b.holders.length + 1)) - b.minimum + 1 },
          (_, i) => <option key={i} value={i + b.minimum}>{i + b.minimum} approvals</option>)}
      </select></label>
      {rotate ? <><Notice>The current approval count and owner vote still apply. Changes take effect after approval and fresh verification.</Notice>
        <Purpose b={b}/></> : <p>Creates an empty draft. Protection starts when you add the first set of files.</p>}
    </>}
    <button className="btn primary" disabled={b.busy || (rename ? !b.name.trim() : !b.validPolicy) || (rotate && !b.purpose.trim())}>{rotate ? "Request policy change" : b.screen === "Create vault" ? "Create vault" : "Save changes"}</button>
    <button type="button" className="btn ghost" onClick={() => b.close(true)}>Cancel</button>
  </form>;
}
function Purpose({ b }: { b: VaultBrowser }) {
  return <label className="field">Purpose<input required autoComplete="off" maxLength={160} value={b.purpose}
    onChange={e => b.change(() => b.purpose = e.target.value)}/></label>;
}

function VaultDrawer({ b }: { b: VaultBrowser }) {
  const screen = b.screen;
  if (!screen) return null;
  const remove = screen === "Delete items";
  const choices = remove || screen === "Review deletion" ? b.rows.filter(r =>
    r.empty && (remove ? b.list.matches.some(m => m.id === r.id) : b.checked.includes(r.id))) : [];
  const ready = b.checked.length > 0 && !b.busy;
  const selected = b.item;
  return <Drawer title={screen === "Preview" ? b.preview?.path ?? "Preview" : screen}
    onClose={() => b.close()} onBack={b.stack.length > 1 ? () => b.close(true) : undefined}>
    {b.error && <Notice tone="danger">{b.error}</Notice>}
    {b.busy && <Spinner label="Working…"/>}
    {screen === "Choose vault" && <Libraries b={b}/>}
    {screen === "Manage vaults" && <>
      <button className="btn primary" onClick={() => b.show("Create vault")}>＋ Create vault</button>
      <Libraries b={b} manage/>
    </>}
    {screen === "Vault settings" && <>
      <h3>{b.title}</h3>
      {selected ? <>
        <p>{selected.kind === "circle" ? "Circle" : "Data"} · {b.status} · {selected.threshold} of {selected.holders.length} approvals required</p>
        <ul>{selected.holders.map(h => <li key={h.id}>{b.label(h.id)}{h.id === (b.state?.vault.owner.id ?? b.index?.owner) && " · Owner"}</li>)}</ul>
        {!b.state ? <>
          <button className="btn" onClick={() => b.show("Edit draft")}>Edit draft</button>
          <button className="btn v-danger" onClick={() => b.show("Delete vault")}>Delete vault</button>
        </> : <>
          {b.owner && !b.retired && <>
            <button className="btn" onClick={() => b.show("Rename vault")}>Rename vault</button>
            <button className="btn" disabled={!b.canManage} onClick={() => b.show("Replace custodians")}>Edit approval policy and custodians</button>
            <button className="btn" disabled={!b.canManage} onClick={() => b.show("Change files")}>Change files</button>
            <button className="btn" disabled={b.busy || b.pending}
              onClick={() => void b.run((x, i) => x.hold(i, b.selected, !b.state!.vault.hold))}>{b.state.vault.hold ? "Release hold" : "Place hold"}</button>
            <button className="btn v-danger" disabled={!b.canManage || !!b.retirementReason}
              onClick={() => b.show("Retire vault")}>Retire vault</button>
            <p>{b.retirementReason || "The vault is empty. Retirement needs a separate vote."}</p>
          </>}
          {b.retired && <p>Retired. History remains available. This vault cannot be reopened.</p>}
        </>}
      </> : <p>Personal belongs to this device. It cannot be deleted.</p>}
      <button className="btn" onClick={() => b.show("History")}>History</button>
      {!b.retired && <button className="btn primary" onClick={() => b.close()}>Open vault</button>}
    </>}
    {screen === "History" && <>
      {(b.index?.log ?? []).filter(entry => entry.id === b.selected).reverse().map((entry, i) =>
        <p key={i}>{new Date(entry.at).toLocaleString()} · {entry.action}</p>)}
      {!b.index?.log.some(entry => entry.id === b.selected) && <p>No recorded policy changes.</p>}
      <Link to="/review">Review signed receipts</Link>
    </>}
    {screen === "Delete vault" && <>
      <p>Remove the empty draft “{b.title}” from this device? The local history remains. This cannot erase any delivered copy.</p>
      <button className="btn danger" disabled={b.busy || !!b.state || b.personal} onClick={() => void b.discard()}>Confirm deletion</button>
      <button className="btn" onClick={() => b.close(true)}>Cancel</button>
    </>}
    {["Create vault", "Edit draft", "Replace custodians", "Rename vault"].includes(screen) && <Policy b={b}/>}
    {(screen === "Change files" || screen === "Retire vault") && <form className="stack-lg" onSubmit={event => {
      event.preventDefault();
      if (!b.busy) void b.proposeChange();
    }}>
      <p>{b.title} · revision {b.state?.vault.revision} · {selected?.threshold} approvals including the owner</p>
      {screen === "Retire vault" ? <Notice tone="danger">Permanently retire this empty vault? Signed history and prior encrypted revisions remain.
        Previously delivered copies cannot be erased.</Notice> : <>
        <p>Choose additions or list exact paths to remove. To replace a file, include its path in both.
          The current version stays protected until the owner and current quorum approve.</p>
        <label className="field">Add files<input type="file" multiple disabled={b.busy} onChange={e => {
          const files = Array.from(e.target.files ?? []).map(blob => ({ blob, path: blob.name, mediaType: blob.type || "application/octet-stream" }));
          e.target.value = "";
          void b.stage(() => readFiles(files));
        }}/></label>
        {!!b.additions.length && <label className="field">Destination folder (optional)<input value={b.destination}
          onChange={e => b.change(() => b.destination = e.target.value)} placeholder="Research/Field"/></label>}
        {b.additions.map((file, i) => <button key={i} className="btn" type="button" disabled={b.busy}
          onClick={() => b.removeAddition(i)}>Remove addition · {file.path} · {file.bytes.length} bytes</button>)}
        <label className="field">Remove paths, one per line<textarea value={b.removeText} placeholder="Research/Field/Report.txt"
          onChange={e => b.change(() => b.removeText = e.target.value)}/></label>
        <p>Review {b.additions.length} {b.additions.length === 1 ? "addition" : "additions"} and {b.removalPaths.length} {b.removalPaths.length === 1 ? "removal" : "removals"}. Custodians see counts and a signed commitment.
          Their review does not open any files.</p>
      </>}
      <Purpose b={b}/>
      <button className={"btn " + (screen === "Retire vault" ? "danger" : "primary")}
        disabled={b.busy || !b.canManage || !b.purpose.trim() || (screen === "Change files" ? !b.additions.length && !b.removalPaths.length : !!b.retirementReason)}>
        {screen === "Change files" ? "Request file changes" : "Request retirement"}</button>
      <button type="button" className="btn" onClick={() => b.close(true)}>Cancel</button>
    </form>}
    {screen === "Request access" && <form className="stack-lg" onSubmit={e => {
      e.preventDefault();
      void b.run((x, i) => x.request(i, b.selected, b.purpose, b.action, b.minutes));
    }}>
      <p>{b.title} · {b.action === "open" ? "One read-only session for all files. The deadline starts when you submit." :
        b.action === "renew" ? "Renew the four-hour Circle lease" : "Emergency recovery · five minutes"}</p>
      <Purpose b={b}/>
      {b.action === "open" && <label className="field">Duration<select value={b.minutes}
        onChange={e => b.change(() => b.minutes = Number(e.target.value) as typeof b.minutes)}>
        {[5, 15, 30].map(n => <option key={n} value={n}>{n} minutes</option>)}
      </select></label>}
      <button disabled={b.busy || !b.purpose.trim()} className="btn primary">Verify and submit</button>
    </form>}
    {screen === "Add Folder" && <form className="stack" onSubmit={e => { e.preventDefault(); void b.createFolder(); }}>
      <label className="field">Folder name<input required value={b.name} maxLength={180}
        onChange={e => b.change(() => b.name = e.target.value)}/></label>
      <button className="btn primary" disabled={b.busy || !b.name.trim()}>Create folder</button>
    </form>}
    {(remove || screen === "Review deletion") && <>
      <p>{remove ? "Select files or empty folders in Personal vault." : "Delete these items from this device?"}</p>
      <div className="v-choices">
        {choices.map(row => <label key={row.id}><FileLabel row={row} full/>{remove &&
          <input type="checkbox" checked={b.checked.includes(row.id)}
            onChange={() => b.change(() => b.checked = toggleVaultChoice(b.checked, row.id))}/>}</label>)}
        {!choices.length && <p>No files or empty folders here.</p>}
      </div>
      {remove ? <button className="btn primary" disabled={!ready} onClick={() => b.show("Review deletion")}>Review {b.checked.length} selected</button>
        : <><button className="btn danger" disabled={!ready || choices.length !== b.checked.length} onClick={() => void b.remove()}>Confirm deletion</button>
          <button className="btn" onClick={() => b.close(true)}>Edit selection</button></>}
      <button className="btn ghost" onClick={() => b.close()}>Cancel</button>
    </>}
    {screen === "Preview" && b.preview && b.readable && <>
      <p>{b.preview.bytes.length.toLocaleString()} bytes · {b.personal ? "Personal" : "Read only"}</p>
      <Preview file={b.preview} personal={b.personal}/>
      {b.personal && <>
        <button className="btn" disabled={b.busy} onClick={() => void b.exportFile(async file =>
          saveBlob(new Blob([new Uint8Array(file.bytes)], { type: "application/octet-stream" }), file.path.split("/").pop()!))}>Download</button>
        <Link className="btn primary" to={"/send?vaultFile=" + encodeURIComponent(b.preview.id)}>Send file</Link>
      </>}
    </>}
    {screen === "Search" && <>
      <label className="field">Search {b.title}<input type="search" value={b.query}
        onChange={e => b.change(() => b.query = e.target.value)}/></label>
      {b.query && !b.list.matches.length && <p>No matches.</p>}
      {b.query && b.list.matches.map(row => <button key={row.id} className="v-row" onClick={() => {
        b.close(); void b.open(row);
      }}><FileLabel row={row} full/></button>)}
      <button className="btn" onClick={() => { b.query = ""; b.close(); }}>Clear search</button>
    </>}
    {(screen === "Sort" || screen === "Filter") && (screen === "Sort" ? vaultSorts : ["", ...vaultFilters]).map(value =>
      <button className="btn" key={value} aria-pressed={(screen === "Sort" ? b.sort : b.filter) === value}
        onClick={() => { if (screen === "Sort") b.sort = value; else b.filter = value; b.close(); }}>{value || "All items"}</button>)}
  </Drawer>;
}

function Custody({ b }: { b: VaultBrowser }) {
  const state = b.state!;
  const { vault, request, votes } = state;
  return <section className="stack v-custody" aria-label="Access policy">
    <h2>{vault.circle ? "Circle" : "Data"} · {b.status}</h2>
    <p>{votes.filter(v => v.approved).length} of {vault.threshold} approvals · {vault.holders.length} custodians
      {(vault.circle || (request && request.action !== "open")) && " · Owner required"}</p>
    {vault.leaseUntil && <p>Lease ends {new Date(vault.leaseUntil).toLocaleString()}</p>}
    {request && <>
      <p>{b.label(request.requester.id)} requested {b.changeDescription || (request.action === "open" ? "read-only access to all files" : request.action)}. {request.purpose}</p>
      <p>Deadline {new Date(request.expiresAt).toLocaleString()} · revision {vault.revision}</p>
      {request.rotation && <p>Replacement roster · {request.rotation.holders.map(h => b.label(h.id)).join(", ")}</p>}
      {votes.map(v => <p key={v.voter}>{b.label(v.voter)} · {v.approved ? "Approved" : "Denied"}</p>)}
      {b.canVote && <div className="row">
        <button className="btn primary" disabled={b.busy} onClick={() => void b.run((x, i) => x.decide(i, b.selected, true))}>Approve</button>
        <button className="btn" disabled={b.busy} onClick={() => void b.run((x, i) => x.decide(i, b.selected, false))}>Deny</button>
      </div>}
    </>}
    {b.owner && !b.retired && !vault.hold && <>
      {!b.pending ? <div className="row">
        <button className="btn primary" onClick={() => b.request("open")}>Request access</button>
        {vault.circle && <button className="btn" onClick={() => b.request("renew")}>Request renewal</button>}
        {vault.emergency && <button className="btn" onClick={() => b.request("recover")}>Emergency read</button>}
      </div> : <div className="row">
        {b.status === "Ready" && <button className="btn primary" disabled={b.busy} onClick={() => void b.complete()}>
          {b.completeLabel}</button>}
        <button className="btn" disabled={b.busy} onClick={() => void b.run((x, i) => x.withdraw(i, b.selected))}>Withdraw</button>
      </div>}
    </>}
    <button className="btn" onClick={() => b.show("Vault settings")}>Vault settings</button>
  </section>;
}

export function VaultsPage() {
  const { active } = useSession();
  const [params] = useSearchParams();
  const b = useVaultBrowser(params.get("id") ?? "");
  const pick = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const clear = () => { if (b.reader || b.preview) b.endReader(); };
    const onHidden = () => { if (document.hidden) clear(); };
    document.addEventListener("visibilitychange", onHidden);
    window.addEventListener("pagehide", clear);
    return () => { document.removeEventListener("visibilitychange", onHidden); window.removeEventListener("pagehide", clear); };
  }, [b]);
  const exchange = <a href="/enterprise/vaults">Open the signed enterprise vault exchange</a>;
  if (!active) return <div className="stack-lg">
    <PageTitle eyebrow="Vaults">Libraries and shared control</PageTitle>
    <p>Set up this device to create Personal and shared vaults. Pairing never grants vault access.</p>
    <Link className="btn primary" to="/welcome">Set up this device</Link>{exchange}
  </div>;
  if (!b.index) return b.error ? <Notice tone="danger">{b.error} <button className="btn" onClick={() => void b.refresh()}>Retry</button></Notice>
    : <Spinner label="Opening vaults…"/>;
  const { matches, total } = b.list;
  const editable = b.personal || (b.item && !b.state);
  const upload = <><button className="btn primary" disabled={b.busy} onClick={() => pick.current?.click()}><Icon name="Add"/>Add Files</button>
    <input type="file" hidden multiple ref={pick} aria-label="Select files for vault" onChange={e => {
      const files = Array.from(e.target.files ?? []).map(blob => ({ blob, path: blob.name, mediaType: blob.type || "application/octet-stream" }));
      e.target.value = ""; void b.add(() => readFiles(files));
    }}/></>;
  return <div className="v-layout">
    <aside><h2>Vaults</h2><Libraries b={b}/></aside>
    <section className="v-content" aria-label="Vault browser" aria-busy={b.busy}
      onDragOver={e => e.preventDefault()} onDrop={e => {
        e.preventDefault();
        if (!editable || b.busy) return;
        const files = fromDataTransfer(e.dataTransfer);
        void b.add(async () => readFiles(await files));
      }}>
      <div className="v-heading"><h1>{b.title}</h1>
        <button className="v-selector" aria-label="Choose vault" onClick={() => b.show("Choose vault")}>{b.title}<Icon name="Down"/></button>
        {b.readable && <button className="v-icon" aria-label="Search" onClick={() => b.show("Search")}><Icon name="Search"/></button>}
      </div>
      {b.error && !b.screen && <Notice tone="danger">{b.error}</Notice>}
      {b.message && <Notice live>{b.message}</Notice>}
      {(b.warning || b.index.outbox.length > 0) && <Notice>{b.warning || "Signed updates queued for delivery."} <button className="btn" onClick={() => void b.refresh()}>Retry</button></Notice>}
      {b.busy && !b.screen && <Spinner label="Working…"/>}
      {b.reader && <Notice>Read only until {new Date(b.reader.expiresAt).toLocaleTimeString()} · <button className="btn" onClick={() => b.endReader()}>Close reader</button></Notice>}
      {b.personal && <div className="v-toolbar">
        <button className="btn" disabled={b.busy} onClick={() => b.show("Add Folder")}><Icon name="New"/>Add Folder</button>
        {upload}
        <button className="btn v-danger" disabled={b.busy || !matches.some(r => r.empty)} onClick={() => b.show("Delete items")}><Icon name="Delete"/>Delete</button>
      </div>}
      {!b.personal && !b.state && <div className="stack">
        <Notice>Empty local draft. Add files together to protect this vault. Future changes need the owner and current quorum. The encrypted review packet must fit within 480 KiB including the roster.</Notice>
        {upload}
        <button className="btn" onClick={() => b.show("Vault settings")}>Vault settings</button>
      </div>}
      {b.state && !b.reader && <Custody b={b}/>}
      {b.readable && <>
        {b.folder && <nav className="v-trail" aria-label="Folder path">
          <button onClick={() => b.enter("")}>{b.title}</button>
          {b.folder.split("/").map((part, i, parts) => <button key={i} onClick={() => b.enter(parts.slice(0, i + 1).join("/"))}>› {part}</button>)}
        </nav>}
        <div className="v-options"><span role="status">{matches.length}{matches.length !== total && " of " + total} {total === 1 ? "item" : "items"}</span>
          <button className="v-icon" aria-label={b.grid ? "List view" : "Grid view"} onClick={() => b.change(() => b.grid = !b.grid)}><Icon name={b.grid ? "List" : "Grid"}/></button>
          <button className="v-icon" aria-label="Sort" onClick={() => b.show("Sort")}><Icon name="Sort"/></button>
          <button className="v-icon" aria-label="Filter" onClick={() => b.show("Filter")}><Icon name="Filter"/></button>
        </div>
        {(b.query || b.filter) && <button className="btn" onClick={() => b.enter(b.folder)}>Clear {b.query || b.filter}</button>}
        <div className={b.grid ? "v-grid" : ""}>
          {matches.map(r => <button key={r.id} className="v-row" disabled={b.busy} onClick={() => void b.open(r)}>
            <FileLabel row={r} full={!!b.query}/>›</button>)}
        </div>
        {!matches.length && <p className="v-empty">{total ? "No matching items." : b.folder ? "This folder is empty." : "Add a folder or drop files here."}</p>}
      </>}
      <details className="v-advanced"><summary>Recovery and signed exchange</summary>
        <button className="btn" onClick={() => void b.run(async () => { b.message = await recoverCiphertext(); })}>Recover last transfer ciphertext</button>
        {exchange}
      </details>
    </section>
    <VaultDrawer b={b}/>
  </div>;
}

export function ReviewPage() {
  const [packet, setPacket] = useState("");
  const [checkpoint, setCheckpoint] = useState("");
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void import("../lib/receipts-store").then(({ localReceiptPacket }) => localReceiptPacket()).then((p) => {
      if (!p.receipt) return;
      setPacket(JSON.stringify(p.receipt, null, 2));
      setCheckpoint(p.checkpoint);
    }).catch(() => undefined);
  }, []);

  async function verify() {
    try {
      const { verifySignalReceipt } = await import("@sealed/core");
      const { loadOrCreateHybridDevice } = await import("../lib/hybrid-store");
      const device = await loadOrCreateHybridDevice();
      if (!packet.trim() || !checkpoint.trim()) throw new Error("Paste a receipt and the checkpoint you pinned separately.");
      const ok = verifySignalReceipt(device.public, JSON.parse(packet), checkpoint);
      setResult(ok ? "Receipt verified against the pinned checkpoint." : "Receipt did not match the checkpoint.");
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  return (
    <div className="stack-lg">
      <PageTitle eyebrow="Review">Signed receipts</PageTitle>
      <p>Delivery, opening and export are different events. Verify a receipt against a checkpoint you pinned separately.</p>
      <p>An exported copy cannot be recalled.</p>
      {!packet && !checkpoint ? <p>No signed receipt yet. Open or recover a file first, then verify it against the checkpoint you pinned separately.</p> : null}
      {error && <Notice tone="danger">{error}</Notice>}
      {result && <p role="status">{result}</p>}
      <label>
        Checkpoint
        <input value={checkpoint} onChange={(e) => setCheckpoint(e.target.value)} aria-label="Pinned checkpoint" />
      </label>
      <label>
        Receipt
        <textarea value={packet} onChange={(e) => setPacket(e.target.value)} rows={10} aria-label="Signed receipt" />
      </label>
      <button className="btn primary" type="button" onClick={() => void verify()}>Verify receipt</button>
      <a className="btn" href="/enterprise/review">Verify enterprise receipts</a>
    </div>
  );
}
