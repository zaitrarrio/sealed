/** Connected exchange of existing signed vault operations. The relay transports opaque packets only. */
import { makeLibraryPatch, type LibraryChange, type LibraryPatch } from "../enterprise/vault-content";
import { fromUtf8, utf8 } from "../bytes";
import { encode, hash, open, random, seal, type Device, type PublicDevice } from "../enterprise/crypto";
import {
  applyLibraryChange, requestLibraryChange, verifyLibraryRevision, openVault, renewVault, requestVault, rotateVault, setVaultHold, verifyRequest, verifyVault,
  verifyVote, verifyWithdrawal, voteVault, withdrawVault,
  type Vault, type LibraryRequest as VaultRequest, type VaultVote, type VaultWithdrawal,
} from "../enterprise/vault";
import { VAULT_EVENT_LIMIT, type VaultDelivery } from "../protocol/signal-api";
import { findVault, requireReviewableVault, vaultName, type SharedState, type VaultIndex, type VaultItem, type VaultRepository } from "./vault-index";
import { parseOpenedLibrary, type VaultFile } from "./vault-library";

export interface VaultPeer { fp: string; public: PublicDevice; activeDevices: string[] }
export interface VaultTransport {
  resolve(hybridId: string): Promise<VaultPeer>;
  post(fp: string, event: VaultDelivery): Promise<unknown>;
  list(after: number): Promise<{ events: (VaultDelivery & { sender: string; device: string; seq: number })[] }>;
}
type Message =
  | { type: "revision"; vault: Vault; proof?: { request: VaultRequest; votes: VaultVote[] } }
  | { type: "proposal"; vault: Vault; request: VaultRequest; name: string }
  | { type: "decision"; vote: VaultVote }
  | { type: "withdrawal"; withdrawal: VaultWithdrawal };

const context = (id: string, expiresAt: number) => "sealed/signal/vault-event/1/" + id + "/" + expiresAt;

function readMessage(device: Device, sender: PublicDevice, event: VaultDelivery): Message {
  const bytes = open(device, sender, context(event.id, event.expiresAt), event.packet);
  try { return JSON.parse(fromUtf8(bytes)) as Message; }
  finally { bytes.fill(0); }
}

/** Only invalid or unrelated protocol messages can be deferred. Storage failures must propagate. */
class DeferredVaultMessage extends Error {}

function queue(index: VaultIndex, sender: Device, to: PublicDevice, message: Message, expiresAt: number) {
  if (to.id === sender.public.id) return;
  const id = encode(random(16));
  const packet = seal(sender, to, context(id, expiresAt), utf8(JSON.stringify(message)));
  if (packet.ciphertext.length > VAULT_EVENT_LIMIT) throw new Error("The signed review packet exceeds 480 KiB. Reduce the file set or use the isolated exchange.");
  const vaultId = message.type === "decision" ? message.vote.vaultId :
    message.type === "withdrawal" ? message.withdrawal.vaultId : message.vault.id;
  index.outbox.push({ id, packet, to: to.id, expiresAt, vaultId });
}

export function vaultStatus({ vault, request, votes, withdrawals, consumed }: SharedState) {
  if (vault.retired) return "Retired";
  if (vault.hold) return "Held";
  if (!request) return "Restricted";
  if (withdrawals?.length) return "Withdrawn";
  if (consumed) return "Opened";
  if (votes.some(v => !v.approved)) return "Denied";
  if (Date.now() >= request.expiresAt || ((request.action === "open" || request.action === "rotate") &&
    vault.leaseUntil && Date.now() >= vault.leaseUntil)) return "Expired";
  const voters = new Set(votes.map(v => v.voter));
  const owner = vault.circle || request.action !== "open";
  if (voters.size < vault.threshold || (owner && !voters.has(vault.owner.id)) ||
      (request.action === "recover" && !voters.has(vault.emergency!.id))) return "Waiting";
  return "Ready";
}

