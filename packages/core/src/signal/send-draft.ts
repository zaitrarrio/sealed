/** Portable private selection. No selected bytes enter the router, public modes, logs, or durable history. */
import { ctEqual, fromB64url, toB64url } from "../bytes";
import { sha256 } from "../crypto/primitives";
import type { EnvelopeInput } from "../envelope/envelope";
import { MAX_FILES, sizeBucket, validatePath } from "../envelope/manifest";
import { claimCode, CodeError, parseCode } from "../protocol/codes";

export type OneTimeMethod = "qr" | "message";
export type Delivery = "auto" | "inbox";
export interface LocalFile { path: string; size: number }
export interface SendVaultFile { id: string; name: string; size: number; vaultName: string; mediaType?: string }
type ReadVault = (id: string) => Promise<Uint8Array>;
type VaultRef = LocalFile & { vaultId: string; digest: Uint8Array; mediaType: string };
export type DraftFile<T extends LocalFile> = T | VaultRef;

export const sendMethods = [
  { id: "qr", label: "Send by QR", detail: "Let someone scan your code", action: "Show QR code", review: "Show the recipient your one-time QR code. Compare the safety code before approving their device." },
  { id: "message", label: "Invite someone", detail: "Share a one-time link by message", action: "Create invitation", review: "Share the link privately. Compare the safety code before approving their device. This won’t pair you." },
] as const;

/** Reserve names already in the batch so a generated suffix never takes another file's name. */
export function distinctPaths<T extends LocalFile>(files: readonly T[]): T[] {
  const names = files.map(f => validatePath(f.path));
  const used = new Set(names);
  const counts = new Map<string, number>();
  return files.map((file, i) => {
    const name = names[i]!;
    let count = counts.get(name) ?? 0;
    const dot = name.lastIndexOf(".");
    const split = dot > name.lastIndexOf("/") + 1 ? dot : name.length;
    let path = name;
    if (count > 0) {
      do {
        path = validatePath(name.slice(0, split) + " (" + (++count) + ")" + name.slice(split));
      } while (used.has(path));
    }
    counts.set(name, count || 1);
    used.add(path);
    return path === file.path ? file : { ...file, path };
  });
}

export function checkedSelection<T extends LocalFile>(files: readonly T[]): T[] {
  if (files.length > MAX_FILES) throw new Error("Choose at most " + MAX_FILES + " files.");
  let size = 0;
  for (const f of files) {
    if (!Number.isSafeInteger(f.size) || f.size < 0) throw new Error("Could not read the size of " + f.path);
    size += f.size;
  }
  // Highest supported relay plan, including the segment tags and the manifest estimate from startShare.
  if (sizeBucket(size + Math.max(1, Math.ceil(size / 1048576)) * 16 + 4096) > 50 * 1024 ** 3) throw new Error("Selection exceeds the 50 GiB encrypted transfer limit.");
  return distinctPaths(files);
}

export async function selectVaultFile(file: SendVaultFile, read: ReadVault): Promise<VaultRef> {
  const bytes = await read(file.id);
  try {
    if (bytes.length !== file.size) throw new Error("Vault file changed. Select it again.");
    return { path: validatePath(file.name), size: bytes.length, mediaType: file.mediaType || "application/octet-stream", vaultId: file.id, digest: sha256(bytes) };
  } finally { bytes.fill(0); }
}

async function verifiedBytes(ref: VaultRef, read: ReadVault) {
  const bytes = await read(ref.vaultId);
  if (ref.size !== bytes.length || !ctEqual(ref.digest, sha256(bytes))) {
    bytes.fill(0);
    throw new Error("Vault file changed. Remove it and select it again.");
  }
  return bytes;
}

/** Each encryption attempt (including Live fallback) opens a fresh, authorized source. */
export function prepareSelection<T extends LocalFile>(files: readonly DraftFile<T>[], local: (files: T[]) => EnvelopeInput[], read: ReadVault) {
  if (!files.length) throw new Error("Choose at least one file.");
  const selection = checkedSelection(files);
  return {
    inputs: () => selection.map((file): EnvelopeInput => {
      if (!("vaultId" in file)) return local([file])[0]!;
      const stream = async function* () {
        const bytes = await verifiedBytes(file, read);
        try { yield bytes; } finally { bytes.fill(0); }
      };
      return { path: file.path, size: file.size, mediaType: file.mediaType, data: stream() };
    }),
    checkRelease: async () => {
      for (const file of selection) if ("vaultId" in file) (await verifiedBytes(file, read)).fill(0);
    },
  };
}

