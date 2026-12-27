/** Shared navigation, commands and reader lifecycle for the standard web and Expo clients. */
import type { VaultRequest } from "../enterprise/vault";
import { hash } from "../enterprise/crypto";
import { type VaultExchange, vaultStatus } from "./vault-exchange";
import { browseVault, findVault, vaultName, vaultRows, type VaultIndex, type VaultItem, type VaultRow } from "./vault-index";
import { type VaultFile } from "./vault-library";

export type VaultScreen = "Choose vault" | "Manage vaults" | "Vault settings" | "Create vault" | "Edit draft" | "Delete vault" |
  "Replace custodians" | "Rename vault" | "Add Folder" | "Delete items" | "Review deletion" | "Preview" |
  "Search" | "Sort" | "Filter" | "Request access" | "History";
export const vaultSorts = ["A–Z", "Z–A", "Type"];
export const vaultFilters = ["Folder", "Document", "Image", "Other"];
export const toggleVaultChoice = (choices: string[], id: string) =>
  choices.includes(id) ? choices.filter(x => x !== id) : [...choices, id];

type Reader = Awaited<ReturnType<VaultExchange["complete"]>>;
export interface VaultServices {
  foreground?(): boolean;
  exchange(): Promise<VaultExchange>;
  sync(): Promise<VaultIndex>;
  contacts(): Promise<{ id: string; name: string }[]>;
  receipt(kind: "open" | "export", id: string): Promise<unknown>;
}

export class VaultBrowser {
  index: VaultIndex | null = null;
  contacts: { id: string; name: string }[] = [];
  selected = "";
  folder = "";
  filter = "";
  sort = "A–Z";
  query = "";
  grid = false;
  stack: VaultScreen[] = [];
  busy = false;
  error = "";
  warning = "";
  message = "";
  name = "";
  kind: VaultItem["kind"] = "data";
  threshold = 2;
  holders: string[] = [];
  checked: string[] = [];
  purpose = "";
  minutes: 5 | 15 | 30 = 30;
  action: VaultRequest["action"] = "open";
  reader: Reader = null;
  preview: (VaultFile & { id: string }) | null = null;
  private alive = true;
  private refreshing = false;
  private epoch = 0;

  constructor(private services: VaultServices, private notify: () => void, initial = "") {
    this.selected = initial;
  }