/** A known active reader, signed grant or unresolved dependency blocks retirement. */
export function retirementBlock(index: VaultIndex, item: VaultItem, completing = false): string {
  const state = item.state;
  if (!state || state.vault.owner.id !== index.owner || state.vault.retired) return "Only the owner can retire a protected vault.";
  if (!state.vault.empty || state.files.length) return "Remove all files in a separate approved revision first.";
  if (state.vault.hold) return "Release the hold first.";
  if (!completing && ["Ready", "Waiting"].includes(vaultStatus(state))) return "Resolve the current request first.";
  const now = Date.now();
  if ([state, ...item.history].some(s => (s.consumed && s.request && s.request.expiresAt > now) ||
    s.grants?.some(grant => !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt > now))) return "Wait for outstanding grants and read windows to expire.";
  if (index.outbox.some(e => (!e.vaultId || e.vaultId === item.id) && e.expiresAt > now)) return "Deliver queued changes first.";
  return "";
}

function publishRevision(index: VaultIndex, device: Device, item: VaultItem, vault: Vault) {
  // Existing custodians must see intervening signed hold and policy revisions
  // even when no read is requested. First-time holders pin on the first request.
  const expiresAt = Date.now() + 30 * 60_000;
  const prior = requireState(item);
  const proof = prior.request?.change && vault.transition ? { request: prior.request, votes: [
    ...prior.votes.filter(v => v.voter === device.public.id), ...prior.votes.filter(v => v.voter !== device.public.id),
  ].slice(0, prior.vault.threshold) } : undefined;
  for (const h of vault.holders) {
    if (item.holders.some(old => old.id === h.id)) queue(index, device, h, { type: "revision", vault, proof }, expiresAt);
  }
  archive(item, vault, null);
}

function archive(item: VaultItem, vault: Vault, request: VaultRequest | null) {
  if (item.state) {
    delete item.state.staged;
    item.history.push(item.state);
  }
  item.threshold = vault.threshold;
  item.holders = vault.holders;
  item.state = { kind: item.kind, threshold: vault.threshold, vault, files: vault.empty || (vault.transition && item.state?.vault.revision !== vault.revision) ? [] : item.state?.files ?? [], request, votes: [] };
}

function requireState(item: VaultItem): SharedState {
  if (!item.state) throw new Error("Draft has no protected content.");
  return item.state;
}
function current(item: VaultItem): SharedState & { request: VaultRequest } {
  const state = requireState(item);
  if (!state.request || !["Waiting", "Ready"].includes(vaultStatus(state))) throw new Error("No active request.");
  verifyRequest(state.vault, state.request, state.vault.owner, true);
  return { ...state, request: state.request };
}
function record(index: VaultIndex, id: string, action: string) {
  index.log.push({ at: Date.now(), id, action });
}

function receive(index: VaultIndex, sender: PublicDevice, device: string, message: Message) {
  if (message.type === "revision") {
    const { vault } = message;
    const item = index.items.find(i => i.id === vault.id);
    if (!item) return;
    const previous = requireState(item);
    if (message.proof && vault.revision !== previous.vault.revision) {
      if (sender.id !== previous.vault.owner.id) throw new Error("Unexpected owner");
      const { request, votes } = message.proof;
      if (item.history.some(s => s.request?.id === request.id) ||
        (previous.request && previous.request.id !== request.id && previous.request.createdAt >= request.createdAt)) {
        throw new Error("Superseded change");
      }
      if (previous.request?.id === request.id && (previous.withdrawals?.length || previous.votes.some(v => !v.approved))) {
        throw new Error("Rejected change");
      }
      verifyLibraryRevision(previous.vault, vault, request, votes);
    } else verifyVault(vault, sender, previous.vault);
    if (vault.revision === previous.vault.revision) return;
    if (sender.id === index.owner || !vault.holders.some(h => h.id === index.owner)) throw new Error("Unexpected revision");
    archive(item, vault, null);
    record(index, vault.id, "Received signed revision " + vault.revision);
    return;
  }
  if (message.type === "proposal") {
    const { vault, request } = message;
    verifyVault(vault, sender);
    verifyRequest(vault, request, sender, true);
    if (vault.hold || !vault.holders.some(h => h.id === index.owner) || sender.id === index.owner) throw new Error("Unexpected review");
    let item = index.items.find(i => i.id === vault.id);
    if (item) {
      const previous = requireState(item);
      if (previous.request?.id === request.id || item.history.some(h => h.request?.id === request.id)) return;
      if (previous.request && previous.request.createdAt >= request.createdAt) throw new Error("Stale request");
      verifyVault(vault, sender, previous.vault);
    } else {
      let name = vaultName(message.name);
      if (name.toLowerCase() === "personal" || index.items.some(i => i.name.toLowerCase() === name.toLowerCase())) {
        name = name.slice(0, 150) + " · " + vault.id.slice(0, 12);
      }
      item = { id: vault.id, name, kind: vault.circle ? "circle" : "data", threshold: vault.threshold,
        holders: vault.holders, state: null, history: [] };
      index.items.push(item);
    }
    archive(item, vault, request);
    record(index, vault.id, "Received signed request");
    return;
  }
  if (message.type === "withdrawal") {
    const w = message.withdrawal;
    const state = requireState(findVault(index, w.vaultId));
    if (!state.request || sender.id !== state.request.requester.id || w.requestId !== state.request.id) throw new Error("Different request");
    verifyWithdrawal(state.vault, state.request, w, true);
    delete state.staged;
    state.withdrawals = [w];
    record(index, w.vaultId, "Requester withdrew");
    return;
  }
  if (message.type !== "decision") throw new Error("Unknown vault message");
  const vote = message.vote;
  const state = requireState(findVault(index, vote.vaultId));
  if (!state.request || state.request.id !== vote.requestId || state.request.requester.id !== index.owner || sender.id !== vote.voter) {
    throw new Error("Wrong decision sender or request");
  }
  if (state.votes.some(v => v.voter === sender.id) || !["Waiting", "Ready"].includes(vaultStatus(state))) return;
  verifyVote(state.vault, state.request, vote, true);
  if (!vote.approved) delete state.staged;
  state.votes.push(vote);
  state.votedBy = { ...state.votedBy, [sender.id]: device };
  record(index, vote.vaultId, (vote.approved ? "Approved by " : "Denied by ") + vote.voter.slice(0, 12));
}