/** Preserve all 128 secret bits. Six-digit comparison codes never authorize a pickup. */
export function manualPickup(link: string): string {
  const parsed = parseCode(link);
  if (parsed.kind !== "claim") throw new CodeError("Expected a file pickup link");
  return toB64url(parsed.transferId) + "#" + toB64url(parsed.claimSecret);
}

export function pickupLink(text: string, origin: string, allowed: readonly string[]): string {
  const raw = text.trim();
  const match = /^([A-Za-z0-9_-]{22})#([A-Za-z0-9_-]{22})$/.exec(raw);
  const url = match ? claimCode(origin, fromB64url(match[1]!), fromB64url(match[2]!)) : raw;
  if (parseCode(url, allowed).kind !== "claim") throw new CodeError("Scan a one-time file QR or enter the full pickup code");
  const code = manualPickup(url);
  if (match ? raw !== code : !url.endsWith("/c/" + code)) throw new CodeError("Check the pickup code and try again");
  return url;
}

export type DraftStep = "landing" | "edit" | "vault" | "recipient" | "review" | "sent";
export interface DraftContact { id: string; displayName: string; blocked?: {reason: string} }
export interface DraftProgress { phase: "connecting" | "sending" | "fallback" | "done"; route: "live" | "stored"; bytes: number; total: number; note?: string }
export interface DraftState<T extends LocalFile> {
  step: DraftStep;
  files: DraftFile<T>[];
  contacts?: DraftContact[];
  available?: SendVaultFile[];
  checked: string[];
  method?: OneTimeMethod;
  contact?: DraftContact;
  delivery: Delivery;
  busy: boolean;
  error?: string;
  progress?: DraftProgress;
  notice?: string;
}
interface DraftActions<T extends LocalFile> {
  listContacts(): Promise<DraftContact[]>;
  listSendFiles(): Promise<SendVaultFile[]>;
  readSendFile: ReadVault;
  toEnvelopeInputs(files: T[]): EnvelopeInput[];
  direct(method: OneTimeMethod, selection: ReturnType<typeof prepareSelection<T>>, ctl: AbortController): Promise<void>;
  paired(fp: string, files: () => EnvelopeInput[], opts: {
    signal: AbortSignal; delivery: Delivery; onProgress: (progress: DraftProgress) => void; checkRelease: () => Promise<void>;
  }): Promise<{route: "stored" | "live"}>;
}

function initial<T extends LocalFile>(): DraftState<T> {
  return { step: "landing", files: [], busy: false, checked: [], delivery: "inbox" };
}