  get screen() { return this.stack.at(-1); }
  get item() { return this.index?.items.find(i => i.id === this.selected); }
  get state() { return this.item?.state ?? null; }
  get owner() { return !this.state || this.state.vault.owner.id === this.index?.owner; }
  get title() { return this.item?.name ?? "Personal vault"; }
  get personal() { return !this.selected; }
  get readable() { return this.personal || Boolean(this.reader && this.reader.expiresAt > Date.now()); }
  get status() { return this.state ? vaultStatus(this.state) : "Draft"; }
  get pending() { return this.status === "Waiting" || this.status === "Ready"; }
  get minimum() { return this.kind === "data" ? 2 : 3; }
  get validPolicy() {
    return this.name.trim() && this.holders.length + 1 >= this.threshold && this.threshold >= this.minimum &&
      this.threshold <= 30 && this.holders.length <= 29 && Number.isInteger(this.threshold);
  }
  get canVote() {
    return this.pending && this.state && !this.state.votes.some(v => v.voter === this.index?.owner);
  }
  get rows(): VaultRow[] {
    if (this.personal) return vaultRows(this.index?.personal?.library.entries ?? [], this.index?.folders);
    if (!this.reader || !this.readable) return [];
    return vaultRows(this.reader.files.map((f, i) => ({ path: f.path, mediaType: f.mediaType, size: f.bytes.length, id: String(i) })));
  }
  get list() { return browseVault(this.rows, this.folder, this.query, this.filter, this.sort); }
  get libraryNames() {
    return [{ id: "", name: "Personal vault", detail: "Only you" }, ...(this.index?.items ?? []).map(i => ({
      id: i.id, name: i.name, detail: i.kind === "circle" ? "Circle · " + (i.state ? vaultStatus(i.state) : "Draft")
        : "Data · " + (i.state ? vaultStatus(i.state) : "Draft"),
    }))];
  }
  label(id: string) {
    return id === this.index?.owner ? "This device" : this.contacts.find(p => p.id === id)?.name ?? id.slice(0, 12);
  }
  change(fn: () => void) { fn(); if (this.alive) this.notify(); }
  private clearPreview() {
    if (this.personal) this.preview?.bytes.fill(0);
    this.preview = null;
  }
  private clearReader() {
    this.clearPreview();
    for (const file of this.reader?.files ?? []) file.bytes.fill(0);
    this.reader = null;
    this.epoch++;
  }
  dispose() { this.alive = false; this.clearReader(); }
  resume() { this.alive = true; }
  endReader() {
    this.clearReader();
    this.close();
    this.enter("");
  }
  enter(path: string) {
    this.folder = path;
    this.query = "";
    this.filter = "";
    this.notify();
  }
  choose(id: string) {
    this.clearReader();
    this.selected = id;
    this.close();
    this.enter("");
  }
  show(screen: VaultScreen) {
    this.stack.push(screen);
    this.error = "";
    this.message = "";
    if (screen === "Create vault" || screen === "Edit draft" || screen === "Replace custodians" || screen === "Rename vault") {
      const item = screen === "Create vault" ? undefined : this.item;
      this.name = item?.name ?? "";
      this.kind = item?.kind ?? "data";
      this.threshold = item?.threshold ?? 2;
      this.holders = item?.holders.map(h => h.id).filter(id => id !== this.index?.owner) ?? [];
    }
    if (screen === "Add Folder") this.name = "";
    if (screen === "Delete items") this.checked = [];
    this.notify();
  }
  close(back = false) {
    this.clearPreview();
    if (back) this.stack.pop(); else this.stack = [];
    this.error = "";
    if (this.alive) this.notify();
  }
  request(action: VaultRequest["action"]) {
    this.action = action;
    this.purpose = "";
    this.minutes = 30;
    this.show("Request access");
  }
  expire() {
    if (this.reader && (Date.now() >= this.reader.expiresAt || this.state?.request?.id !== this.reader.request ||
      this.state?.vault.hold || !this.state?.consumed)) {
      this.endReader();
      this.message = "The read window ended. Request access again to reopen.";
    }
    if (this.alive) this.notify();
  }
  async refresh() {
    if (this.busy || this.refreshing) return;
    this.refreshing = true;
    try {
      const { repo } = await this.services.exchange();
      this.contacts = await this.services.contacts();
      const local = await repo.read();
      if (!this.index && this.alive) { this.index = local; this.notify(); }
      let next = local;
      try { next = await this.services.sync(); this.warning = ""; }
      catch { this.warning = "Could not refresh vault requests. Check your connection and retry."; }
      if (this.alive && !this.busy && next.generation >= (this.index?.generation ?? 0)) {
        this.index = next;
        if (this.selected && !this.item) this.choose("");
        if (this.personal && this.preview && !this.rows.some(r => r.id === this.preview?.id)) this.close();
        this.expire();
      }
    } catch (error) { this.error = error instanceof Error ? error.message : String(error); }
    finally { this.refreshing = false; if (this.alive) this.notify(); }
  }
  async run(fn: (exchange: VaultExchange, index: VaultIndex) => Promise<void>, close = true) {
    if (this.busy || !this.index) return;
    this.busy = true;
    this.error = "";
    this.message = "";
    this.notify();
    try {
      const index = this.index;
      const epoch = this.epoch;
      const exchange = await this.services.exchange();
      if (!this.alive || this.epoch !== epoch) return;
      await fn(exchange, index);
      if (!this.alive) return;
      this.index = await exchange.repo.read();
      if (this.index.outbox.length) {
        // Acknowledging delivery changes the catalog generation. Reconcile it
        // before enabling another decision against the just-rendered request.
        try {
          const next = await this.services.sync();
          if (next.generation >= this.index.generation) this.index = next;
          this.warning = "";
        } catch { this.warning = "Could not refresh vault requests. Check your connection and retry."; }
      }
      if (close) this.close();
    } catch (e) {
      this.error = e instanceof Error ? e.message : String(e);
    } finally {
      this.busy = false;
      if (this.alive) { this.notify(); void this.refresh(); }
    }
  }
  save() {
    const edit = this.screen === "Edit draft" ? this.selected : undefined;
    return this.run(async (exchange, index) => {
      const { repo } = exchange;
      const holders = [repo.device.public];
      for (const id of this.holders) holders.push((await exchange.transport.resolve(id)).public);
      if (this.screen === "Replace custodians") {
        await exchange.request(index, this.selected, this.purpose, "rotate", 30, holders);
        return;
      }
      this.choose(await repo.draft(index.generation, this.name.trim(), this.kind, holders, this.threshold, edit));
    });
  }
  rename() {
    const id = this.selected;
    const name = this.name.trim();
    return this.run(async ({ repo }, index) => {
      await repo.update(index.generation, draft => {
        const item = findVault(draft, id);
        if (!item.state || item.state.vault.owner.id !== draft.owner) throw new Error("Owner required");
        item.name = vaultName(name);
        draft.log.push({ id, at: Date.now(), action: "Renamed locally" });
      }, hash(["rename", id, name]));
    });
  }
  discard() {
    return this.run(async ({ repo }, index) => { await repo.discard(index.generation, this.selected); this.choose(""); });
  }
  createFolder() {
    return this.run(({ repo }, index) => {
      if (!this.personal) throw new Error("Read only");
      return repo.addFolder(index.generation, [this.folder, vaultName(this.name.trim())].filter(Boolean).join("/"));
    });
  }
  remove() {
    return this.run(({ repo }, index) => {
      if (!this.personal) throw new Error("Read only");
      return repo.remove(index.generation, this.checked);
    });
  }
  add(pick: () => Promise<VaultFile[]>) {
    const selected = this.selected;
    const prefix = this.folder ? this.folder + "/" : "";
    return this.run(async (exchange, index) => {
      const files = await pick();
      if (!files.length) return;
      try {
        if (!selected) await exchange.repo.addFiles(files.map(f => ({ ...f, path: prefix + f.path })), index.generation);
        else {
          for (const h of findVault(index, selected).holders) if (h.id !== index.owner) await exchange.transport.resolve(h.id);
          this.choose(await exchange.repo.protect(index.generation, selected, files));
        }
        this.query = "";
        this.filter = "";
        this.message = "Files added.";
      } finally { files.forEach(f => f.bytes.fill(0)); }
    });
  }
  open(row: VaultRow) {
    if (row.type === "Folder") { this.enter(row.path); return; }
    const epoch = this.epoch;
    return this.run(async ({ repo }) => {
      const file = this.personal ? await repo.readFile(row.id) : this.reader?.files[Number(row.id)];
      if (!file || !this.readable || this.services.foreground?.() === false || epoch !== this.epoch || !this.alive) { file?.bytes.fill(0); throw new Error("Reader closed"); }
      this.preview = { ...file, id: row.id };
      this.show("Preview");
      if (this.personal) await this.services.receipt("open", row.id);
    }, false);
  }
  exportFile(save: (file: VaultFile) => Promise<void>) {
    return this.run(async ({ repo }) => {
      if (!this.personal || !this.preview) throw new Error("Export is not allowed.");
      const id = this.preview.id;
      const file = await repo.readFile(id);
      try { await save(file); await this.services.receipt("export", id); }
      finally { file.bytes.fill(0); }
    }, false);
  }
  complete() {
    const epoch = this.epoch;
    const target = this.selected;
    return this.run(async (exchange, index) => {
      if (this.warning) throw new Error("Reconnect and refresh before opening.");
      const current = await this.services.sync();
      if (!this.alive || this.epoch !== epoch || target !== this.selected) return;
      if (current.generation !== index.generation) throw new Error("Review updated decisions before opening.");
      const reader = await exchange.complete(index, target);
      if (reader) {
        try {
          await this.services.receipt("open", reader.request);
          if (this.epoch !== epoch || !this.alive || this.services.foreground?.() === false || Date.now() >= reader.expiresAt) throw new Error("Reader closed");
          vaultRows(reader.files.map((f, i) => ({ ...f, size: f.bytes.length, id: String(i) })));
          this.reader = reader;
          this.enter("");
        } catch (error) { reader.files.forEach(f => f.bytes.fill(0)); throw error; }
      }
    });
  }
}
