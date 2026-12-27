import {
  LIBRARY_FILE_MAX, LIBRARY_MAX_FILES, randomBytes, toB64url, toggleVaultChoice, vaultFilters, vaultSorts,
  type VaultBrowser, type VaultFile,
} from "@sealed/core";
import { color } from "@sealed/tokens";
import { Directory, File, Paths } from "expo-file-system";
import { useLocalSearchParams, useRouter } from "expo-router";
import * as Sharing from "expo-sharing";
import { useEffect } from "react";
import { AppState, Image, KeyboardAvoidingView, Modal, Platform, Pressable, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { pickDocuments } from "../src/lib/files";
import { useSession } from "../src/lib/session";
import { recoverCiphertext, useVaultBrowser } from "../src/lib/use-vault-browser";
import { Button, Card, Field, H2, Notice, P, Row, Screen, Spinner, Stack, Tile, Title } from "../src/ui/kit";

async function pick() {
  const files = await pickDocuments();
  try {
    if (files.length > LIBRARY_MAX_FILES || files.some(f => f.size > LIBRARY_FILE_MAX)) throw new Error("Choose up to 256 files of 16 MiB each.");
    return await Promise.all(files.map(async f => ({ path: f.path, mediaType: f.mediaType, bytes: new Uint8Array(await new File(f.uri).bytes()) })));
  } finally {
    for (const file of files) {
      // DocumentPicker created a disposable cache copy. Never delete the provider's original.
      const copy = new File(file.uri);
      if (copy.uri.startsWith(Paths.cache.uri.replace(/\/+$/, "") + "/") && copy.exists) copy.delete();
    }
  }
}

async function save(file: VaultFile) {
  if (!(await Sharing.isAvailableAsync())) throw new Error("This phone does not support the system share sheet.");
  const dir = new Directory(Paths.cache, "export", toB64url(randomBytes(16)));
  dir.create({ intermediates: true });
  const name = file.path.split("/").pop()!;
  try {
    const tmp = new File(dir, name);
    tmp.create();
    await tmp.write(file.bytes);
    await Sharing.shareAsync(tmp.uri, { mimeType: file.mediaType, dialogTitle: name });
  } finally {
    // iOS resolves on presentation. Match the received-file cache's consumer grace period.
    setTimeout(() => { if (dir.exists) dir.delete(); }, 60_000);
  }
}

function Choice({ label, checked, onChange }: { label: string; checked: boolean; onChange(): void }) {
  return <Pressable accessibilityRole="checkbox" accessibilityLabel={label} accessibilityState={{ checked }}
    onPress={onChange} style={{ minHeight: 48, justifyContent: "center", borderBottomWidth: 1, borderColor: color.line }}>
    <P tone={checked ? "ok" : "default"}>{checked ? "☑" : "☐"}  {label}</P>
  </Pressable>;
}

function Policy({ b }: { b: VaultBrowser }) {
  const rotate = b.screen === "Replace custodians";
  const rename = b.screen === "Rename vault";
  return <>
    {!rotate && <Field label="Vault name" maxLength={180} value={b.name} onChangeText={name => b.change(() => b.name = name)}/>}
    {rename ? <P>The new name is local. The signed policy stays the same.</P> : <>
      {!rotate && <Row>{(["data", "circle"] as const).map(kind => <Button key={kind}
        title={kind === "data" ? "Data Vault" : "Circle Vault"} tone={b.kind === kind ? "primary" : "default"}
        onPress={() => b.change(() => { b.kind = kind; b.threshold = b.minimum; })}/>)}</Row>}
      <P>{b.kind === "circle" ? "Circle requires at least three approvals including the owner. The lease lasts four hours." :
        "At least two approvals. Policy changes also require the owner."}</P>
      <H2>Custodians</H2>
      <P tone="ok">✓ This device · Owner</P>
      {b.unavailableHolders.map(id => <Button key={id} title={"Remove unavailable custodian " + b.label(id)}
        onPress={() => b.change(() => b.holders = toggleVaultChoice(b.holders, id))}/>)}
      {b.contacts.map(c => <Choice key={c.id} label={c.name} checked={b.holders.includes(c.id)}
        onChange={() => b.change(() => b.holders = toggleVaultChoice(b.holders, c.id))}/>)}
      {!b.contacts.length && <Notice>Pair contacts to verify custodian devices. Earlier contacts may need to pair again.</Notice>}
      <Field label="Approvals required" keyboardType="number-pad" maxLength={2} editable={!b.busy}
        value={String(b.threshold || "")} onChangeText={value => b.change(() => b.threshold = Number(value))}/>
      {rotate ? <>
        <P>The current approval count and owner vote still apply. Changes take effect after approval and fresh verification.</P>
        <Field label="Purpose" maxLength={160} value={b.purpose} onChangeText={text => b.change(() => b.purpose = text)}/>
      </> : <P>This creates a draft. Protection begins when you add the first set of files.</P>}
    </>}
    <Button title={rotate ? "Request policy change" : b.screen === "Create vault" ? "Create vault" : "Save changes"}
      tone="primary" disabled={b.busy || (rename ? !b.name.trim() : !b.validPolicy) || (rotate && !b.purpose.trim())}
      onPress={() => void (rename ? b.rename() : b.save())}/>
    <Button title="Cancel" tone="ghost" onPress={() => b.close(true)}/>
  </>;
}

function Preview({ b }: { b: VaultBrowser }) {
  const router = useRouter();
  const file = b.preview!;
  const image = /^image\/(png|jpeg|webp|gif)$/.test(file.mediaType) && file.bytes.length <= 1024 * 1024;
  const text = /^(text\/|application\/json$)/.test(file.mediaType) && file.bytes.length <= 1024 * 1024;
  return <>
    <H2>{file.path}</H2>
    <P>{file.bytes.length} bytes · {b.personal ? "Personal" : "Read only"}</P>
    {text ? <P tone="default" selectable={b.personal}>{new TextDecoder().decode(file.bytes)}</P> :
      image ? <Image accessibilityLabel={file.path} resizeMode="contain" style={{ width: "100%", height: 280 }}
        source={{ uri: "data:" + file.mediaType + ";base64," + toB64url(file.bytes).replace(/-/g, "+").replace(/_/g, "/") }}/> :
        <Notice>Private previews support text and images up to 1 MiB. Other formats require export permission.</Notice>}
    {b.personal && <>
      <Button title="Save or share" disabled={b.busy} onPress={() => void b.exportFile(save)}/>
      <Button title="Send file" tone="primary" onPress={() => { b.close(); router.push({ pathname: "/send", params: { vaultFile: file.id } }); }}/>
    </>}
  </>;
}

function Details({ b }: { b: VaultBrowser }) {
  const screen = b.screen;
  const item = b.item;
  if (!screen) return null;
  const remove = screen === "Delete items";
  const choices = remove || screen === "Review deletion" ? b.rows.filter(row =>
    row.empty && (remove ? b.list.matches.some(r => r.id === row.id) : b.checked.includes(row.id))) : [];
  return <Modal visible presentationStyle="fullScreen" onRequestClose={() => b.close(true)}>
    <SafeAreaView edges={["top"]} style={{ flex: 1, backgroundColor: color.bg }}>
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <Row between style={{ paddingHorizontal: 16 }}>
          {b.stack.length > 1 && <Button title="Back" tone="ghost" onPress={() => b.close(true)}/>}
          <Button title="Close" tone="ghost" onPress={() => b.close()}/>
        </Row>
        <Screen key={screen}>
          <Title>{screen}</Title>
          {!!b.error && <Notice tone="danger">{b.error}</Notice>}
          {b.busy && <Spinner label="Working…"/>}
          {screen === "Manage vaults" && <Button title="Create vault" tone="primary" onPress={() => b.show("Create vault")}/>}
          {(screen === "Choose vault" || screen === "Manage vaults") && b.libraryNames.map(lib => <Tile key={lib.id}
            title={lib.name} desc={lib.detail} onPress={() => {
              b.choose(lib.id);
              if (screen === "Manage vaults") { b.show("Manage vaults"); b.show("Vault settings"); }
            }}/>)}
          {screen === "Choose vault" && <Button title="Manage vaults" onPress={() => b.show("Manage vaults")}/>}
          {screen === "Vault settings" && <>
            <H2>{b.title}</H2>
            {item ? <>
              <P>{item.kind} · {b.status} · {item.threshold} of {item.holders.length} approvals required</P>
              {item.holders.map(h => <P key={h.id}>{b.label(h.id)}{h.id === (b.state?.vault.owner.id ?? b.index?.owner) && " · Owner"}</P>)}
              {!b.state ? <>
                <Button title="Edit draft" onPress={() => b.show("Edit draft")}/>
                <Button title="Delete vault" tone="danger" onPress={() => b.show("Delete vault")}/>
              </> : <>
                {b.owner && !b.retired && <>
                  <Button title="Rename vault" onPress={() => b.show("Rename vault")}/>
                  <Button title="Edit policy and custodians" disabled={!b.canManage} onPress={() => b.show("Replace custodians")}/>
                  <Button title="Change files" disabled={!b.canManage} onPress={() => b.show("Change files")}/>
                  <Button title={b.state.vault.hold ? "Release hold" : "Place hold"} disabled={b.busy || b.pending}
                    onPress={() => void b.run((x, i) => x.hold(i, b.selected, !b.state!.vault.hold))}/>
                  <Button title="Retire vault" tone="danger" disabled={!b.canManage || !!b.retirementReason}
                    onPress={() => b.show("Retire vault")}/>
                  <P>{b.retirementReason || "The vault is empty. Retirement needs a separate vote."}</P>
                </>}
                {b.retired && <P>Retired. History remains available. This vault cannot be reopened.</P>}
              </>}
            </> : <P>Personal belongs to this device. It cannot be deleted.</P>}
            <Button title="History" onPress={() => b.show("History")}/>
            {!b.retired && <Button title="Open vault" tone="primary" onPress={() => b.close()}/>}
          </>}
          {screen === "History" && <>
            {b.index?.log.filter(e => e.id === b.selected).reverse().map((e, i) =>
              <P key={i}>{new Date(e.at).toLocaleString()} · {e.action}</P>)}
            {!b.index?.log.some(e => e.id === b.selected) && <P>No recorded policy changes.</P>}
          </>}
          {screen === "Delete vault" && <>
            <P>Remove the empty local draft “{b.title}”? History remains. Previously delivered copies cannot be erased.</P>
            <Button title="Confirm deletion" tone="danger" disabled={b.busy || !!b.state || b.personal} onPress={() => void b.discard()}/>
            <Button title="Cancel" onPress={() => b.close(true)}/>
          </>}
          {["Create vault", "Edit draft", "Replace custodians", "Rename vault"].includes(screen) && <Policy b={b}/>}
          {(screen === "Change files" || screen === "Retire vault") && <>
            <P>{b.title} · revision {b.state?.vault.revision} · {item?.threshold} approvals including the owner</P>
            {screen === "Retire vault" ? <Notice tone="danger">Permanently retire this empty vault? Signed history and prior encrypted revisions remain.
              Previously delivered copies cannot be erased.</Notice> : <>
              <P>Choose additions or list exact paths to remove. To replace a file, include its path in both.
                The current version stays protected until the owner and current quorum approve.</P>
              <Button title="Add files" disabled={b.busy} onPress={() => void b.stage(pick)}/>
              {!!b.additions.length && <Field label="Destination folder (optional)" autoCapitalize="none" autoCorrect={false}
                value={b.destination} placeholder="Research/Field" onChangeText={text => b.change(() => b.destination = text)}/>}
              {b.additions.map((file, i) => <Tile key={i} title={file.path} desc={"Remove addition · " + file.bytes.length + " bytes"}
                onPress={() => { if (!b.busy) b.removeAddition(i); }}/>)}
              <Field label="Remove paths, one per line" value={b.removeText} multiline autoCapitalize="none" autoCorrect={false}
                placeholder="Research/Field/Report.txt" onChangeText={text => b.change(() => b.removeText = text)}/>
              <P>Review {b.additions.length} {b.additions.length === 1 ? "addition" : "additions"} and {b.removalPaths.length} {b.removalPaths.length === 1 ? "removal" : "removals"}. Custodians see counts and a signed commitment.
                Their review does not open any files.</P>
            </>}
            <Field label="Purpose" value={b.purpose} maxLength={160} onChangeText={text => b.change(() => b.purpose = text)}/>
            <Button title={screen === "Change files" ? "Request file changes" : "Request retirement"}
              tone={screen === "Retire vault" ? "danger" : "primary"}
              disabled={b.busy || !b.canManage || !b.purpose.trim() || (screen === "Change files" ? !b.additions.length && !b.removalPaths.length : !!b.retirementReason)}
              onPress={() => void b.proposeChange()}/>
            <Button title="Cancel" tone="ghost" onPress={() => b.close(true)}/>
          </>}
          {screen === "Request access" && <>
            <P>{b.title} · {b.action === "open" ? "One read-only session for all files. The deadline starts when you submit." :
              b.action === "renew" ? "Renew four-hour lease" : "Five-minute emergency read"}</P>
            <Field label="Purpose" value={b.purpose} maxLength={160} onChangeText={text => b.change(() => b.purpose = text)}/>
            {b.action === "open" && <Row>{([5, 15, 30] as const).map(n => <Button title={n + " min"} key={n}
              tone={b.minutes === n ? "primary" : "default"} onPress={() => b.change(() => b.minutes = n)}/>)}</Row>}
            <Button title="Verify and submit" tone="primary" disabled={b.busy || !b.purpose.trim()}
              onPress={() => void b.run((x, i) => x.request(i, b.selected, b.purpose, b.action, b.minutes))}/>
          </>}
          {screen === "Add Folder" && <>
            <Field label="Folder name" value={b.name} maxLength={180} onChangeText={text => b.change(() => b.name = text)}/>
            <Button title="Create folder" tone="primary" disabled={b.busy || !b.name.trim()} onPress={() => void b.createFolder()}/>
          </>}
          {(remove || screen === "Review deletion") && <>
            <P>{remove ? "Select files or empty folders in Personal." : "Remove these items from this device?"}</P>
            {choices.map(row => remove ? <Choice key={row.id} label={row.path} checked={b.checked.includes(row.id)}
              onChange={() => b.change(() => b.checked = toggleVaultChoice(b.checked, row.id))}/> : <P key={row.id}>{row.path}</P>)}
            {!choices.length && <P>No files or empty folders here.</P>}
            {remove ? <Button title={"Review " + b.checked.length + " selected"} tone="primary" disabled={!b.checked.length}
              onPress={() => b.show("Review deletion")}/> : <>
              <Button title="Confirm deletion" tone="danger" disabled={b.busy || !b.checked.length || choices.length !== b.checked.length}
                onPress={() => void b.remove()}/>
              <Button title="Edit selection" onPress={() => b.close(true)}/>
            </>}
            <Button title="Cancel" tone="ghost" onPress={() => b.close()}/>
          </>}
          {screen === "Preview" && b.preview && b.readable && <Preview b={b}/>}
          {screen === "Search" && <>
            <Field label={"Search " + b.title} value={b.query} onChangeText={text => b.change(() => b.query = text)}/>
            {!!b.query && !b.list.matches.length && <P>No matches.</P>}
            {!!b.query && b.list.matches.map(r => <Tile key={r.id} title={r.path} desc={r.type}
              onPress={() => { b.close(); void b.open(r); }}/>)}
            <Button title="Clear search" onPress={() => { b.query = ""; b.close(); }}/>
          </>}
          {(screen === "Sort" || screen === "Filter") && (screen === "Sort" ? vaultSorts : ["", ...vaultFilters]).map(value =>
            <Button key={value} title={value || "All items"} tone={(screen === "Sort" ? b.sort : b.filter) === value ? "primary" : "default"}
              onPress={() => { if (screen === "Sort") b.sort = value; else b.filter = value; b.close(); }}/>)}
        </Screen>
      </KeyboardAvoidingView>
    </SafeAreaView>
  </Modal>;
}

function Access({ b }: { b: VaultBrowser }) {
  const { vault, request, votes } = b.state!;
  return <Card>
    <H2>{vault.circle ? "Circle" : "Data"} · {b.status}</H2>
    <P>{votes.filter(v => v.approved).length} of {vault.threshold} approvals · {vault.holders.length} custodians
      {(vault.circle || (request && request.action !== "open")) && " · Owner required"}</P>
    {vault.leaseUntil !== null && <P>Lease ends {new Date(vault.leaseUntil).toLocaleString()}</P>}
    {request && <>
      <P>{b.label(request.requester.id)} requested {b.changeDescription || (request.action === "open" ? "read-only access to all files" : request.action)}. {request.purpose}</P>
      <P>Deadline {new Date(request.expiresAt).toLocaleString()} · revision {vault.revision}</P>
      {request.rotation && <P>Replacement roster · {request.rotation.holders.map(h => b.label(h.id)).join(", ")}</P>}
      {votes.map(v => <P key={v.voter}>{b.label(v.voter)} · {v.approved ? "Approved" : "Denied"}</P>)}
      {b.canVote && <Row>
        <Button title="Approve" tone="primary" disabled={b.busy} onPress={() => void b.run((x, i) => x.decide(i, b.selected, true))}/>
        <Button title="Deny" disabled={b.busy} onPress={() => void b.run((x, i) => x.decide(i, b.selected, false))}/>
      </Row>}
    </>}
    {b.owner && !b.retired && !vault.hold && (!b.pending ? <>
      <Button title="Request access" tone="primary" onPress={() => b.request("open")}/>
      {vault.circle && <Button title="Request renewal" onPress={() => b.request("renew")}/>}
      {vault.emergency && <Button title="Emergency read" onPress={() => b.request("recover")}/>}
    </> : <>
      {b.status === "Ready" && <Button title={b.completeLabel} tone="primary" disabled={b.busy} onPress={() => void b.complete()}/>}
      <Button title="Withdraw" disabled={b.busy} onPress={() => void b.run((x, i) => x.withdraw(i, b.selected))}/>
    </>)}
    <Button title="Vault settings" onPress={() => b.show("Vault settings")}/>
  </Card>;
}

export default function Vaults() {
  const { active } = useSession();
  const { id } = useLocalSearchParams<{ id?: string }>();
  const b = useVaultBrowser(id ?? "");
  const router = useRouter();
  useEffect(() => {
    const sub = AppState.addEventListener("change", state => {
      if (state === "active") { b.expire(); void b.refresh(); }
      else if (b.reader || b.preview) b.endReader();
    });
    return () => sub.remove();
  }, [b]);
  if (!active) return <Screen><Title>Vaults</Title><P>Set up this device first. Pairing never grants vault access.</P>
    <Button title="Set up this device" onPress={() => router.push("/welcome")}/></Screen>;
  if (!b.index) return <Screen>{b.error ? <><Notice tone="danger">{b.error}</Notice>
    <Button title="Retry" onPress={() => void b.refresh()}/></> : <Spinner label="Opening vaults…"/>}</Screen>;
  const { matches, total } = b.list;
  return <Screen>
    <Row between>
      <Pressable accessibilityLabel="Choose vault" accessibilityRole="button" style={{ flex: 1, minHeight: 48, justifyContent: "center" }}
        onPress={() => b.show("Choose vault")}><H2>{b.title}  ⌄</H2></Pressable>
      {b.readable && <Button title="Search" tone="ghost" onPress={() => b.show("Search")}/>}
    </Row>
    {!!b.error && !b.screen && <Notice tone="danger">{b.error}</Notice>}
    {!!b.message && <Notice tone="ok">{b.message}</Notice>}
    {(!!b.warning || b.index.outbox.length > 0) && <>
      <Notice>{b.warning || "Signed updates queued for delivery."}</Notice><Button title="Retry" onPress={() => void b.refresh()}/>
    </>}
    {b.busy && !b.screen && <Spinner label="Working…"/>}
    {b.reader && <>
      <Notice>Read only until {new Date(b.reader.expiresAt).toLocaleTimeString()}</Notice>
      <Button title="Close reader" onPress={() => b.endReader()}/>
    </>}
    {b.personal && <Row gap={6}>
      {["Add Folder", "Add Files", "Delete"].map((action, i) => {
        const disabled = b.busy || (i === 2 && !matches.some(r => r.empty));
        return <Pressable accessibilityRole="button" accessibilityState={{ disabled }} disabled={disabled} key={action}
          style={{ flex: 1, minHeight: 50, borderWidth: 1, borderRadius: 12, borderColor: color.line, justifyContent: "center",
            backgroundColor: i === 1 ? color.amber : color.bg, opacity: disabled ? 0.5 : 1 }}
          onPress={() => i === 0 ? b.show("Add Folder") : i === 1 ? void b.add(pick) : b.show("Delete items")}>
          <Text style={{ color: i === 2 ? color.danger : i === 1 ? color.ink : color.text, fontWeight: "700", fontSize: 13,
            textAlign: "center" }}>{action}</Text>
        </Pressable>;
      })}
    </Row>}
    {!b.personal && !b.state && <>
      <Notice>Empty local draft. Add files together to protect this vault. Future changes need the owner and current quorum. The encrypted review packet must fit within 480 KiB including the roster.</Notice>
      <Button title="Add Files" tone="primary" disabled={b.busy} onPress={() => void b.add(pick)}/>
      <Button title="Vault settings" onPress={() => b.show("Vault settings")}/>
    </>}
    {b.state && !b.reader && <Access b={b}/>}
    {b.readable && <>
      {!!b.folder && <Row>
        <Button title={b.title} tone="ghost" onPress={() => b.enter("")}/>
        {b.folder.split("/").map((part, i, parts) => <Button key={i} title={part} tone="ghost" onPress={() => b.enter(parts.slice(0, i + 1).join("/"))}/>)}
      </Row>}
      <Row between>
        <P>{matches.length}{matches.length !== total && " of " + total} {total === 1 ? "item" : "items"}</P>
        <Row gap={4}>
          {["Grid view", "Sort", "Filter"].map((name, i) =>
            <Pressable accessibilityLabel={i === 0 && b.grid ? "List view" : name} accessibilityRole="button" key={name}
              style={{ minWidth: 45, minHeight: 45, alignItems: "center", justifyContent: "center" }}
              onPress={() => i === 0 ? b.change(() => b.grid = !b.grid) : b.show(i === 1 ? "Sort" : "Filter")}>
              <P tone="default">{i === 0 ? b.grid ? "List" : "Grid" : name}</P>
            </Pressable>)}
        </Row>
      </Row>
      {(!!b.query || !!b.filter) && <Button title="Clear filters and search" onPress={() => b.enter(b.folder)}/>}
      <Stack style={b.grid ? { flexDirection: "row", flexWrap: "wrap" } : undefined}>
        {matches.map(row => <View key={row.id} style={b.grid ? { width: "47%" } : undefined}>
          <Tile title={b.query ? row.path : row.name} desc={row.type === "Folder" ? row.empty ? "Empty folder" : "Folder" :
            row.size.toLocaleString() + " bytes"} onPress={() => void b.open(row)}/>
        </View>)}
      </Stack>
      {!matches.length && <P>{total ? "No matching items." : b.folder ? "This folder is empty." : "Add a folder or files here."}</P>}
    </>}
    <Button title="Recover last transfer ciphertext" tone="ghost" onPress={() => void b.run(async () => { b.message = await recoverCiphertext(); })}/>
    <Details b={b}/>
  </Screen>;
}
