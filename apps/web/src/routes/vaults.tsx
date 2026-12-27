/** Personal, Data and Circle libraries. Storage and approval counts stay separate. */
import {
  canAuthorize,
  createAccessGrant,
  openPersonalFile,
  parseOpenedLibrary,
  placementCounts,
  searchLibrary,
  verifyAccessGrant,
} from "@sealed/core";
import type { PublicDevice } from "@sealed/core/enterprise/crypto";
import { openVault, renewVault, requestVault, setVaultHold, voteVault, withdrawVault } from "@sealed/core/enterprise/vault";
import { useEffect, useState } from "react";
import { Notice, PageTitle, Spinner, errorMessage } from "../components/ui";
import { listContacts } from "../lib/contacts-store";
import { lastPlacementId } from "../lib/place-share";
import {
  loadOrCreateHybridDevice,
  loadPersonalLibrary,
  loadSharedLibrary,
  lookupContactHybrid,
  savePersonalFiles,
  saveSharedLibrary,
  saveSharedLibraryState,
} from "../lib/hybrid-store";
import { appendReceipt } from "../lib/receipts-store";
import { useSession } from "../lib/session";

export function VaultsPage() {
  const s = useSession();
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("Loading library…");
  const [entries, setEntries] = useState<{ path: string; size: number }[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState("");
  const [kind, setKind] = useState<"personal" | "data" | "circle">("personal");
  const [contacts, setContacts] = useState<{ id: string; name: string }[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [waiting, setWaiting] = useState<string[]>([]);
  const [counts, setCounts] = useState({ storageHave: 0, storageNeed: 2, storageTotal: 3, approvalsHave: 1, approvalsNeed: 1, ownerRequired: false, ownerPresent: true });

  async function refreshCounts(nextKind: "personal" | "data" | "circle") {
    const shared = await loadSharedLibrary();
    const approvalsNeed = nextKind === "circle" ? 3 : nextKind === "data" ? 2 : 1;
    const approvalsHave = nextKind === "personal" ? 1 : (shared?.votes.filter((v) => v.approved).length ?? 0);
    let storageHave = 0;
    let storageNeed = 2;
    let storageTotal = 3;
    const placementId = await lastPlacementId();
    if (placementId) {
      try {
        const placed = (await s.client.getPlacement(placementId)) as { manifest: { k: number; n: number; slots: { index: number; domain: string }[] }; have: number[] };
        const c = placementCounts(placed.manifest as never, placed.have);
        storageHave = c.have;
        storageNeed = c.need;
        storageTotal = c.total;
      } catch {
        storageHave = 0;
      }
    }
    const ownerPresent = nextKind !== "circle" || Boolean(shared?.votes.some((v) => v.approved && v.voter === shared.vault.owner.id));
    setCounts({
      storageHave,
      storageNeed,
      storageTotal,
      approvalsHave,
      approvalsNeed,
      ownerRequired: nextKind === "circle",
      ownerPresent: nextKind === "circle" ? Boolean(ownerPresent) : true,
    });
    const holders = shared?.vault.holders.map((h) => h.id) ?? [];
    const voted = new Set((shared?.votes ?? []).filter((v) => v.approved).map((v) => v.voter));
    setWaiting(holders.filter((id) => !voted.has(id)));
  }

  useEffect(() => {
    void (async () => {
      const shared = await loadSharedLibrary();
      const nextKind = shared?.kind ?? kind;
      if (shared) setKind(shared.kind);
      await refreshCounts(nextKind);
      const people = await listContacts();
      setContacts(people.map((c) => ({ id: c.id, name: c.displayName })));
      const lib = await loadPersonalLibrary();
      if (!lib) {
        setStatus("No files yet. Add a file to your Personal library.");
        setEntries([]);
        return;
      }
      const found = searchLibrary(lib.library, query);
      setEntries(found.map((e) => ({ path: e.path, size: e.size })));
      setStatus(`${lib.library.entries.length} files in ${nextKind === "personal" ? "Personal" : nextKind === "data" ? "Data" : "Circle"}`);
    })().catch((e: unknown) => setError(errorMessage(e)));
  }, [query, s.client, s.profile.fingerprint, kind]);

  async function onFiles(list: FileList | null) {
    if (!list?.length) return;
    try {
      const files = await Promise.all([...list].map(async (f) => ({ path: f.name, mediaType: f.type || "application/octet-stream", bytes: new Uint8Array(await f.arrayBuffer()) })));
      if (kind === "personal") {
        const created = await savePersonalFiles(files);
        const opened = openPersonalFile(await loadOrCreateHybridDevice(), created.library, created.files[0]!);
        await appendReceipt("open", created.library.entries[0]!.id);
        setPreview(new TextDecoder().decode(opened.subarray(0, 400)));
        setEntries(created.library.entries.map((e) => ({ path: e.path, size: e.size })));
        setStatus("Personal library updated. Ciphertext can recover from independent storage; opening still needs its own approval count.");
        return;
      }
      const need = kind === "circle" ? 4 : 1;
      if (selected.length < need) throw new Error(kind === "circle" ? "Circle needs four paired custodians besides you." : "Data needs at least one paired custodian besides you.");
      const holders: PublicDevice[] = [(await loadOrCreateHybridDevice()).public];
      for (const fp of selected) holders.push(await lookupContactHybrid(s.client, fp));
      await saveSharedLibrary(kind, holders, files);
      await refreshCounts(kind);
      setStatus(`${kind === "circle" ? "Circle" : "Data"} library created from verified hybrid identities. Storage recovery and custodian approval stay separate.`);
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  async function requestAccess() {
    const shared = await loadSharedLibrary();
    if (!shared) throw new Error("no shared library");
    const device = await loadOrCreateHybridDevice();
    const request = requestVault(shared.vault, device, "Open the shared library");
    await saveSharedLibraryState({ ...shared, request, votes: [], withdrawals: [] });
    await refreshCounts(shared.kind);
    setStatus("Access requested. Each custodian still has to decide.");
  }

  async function decide(approve: boolean) {
    const shared = await loadSharedLibrary();
    if (!shared?.request) throw new Error("no pending request");
    const device = await loadOrCreateHybridDevice();
    const vote = voteVault(shared.vault, shared.request, shared.request.requester, device, approve);
    const grant = createAccessGrant(device, {
      vaultId: shared.vault.id,
      requestId: shared.request.id,
      requester: shared.request.requester,
      permission: "read",
      purpose: shared.request.purpose,
    });
    verifyAccessGrant(device.public, grant);
    await saveSharedLibraryState({ ...shared, votes: [...shared.votes.filter((v) => v.voter !== vote.voter), vote] });
    await appendReceipt(approve ? "open" : "delivery", shared.request.id);
    await refreshCounts(shared.kind);
  }

  async function openShared() {
    const shared = await loadSharedLibrary();
    if (!shared?.request) throw new Error("request access first");
    const release = canAuthorize(counts);
    if (!release.ok) throw new Error(release.reason);
    const opened = await openVault(shared.vault, shared.request, await loadOrCreateHybridDevice(), shared.votes, shared.withdrawals ?? []);
    const files = parseOpenedLibrary(opened);
    setPreview(new TextDecoder().decode(files[0]!.bytes.subarray(0, 400)));
    await appendReceipt("open", shared.vault.id);
    setStatus("Opened after the required approvals. Storage recovery stays a separate count.");
  }

  async function withdrawAccess() {
    const shared = await loadSharedLibrary();
    if (!shared?.request) throw new Error("no pending request");
    const withdrawal = withdrawVault(shared.vault, shared.request, await loadOrCreateHybridDevice());
    await saveSharedLibraryState({ ...shared, withdrawals: [...(shared.withdrawals ?? []), withdrawal] });
    setStatus("Request withdrawn. Approvals no longer release this revision.");
  }

  async function requestRenewal() {
    const shared = await loadSharedLibrary();
    if (!shared || shared.kind !== "circle") throw new Error("only a Circle library has a lease");
    const request = requestVault(shared.vault, await loadOrCreateHybridDevice(), "Renew the Circle lease", "renew");
    await saveSharedLibraryState({ ...shared, request, votes: [], withdrawals: [] });
    setStatus("Lease renewal requested. Circle still needs the approval count, including the owner.");
  }

  async function renewLease() {
    const shared = await loadSharedLibrary();
    if (!shared?.request || shared.request.action !== "renew") throw new Error("request a lease renewal first");
    const vault = await renewVault(shared.vault, shared.request, await loadOrCreateHybridDevice(), shared.votes, shared.withdrawals ?? []);
    await saveSharedLibraryState({ ...shared, vault, request: null, votes: [] });
    setStatus("Circle lease renewed for four hours.");
  }

  async function recoverCiphertext() {
    const placementId = await lastPlacementId();
    if (!placementId) throw new Error("no placement yet");
    const packed = (await s.client.recoverPlacement(placementId)) as Uint8Array;
    setStatus(`Recovered ${packed.length} ciphertext bytes from independent storage. Opening still needs the approval count.`);
    await appendReceipt("delivery", placementId);
    await refreshCounts(kind);
  }

  async function holdLibrary(on: boolean) {
    const shared = await loadSharedLibrary();
    if (!shared) throw new Error("no shared library");
    const vault = setVaultHold(shared.vault, await loadOrCreateHybridDevice(), on);
    await saveSharedLibraryState({ ...shared, vault });
    setStatus(on ? "Legal hold is on. Physical cleanup waits; access still needs the approval count." : "Legal hold released.");
  }

  const release = canAuthorize(counts);

  return (
    <div className="stack-lg">
      <PageTitle eyebrow="Vaults">Libraries and shared control</PageTitle>
      <p>Storage recovery and custodian approval are independent. A recipient can restore ciphertext after a site goes offline and still see whose approval is needed.</p>
      <div className="row" role="group" aria-label="Recovery counts">
        <strong>Storage {counts.storageHave} of {counts.storageTotal}</strong>
        <strong>Approvals {counts.approvalsHave} of {counts.approvalsNeed}</strong>
      </div>
      <p>{release.ok ? "Ready to open." : `Waiting: ${release.reason}. Circle also requires the owner.`}</p>
      {waiting.length > 0 && kind !== "personal" ? <p>Still needed: {waiting.join(", ")}</p> : null}
      {error && <Notice tone="danger">{error}</Notice>}
      {!s.profile.fingerprint && <Notice>Set up this browser to keep a library. Pairing never grants vault access.</Notice>}
      <label className="field">
        Library
        <select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)} aria-label="Library kind">
          <option value="personal">Personal</option>
          <option value="data">Data</option>
          <option value="circle">Circle</option>
        </select>
      </label>
      {kind !== "personal" && (
        <fieldset>
          <legend>Paired custodians with hybrid identities</legend>
          {contacts.map((c) => (
            <label key={c.id} className="row">
              <input
                type="checkbox"
                checked={selected.includes(c.id)}
                onChange={(e) => setSelected((cur) => (e.target.checked ? [...cur, c.id] : cur.filter((id) => id !== c.id)))}
              />
              {c.name}
            </label>
          ))}
          {contacts.length === 0 ? <p>Pair contacts and let them publish a hybrid identity before creating a shared library.</p> : null}
        </fieldset>
      )}
      <label className="field">
        Search
        <input value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search library" />
      </label>
      <label className="btn">
        Add files
        <input type="file" multiple hidden onChange={(e) => void onFiles(e.target.files)} />
      </label>
      <div className="row">
        <button className="btn" type="button" onClick={() => void recoverCiphertext().catch((e: unknown) => { setError(errorMessage(e)); setStatus(errorMessage(e)); })}>Recover ciphertext</button>
        {kind !== "personal" && <button className="btn" type="button" onClick={() => void requestAccess().catch((e: unknown) => setError(errorMessage(e)))}>Request access</button>}
        {kind !== "personal" && <button className="btn" type="button" onClick={() => void decide(true).catch((e: unknown) => setError(errorMessage(e)))}>Approve</button>}
        {kind !== "personal" && <button className="btn" type="button" onClick={() => void decide(false).catch((e: unknown) => setError(errorMessage(e)))}>Deny</button>}
        {kind !== "personal" && <button className="btn" type="button" onClick={() => void openShared().catch((e: unknown) => setError(errorMessage(e)))}>Open shared library</button>}
        {kind !== "personal" && <button className="btn" type="button" onClick={() => void withdrawAccess().catch((e: unknown) => setError(errorMessage(e)))}>Withdraw</button>}
        {kind === "circle" && <button className="btn" type="button" onClick={() => void requestRenewal().catch((e: unknown) => setError(errorMessage(e)))}>Request renewal</button>}
        {kind === "circle" && <button className="btn" type="button" onClick={() => void renewLease().catch((e: unknown) => setError(errorMessage(e)))}>Renew lease</button>}
        {kind !== "personal" && <button className="btn" type="button" onClick={() => void holdLibrary(true).catch((e: unknown) => setError(errorMessage(e)))}>Hold</button>}
      </div>
      <p>{status}</p>
      {!entries.length && !error ? <Spinner label={status} /> : null}
      <ul>
        {entries.map((e) => (
          <li key={e.path}>{e.path} · {e.size} bytes</li>
        ))}
      </ul>
      {preview && <pre aria-label="Preview">{preview}</pre>}
      <p className="muted">Data Vaults need at least two custodians. Circle Vaults need three, including the owner, and a four-hour lease.</p>
      <a href="/enterprise/vaults">Open the signed enterprise vault exchange</a>
    </div>
  );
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