export class VaultExchange {
  constructor(readonly repo: VaultRepository, readonly transport: VaultTransport) {}

  async sync() {
    let index = await this.repo.read();
    const delivered = new Set<string>();
    for (const entry of index.outbox) {
      if (entry.expiresAt <= Date.now()) { delivered.add(entry.id); continue; }
      try {
        this.repo.backend.writable();
        const recipient = await this.transport.resolve(entry.to);
        const { to: _to, vaultId: _vaultId, ...event } = entry;
        await this.transport.post(recipient.fp, event);
        delivered.add(event.id);
      } catch { /* Durable pending messages are retried on refresh and reconnect. */ }
    }
    const expiredStage = (s: SharedState | null) => !!s?.staged && vaultStatus(s) === "Expired";
    if (delivered.size || index.items.some(i => expiredStage(i.state))) {
      await this.repo.update(index.generation, draft => {
        draft.outbox = draft.outbox.filter(e => !delivered.has(e.id));
        for (const i of draft.items) if (expiredStage(i.state)) delete i.state!.staged;
      });
      index = await this.repo.read();
    }
    return this.reconcile(index);
  }

  private async reconcile(index: VaultIndex, release?: { vault: Vault; request: VaultRequest }) {
    const { device } = this.repo;
    let after = 0;
    // Iterate in arrival order. Keep unprocessed IDs eligible for later reconciliation.
    for (;;) {
      const { events } = await this.transport.list(after);
      for (const event of events) {
        if (event.seq <= after) throw new Error("Invalid vault event order");
        after = event.seq;
        const key = event.sender + "/" + event.id;
        if (index.seen.includes(key) || event.packet.recipient !== device.public.id || event.expiresAt <= Date.now()) continue;
        let sender: VaultPeer;
        let message: Message;
        let relevant = false;
        try {
          // Before release, use the signed roster to authenticate a possible decision
          // even when refreshing the contact fails. An unverified sender label alone
          // must not let an unrelated packet block a read.
          const holder = release?.vault.holders.find(h => h.id === event.packet.sender);
          if (holder && release) {
            message = readMessage(device, holder, event);
            relevant = message?.type === "decision" && message.vote?.vaultId === release.vault.id &&
              message.vote?.requestId === release.request.id;
            sender = await this.transport.resolve(holder.id);
            if (sender.public.id !== holder.id) throw new Error("Custodian changed");
          } else {
            sender = await this.transport.resolve(event.packet.sender);
            message = readMessage(device, sender.public, event);
          }
          if (sender.fp !== event.sender || !sender.activeDevices.includes(event.device)) throw new Error("Unexpected signing device");
        } catch (error) {
          if (relevant) throw new Error("Could not verify a pending custodian decision. Refresh before opening.", { cause: error });
          continue;
        }
        try {
          await this.repo.update(index.generation, draft => {
            try { receive(draft, sender.public, event.device, message); }
            catch (error) {
              if (relevant) throw error;
              throw new DeferredVaultMessage("Unrelated, stale or out-of-order vault message", { cause: error });
            }
            draft.seen = [...draft.seen, key].slice(-4096);
          });
        } catch (error) {
          if (!(error instanceof DeferredVaultMessage)) throw error;
        }
        index = await this.repo.read();
      }
      if (events.length < 8) break;
    }
    return index;
  }

