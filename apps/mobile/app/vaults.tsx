/** Native Personal / Data / Circle libraries. Storage and approval counts stay separate. */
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
import { openVault, requestVault, setVaultHold, voteVault, withdrawVault } from "@sealed/core/enterprise/vault";
import * as DocumentPicker from "expo-document-picker";
import { useEffect, useState } from "react";
import { lastPlacementId } from "../src/lib/place-share";
import { listContacts } from "../src/lib/contacts-store";
import {
  loadOrCreateHybridDevice,
  loadPersonalLibrary,
  loadSharedLibrary,
  lookupContactHybrid,
  savePersonalFiles,
  saveSharedLibrary,
  saveSharedLibraryState,
} from "../src/lib/hybrid-store";
import { appendReceipt } from "../src/lib/receipts-store";
import { useSession } from "../src/lib/session";
import { Button, Field, Notice, P, Screen, Title } from "../src/ui/kit";

export default function Vaults() {
  const s = useSession();
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("Loading library…");
  const [error, setError] = useState<string | null>(null);
  const [kind, setKind] = useState<"personal" | "data" | "circle">("personal");
  const [contacts, setContacts] = useState<{ id: string; name: string }[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [preview, setPreview] = useState("");
  const [counts, setCounts] = useState({ storageHave: 0, storageNeed: 2, storageTotal: 3, approvalsHave: 1, approvalsNeed: 1, ownerRequired: false, ownerPresent: true });

  async function refresh(nextKind: "personal" | "data" | "circle") {
    const shared = await loadSharedLibrary();
    let storageHave = 0;
    const placementId = await lastPlacementId();
    if (placementId) {
      try {
        const placed = (await s.client.getPlacement(placementId)) as { manifest: never; have: number[] };
        storageHave = placementCounts(placed.manifest, placed.have).have;
      } catch {
        storageHave = 0;
      }
    }
    setCounts({
      storageHave,
      storageNeed: 2,
      storageTotal: 3,
      approvalsHave: nextKind === "personal" ? 1 : (shared?.votes.filter((v) => v.approved).length ?? 0),
      approvalsNeed: nextKind === "circle" ? 3 : nextKind === "data" ? 2 : 1,
      ownerRequired: nextKind === "circle",
      ownerPresent: nextKind !== "circle" || Boolean(shared?.votes.some((v) => v.approved && v.voter === shared.vault.owner.id)),
    });
  }

  useEffect(() => {
    void (async () => {
      const shared = await loadSharedLibrary();
      const nextKind = shared?.kind ?? kind;
      if (shared) setKind(shared.kind);
      await refresh(nextKind);
      setContacts((await listContacts()).map((c) => ({ id: c.id, name: c.displayName })));
      const lib = await loadPersonalLibrary();
      setStatus(lib ? `${searchLibrary(lib.library, query).length} matching files` : "No files yet.");
    })().catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, [query, s.client, s.profile.fingerprint, kind]);

  async function addFiles() {
    try {
      const picked = await DocumentPicker.getDocumentAsync({ multiple: true, copyToCacheDirectory: true });
      if (picked.canceled) return;
      const files = await Promise.all(picked.assets.map(async (asset) => {
        const bytes = new Uint8Array(await (await fetch(asset.uri)).arrayBuffer());
        return { path: asset.name, mediaType: asset.mimeType || "application/octet-stream", bytes };
      }));
      if (kind === "personal") {
        const created = await savePersonalFiles(files);
        openPersonalFile(await loadOrCreateHybridDevice(), created.library, created.files[0]!);
        await appendReceipt("open", created.library.entries[0]!.id);
        setStatus("Personal library updated.");
        return;
      }
      const need = kind === "circle" ? 4 : 1;
      if (selected.length < need) throw new Error(kind === "circle" ? "Circle needs four paired custodians besides you." : "Data needs at least one paired custodian besides you.");
      const holders: PublicDevice[] = [(await loadOrCreateHybridDevice()).public];
      for (const fp of selected) holders.push(await lookupContactHybrid(s.client, fp));
      await saveSharedLibrary(kind, holders, files);
      await refresh(kind);
      setStatus(`${kind === "circle" ? "Circle" : "Data"} library created from verified hybrid identities.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  const release = canAuthorize(counts);
  return (
    <Screen>
      <Title eyebrow="Vaults">Libraries and shared control</Title>
      <P>Storage {counts.storageHave} of {counts.storageTotal}. Approvals {counts.approvalsHave} of {counts.approvalsNeed}.</P>
      <P>{release.ok ? "Ready to open." : `Waiting: ${release.reason}. Circle also requires the owner.`}</P>
      {!s.profile.fingerprint ? <Notice>Set up this phone to keep a library. Pairing never grants vault access.</Notice> : null}
      {error ? <Notice tone="danger">{error}</Notice> : null}
      <Field label="Search" value={query} onChangeText={setQuery} />
      <P>{status}</P>
      <Button title="Personal" onPress={() => setKind("personal")} />
      <Button title="Data" onPress={() => setKind("data")} />
      <Button title="Circle" onPress={() => setKind("circle")} />
      {kind !== "personal" && contacts.map((c) => (
        <Button key={c.id} title={`${selected.includes(c.id) ? "Selected" : "Select"} ${c.name}`} onPress={() => setSelected((cur) => (cur.includes(c.id) ? cur.filter((id) => id !== c.id) : [...cur, c.id]))} />
      ))}
      <Button title="Add files" tone="primary" onPress={() => void addFiles()} />
      <Button title="Recover ciphertext" onPress={() => void lastPlacementId().then(async (id) => {
        if (!id) throw new Error("no placement yet");
        const packed = (await s.client.recoverPlacement(id)) as Uint8Array;
        await appendReceipt("delivery", id);
        setStatus(`Recovered ${packed.length} ciphertext bytes. Opening still needs the approval count.`);
      }).catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))} />
      {kind !== "personal" ? <Button title="Request access" onPress={() => void loadSharedLibrary().then(async (shared) => {
        if (!shared) throw new Error("no shared library");
        const request = requestVault(shared.vault, await loadOrCreateHybridDevice(), "Open the shared library");
        await saveSharedLibraryState({ ...shared, request, votes: [] });
        setStatus("Access requested.");
      }).catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))} /> : null}
      {kind !== "personal" ? <Button title="Approve" onPress={() => void loadSharedLibrary().then(async (shared) => {
        if (!shared?.request) throw new Error("no pending request");
        const device = await loadOrCreateHybridDevice();
        const vote = voteVault(shared.vault, shared.request, shared.request.requester, device, true);
        verifyAccessGrant(device.public, createAccessGrant(device, { vaultId: shared.vault.id, requestId: shared.request.id, requester: shared.request.requester, permission: "read", purpose: shared.request.purpose }));
        await saveSharedLibraryState({ ...shared, votes: [...shared.votes.filter((v) => v.voter !== vote.voter), vote] });
        await refresh(kind);
      }).catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))} /> : null}
      {kind !== "personal" ? <Button title="Open shared library" onPress={() => void loadSharedLibrary().then(async (shared) => {
        if (!shared?.request) throw new Error("request access first");
        if (!canAuthorize(counts).ok) throw new Error("insufficient quorum");
        const opened = await openVault(shared.vault, shared.request, await loadOrCreateHybridDevice(), shared.votes, shared.withdrawals ?? []);
        setPreview(new TextDecoder().decode(parseOpenedLibrary(opened)[0]!.bytes.subarray(0, 400)));
        await appendReceipt("open", shared.vault.id);
      }).catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))} /> : null}
      {kind !== "personal" ? <Button title="Withdraw" onPress={() => void loadSharedLibrary().then(async (shared) => {
        if (!shared?.request) throw new Error("no pending request");
        const withdrawal = withdrawVault(shared.vault, shared.request, await loadOrCreateHybridDevice());
        await saveSharedLibraryState({ ...shared, withdrawals: [...(shared.withdrawals ?? []), withdrawal] });
        setStatus("Request withdrawn.");
      }).catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))} /> : null}
      {kind !== "personal" ? <Button title="Hold" onPress={() => void loadSharedLibrary().then(async (shared) => {
        if (!shared) throw new Error("no shared library");
        await saveSharedLibraryState({ ...shared, vault: setVaultHold(shared.vault, await loadOrCreateHybridDevice(), true) });
        setStatus("Legal hold is on.");
      }).catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))} /> : null}
      {preview ? <P>{preview}</P> : null}
      <P>Data Vaults need at least two custodians. Circle needs three including the owner. Hardware-backed classical keys are reported separately from software post-quantum keys.</P>
    </Screen>
  );
}