/** Both clients use the same transitions. Keep a separate instance for each active identity. */
export class SendDraft<T extends LocalFile> {
  private state = initial<T>();
  private listeners = new Set<() => void>();
  private previous: DraftStep[] = [];
  private controller?: AbortController;
  constructor(private readonly api: DraftActions<T>) {}
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  snapshot = () => this.state;
  private update(patch: Partial<DraftState<T>>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach(listener => listener());
  }
  private go(step: DraftStep) {
    if (step !== this.state.step) this.previous.push(this.state.step);
    this.update({ step, error: undefined });
  }
  reset = () => {
    this.cancel();
    this.previous = [];
    this.state = initial<T>();
    this.update({});
  };
  cancel = () => this.controller?.abort();
  dismiss = () => {
    if (this.state.busy) return;
    this.previous = [];
    this.update({ step: "landing", error: undefined, method: undefined, contact: undefined, checked: [], available: undefined });
  };
  back = () => {
    if (this.state.busy) return;
    if (this.state.step === "sent") return this.reset();
    const step = this.previous.pop() ?? "landing";
    if (!this.state.files.length && step !== "edit" && step !== "vault") return this.dismiss();
    this.update({ step, error: undefined });
  };
  report = (e: unknown) => this.update({ error: e instanceof Error ? e.message : String(e) });
  private async run(action: () => Promise<void>) {
    if (this.state.busy) return;
    this.update({ busy: true, error: undefined });
    try { await action(); }
    catch (e) { this.report(e); }
    finally { this.update({ busy: false }); }
  }
  async loadContacts(fp?: string) {
    try {
      const contacts = await this.api.listContacts();
      this.update({ contacts });
      if (fp && !this.state.busy) {
        const contact = contacts.find(c => c.id === fp);
        if (!contact) throw new Error("This contact is no longer paired.");
        this.update({ contact, method: undefined, delivery: "inbox" });
        if (this.state.files.length) this.go("review");
      }
    } catch (e) { this.report(e); }
  }
  add = (files: readonly DraftFile<T>[]) => {
    if (!files.length || this.state.busy) return;
    try {
      this.update({ files: checkedSelection([...this.state.files, ...files]), error: undefined });
      if (this.state.step === "landing") this.proceed();
    } catch (e) { this.report(e); }
  };
  remove = (index: number) => {
    if (!this.state.busy) this.update({ files: this.state.files.filter((_, i) => i !== index) });
  };
  openVault = (fileId?: string) => this.run(async () => {
    this.go("vault");
    this.update({ checked: [], available: undefined });
    const available = await this.api.listSendFiles();
    this.update({ available });
    if (fileId) {
      if (!available.some(f => f.id === fileId)) throw new Error("This vault file is unavailable for sending.");
      this.update({ checked: [fileId] });
    }
  });
  toggle = (id: string) => {
    const checked = this.state.checked;
    if (!this.state.busy) this.update({ checked: checked.includes(id) ? checked.filter(k => k !== id) : [...checked, id] });
  };
  addVault = () => this.run(async () => {
    const selected = this.state.available?.filter(f => this.state.checked.includes(f.id)) ?? [];
    if (!selected.length) throw new Error("Select a vault file.");
    const added = [];
    for (const file of selected) added.push(await selectVaultFile(file, this.api.readSendFile));
    this.update({ files: checkedSelection([...this.state.files, ...added]), available: undefined, checked: [] });
    const step = this.previous.pop() ?? "landing";
    this.update({ step });
    if (step === "landing") this.proceed();
  });
  edit = () => this.go("edit");
  proceed = () => {
    if (!this.state.files.length) return;
    if (this.state.step === "edit") return this.back();
    this.go(this.state.contact || this.state.method ? "review" : "recipient");
  };
  changeRecipient = () => {
    this.update({ method: undefined, contact: undefined });
    this.previous = ["landing"];
    this.update({ step: "recipient", error: undefined });
  };
  choose = (to: DraftContact | OneTimeMethod) => {
    this.update({ contact: typeof to === "string" ? undefined : to, method: typeof to === "string" ? to : undefined, delivery: "inbox", progress: undefined, notice: undefined });
    this.go("review");
  };
  setDelivery = (delivery: Delivery) => this.update({ delivery });
  submit = (onDirect: () => void) => this.run(async () => {
    const { step, files, method, contact, delivery } = this.state;
    if (step !== "review" || (!contact && !method)) throw new Error("Choose a recipient first.");
    if (contact?.blocked) throw new Error(contact.blocked.reason);
    const selection = prepareSelection(files, this.api.toEnvelopeInputs, this.api.readSendFile);
    const ctl = this.controller = new AbortController();
    this.update({ progress: undefined, notice: undefined });
    try {
      if (method) {
        await this.api.direct(method, selection, ctl);
        this.dismissAfterDirect();
        onDirect();
      } else if (contact) {
        const result = await this.api.paired(contact.id, selection.inputs, {
          delivery, signal: ctl.signal, checkRelease: selection.checkRelease,
          onProgress: progress => this.update({ progress, notice: progress.note ?? this.state.notice }),
        });
        this.update({ step: "sent", files: [], progress: { phase: "done", route: result.route, bytes: 1, total: 1 } });
      }
    } finally { this.controller = undefined; }
  });
  private dismissAfterDirect() {
    this.previous = [];
    this.update({ step: "landing", method: undefined, contact: undefined });
  }
}