  request(index: VaultIndex, id: string, purpose: string, action: VaultRequest["action"] = "open",
    minutes: 5 | 15 | 30 = 30, replacements?: PublicDevice[]) {
    return this.propose(index, id, purpose, action, minutes, replacements);
  }

  requestPolicy(index: VaultIndex, id: string, purpose: string, holders: PublicDevice[], threshold: number) {
    return this.propose(index, id, purpose, "rotate", 30, holders, { kind: "policy", threshold });
  }

  async requestFiles(index: VaultIndex, id: string, purpose: string, add: VaultFile[], remove: string[]) {
    // Shared file bytes are base64-encoded inside two encrypted envelopes.
    // Reject impossible proposals before persisting the staged files or asking for votes.
    if (add.reduce((size, f) => size + f.bytes.length, 0) * (4 / 3) ** 3 > VAULT_EVENT_LIMIT) {
      throw new Error("Choose smaller files. The encrypted review packet must fit within 480 KiB.");
    }
    const { change, patch } = makeLibraryPatch(add, remove);
    return this.propose(index, id, purpose, "rotate", 30, undefined, change, patch);
  }

  requestRetirement(index: VaultIndex, id: string, purpose: string) {
    return this.propose(index, id, purpose, "rotate", 30, undefined, { kind: "retire" });
  }

  private async propose(index: VaultIndex, id: string, purpose: string, action: VaultRequest["action"],
    minutes: 5 | 15 | 30, replacements?: PublicDevice[], change?: LibraryChange, staged?: LibraryPatch) {
    this.repo.backend.writable();
    const { device } = this.repo;
    await this.repo.update(index.generation, async draft => {
      const item = findVault(draft, id);
      const state = requireState(item);
      const vault = state.vault;
      if (vault.owner.id !== device.public.id || vault.hold || ["Waiting", "Ready"].includes(vaultStatus(state))) {
        throw new Error("Owner required. Resolve an active request or release a hold first.");
      }
      if (change?.kind === "retire") {
        const block = retirementBlock(draft, item);
        if (block) throw new Error(block);
      }
      for (const peer of replacements ?? []) if (peer.id !== device.public.id) {
        const current = await this.transport.resolve(peer.id);
        if (!current.activeDevices.length || hash(current.public) !== hash(peer)) throw new Error("Verify the proposed custodian.");
      }
      const group = replacements ? { holders: replacements, emergency: vault.emergency } : undefined;
      const request = change ? requestLibraryChange(vault, device, purpose, change, group) :
        requestVault(vault, device, purpose, action, group, minutes);
      for (const holder of vault.holders) queue(draft, device, holder, { type: "proposal", name: item.name, vault, request }, request.expiresAt);
      archive(item, vault, request);
      if (staged) item.state!.staged = staged;
      record(draft, id, "Requested " + (change?.kind ?? action));
    }, hash([id, action, purpose, minutes, replacements ?? null, change ?? null]));
  }

  async decide(index: VaultIndex, id: string, approve: boolean) {
    this.repo.backend.writable();
    const { device } = this.repo;
    await this.repo.update(index.generation, async draft => {
      const item = findVault(draft, id);
      const { request, vault, votes } = current(item);
      if (votes.some(v => v.voter === device.public.id)) throw new Error("Already decided.");
      if (request.requester.id !== device.public.id) await this.transport.resolve(request.requester.id);
      const vote = voteVault(vault, request, request.requester, device, approve, true);
      if (!approve) delete item.state!.staged;
      votes.push(vote);
      queue(draft, device, request.requester, { type: "decision", vote }, request.expiresAt);
      record(draft, id, approve ? "Approved on this device" : "Denied on this device");
    }, hash(["decide", id, findVault(index, id).state?.request?.id ?? null, approve]));
  }

  async withdraw(index: VaultIndex, id: string) {
    const { device } = this.repo;
    await this.repo.update(index.generation, draft => {
      const item = findVault(draft, id);
      const { vault, request } = current(item);
      const withdrawal = withdrawVault(vault, request, device, true);
      delete item.state!.staged;
      item.state!.withdrawals = [withdrawal];
      for (const h of vault.holders) queue(draft, device, h, { type: "withdrawal", withdrawal }, request.expiresAt);
      record(draft, id, "Withdrawn on this device");
    }, "withdraw/" + id);
  }

  async hold(index: VaultIndex, id: string, on: boolean) {
    this.repo.backend.writable();
    await this.repo.update(index.generation, draft => {
      const item = findVault(draft, id);
      const { vault } = requireState(item);
      if (["Waiting", "Ready"].includes(vaultStatus(item.state!))) throw new Error("Withdraw the request before changing a hold.");
      const next = setVaultHold(vault, this.repo.device, on);
      publishRevision(draft, this.repo.device, item, next);
      record(draft, id, on ? "Hold placed" : "Hold released");
    }, hash(["hold", id, on]));
  }

  async complete(index: VaultIndex, id: string) {
    const { device } = this.repo;
    let reader: { files: VaultFile[]; expiresAt: number; request: string } | null = null;
    let temporary: VaultFile[] = [];
    const item = findVault(index, id);
    const expected = current(item);
    if (vaultStatus(expected) !== "Ready" || expected.request.requester.id !== device.public.id) throw new Error("Quorum required.");
    try {
      await this.repo.update(index.generation, async draft => {
        const entry = findVault(draft, id);
        const { request, vault, votes, withdrawals, votedBy } = current(entry);
        for (const vote of votes) {
          if (vote.voter === device.public.id) continue;
          const peer = await this.transport.resolve(vote.voter);
          if (!peer.activeDevices.includes(votedBy?.[vote.voter] ?? "")) throw new Error("Verify the custodian again before opening.");
        }
        if (request.rotation) {
          for (const holder of request.rotation.holders) {
            if (holder.id === device.public.id) continue;
            const peer = await this.transport.resolve(holder.id);
            if (!peer.activeDevices.length || hash(peer.public) !== hash(holder)) {
              throw new Error("Verify replacement custodians again before applying the new roster.");
            }
          }
        }
        // User verification and chain refreshes may have taken time. Check for
        // decisions delivered during those awaits before reconstructing any key.
        const latest = await this.reconcile(await this.repo.read(), { vault, request });
        if (latest.generation !== draft.generation) throw new Error("Review updated decisions before opening.");
        if (request.action === "renew" || request.action === "rotate") {
          this.repo.backend.writable();
          if (request.change?.kind === "retire") {
            const block = retirementBlock(draft, entry, true);
            if (block) throw new Error(block);
          }
          const next = request.change ? await applyLibraryChange(vault, request, device, votes, withdrawals, entry.state?.staged)
            : request.action === "renew" ? await renewVault(vault, request, device, votes, withdrawals)
            : await rotateVault(vault, request, device, votes, request.rotation!.holders, withdrawals);
          if (!request.change) verifyVault(next, device.public, vault);
          requireReviewableVault(next);
          publishRevision(draft, device, entry, next);
        } else {
          const bytes = await openVault(vault, request, device, votes, withdrawals);
          try {
            temporary = parseOpenedLibrary(bytes);
            reader = { files: temporary, expiresAt: Math.min(request.expiresAt,
              request.action === "recover" ? Infinity : vault.leaseUntil ?? Infinity), request: request.id };
            entry.state!.consumed = true;
          } finally { bytes.fill(0); }
        }
        record(draft, id, "Completed " + (request.change?.kind ?? request.action));
      }, hash(["complete", id, expected.request.id, expected.votes]));
      const result = reader as { files: VaultFile[]; expiresAt: number; request: string } | null;
      if (result && Date.now() >= result.expiresAt) throw new Error("Read window ended.");
      return result;
    } catch (error) {
      for (const file of temporary) file.bytes.fill(0);
      throw error;
    }
  }
}
