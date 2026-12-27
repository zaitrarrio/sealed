/** Connected exchange of existing signed vault operations. The relay transports opaque packets only. */
import { fromUtf8, utf8 } from "../bytes";
import { encode, hash, open, random, seal, type Device, type PublicDevice } from "../enterprise/crypto";
import {
  openVault, renewVault, requestVault, rotateVault, setVaultHold, verifyRequest, verifyVault,
  verifyVote, verifyWithdrawal, voteVault, withdrawVault,
  type Vault, type VaultRequest, type VaultVote, type VaultWithdrawal,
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
  | { type: "revision"; vault: Vault }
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
  index.outbox.push({ id, packet, to: to.id, expiresAt });
}

export function vaultStatus({ vault, request, votes, withdrawals, consumed }: SharedState) {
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

function publishRevision(index: VaultIndex, device: Device, item: VaultItem, vault: Vault) {
  // Existing custodians must see intervening signed hold and policy revisions
  // even when no read is requested. First-time holders pin on the first request.
  const expiresAt = Date.now() + 30 * 60_000;
  for (const h of vault.holders) {
    if (item.holders.some(old => old.id === h.id)) queue(index, device, h, { type: "revision", vault }, expiresAt);
  }
  archive(item, vault, null);
}

function archive(item: VaultItem, vault: Vault, request: VaultRequest | null) {
  if (item.state) item.history.push(item.state);
  item.holders = vault.holders;
  item.state = { kind: item.kind, threshold: vault.threshold, vault, files: item.state?.files ?? [], request, votes: [] };
}

function requireState(item: VaultItem): SharedState {
  if (!item.state) throw new Error("Draft has no protected content.");
  return item.state;
}
function current(item: VaultItem): SharedState & { request: VaultRequest } {
  const state = requireState(item);
  if (!state.request || !["Waiting", "Ready"].includes(vaultStatus(state))) throw new Error("No active request.");
  verifyRequest(state.vault, state.request, state.vault.owner);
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
    verifyVault(vault, sender, previous.vault);
    if (vault.revision === previous.vault.revision) return;
    if (sender.id === index.owner || !vault.holders.some(h => h.id === index.owner)) throw new Error("Unexpected revision");
    archive(item, vault, null);
    record(index, vault.id, "Received signed revision " + vault.revision);
    return;
  }
  if (message.type === "proposal") {
    const { vault, request } = message;
    verifyVault(vault, sender);
    verifyRequest(vault, request, sender);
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
    verifyWithdrawal(state.vault, state.request, w);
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
  verifyVote(state.vault, state.request, vote);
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
        const { to: _to, ...event } = entry;
        await this.transport.post(recipient.fp, event);
        delivered.add(event.id);
      } catch { /* Durable pending messages are retried on refresh and reconnect. */ }
    }
    if (delivered.size) {
      await this.repo.update(index.generation, draft => { draft.outbox = draft.outbox.filter(e => !delivered.has(e.id)); });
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

  async request(index: VaultIndex, id: string, purpose: string, action: VaultRequest["action"] = "open",
    minutes: 5 | 15 | 30 = 30, replacements?: PublicDevice[]) {
    this.repo.backend.writable();
    const { device } = this.repo;
    await this.repo.update(index.generation, async draft => {
      const item = findVault(draft, id);
      const state = requireState(item);
      const vault = state.vault;
      if (vault.owner.id !== device.public.id || vault.hold || ["Waiting", "Ready"].includes(vaultStatus(state))) {
        throw new Error("Owner required. Resolve an active request or release a hold first.");
      }
      for (const peer of replacements ?? []) if (peer.id !== device.public.id) await this.transport.resolve(peer.id);
      const request = requestVault(vault, device, purpose, action,
        replacements ? { holders: replacements, emergency: vault.emergency } : undefined, minutes);
      for (const holder of vault.holders) queue(draft, device, holder, { type: "proposal", name: item.name, vault, request }, request.expiresAt);
      archive(item, vault, request);
      record(draft, id, "Requested " + action);
    }, hash([id, action, purpose, minutes, replacements ?? null]));
  }

  async decide(index: VaultIndex, id: string, approve: boolean) {
    this.repo.backend.writable();
    const { device } = this.repo;
    await this.repo.update(index.generation, async draft => {
      const item = findVault(draft, id);
      const { request, vault, votes } = current(item);
      if (votes.some(v => v.voter === device.public.id)) throw new Error("Already decided.");
      if (request.requester.id !== device.public.id) await this.transport.resolve(request.requester.id);
      const vote = voteVault(vault, request, request.requester, device, approve);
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
      const withdrawal = withdrawVault(vault, request, device);
      item.state!.withdrawals = [withdrawal];
      for (const h of vault.holders) queue(draft, device, h, { type: "withdrawal", withdrawal }, request.expiresAt);
      record(draft, id, "Withdrawn on this device");
    }, "withdraw/" + id);
  }

  async hold(index: VaultIndex, id: string, on: boolean) {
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
        if (request.action === "rotate") {
          for (const holder of request.rotation!.holders) {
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
          const next = request.action === "renew" ? await renewVault(vault, request, device, votes, withdrawals)
            : await rotateVault(vault, request, device, votes, request.rotation!.holders, withdrawals);
          verifyVault(next, device.public, vault);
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
        record(draft, id, "Completed " + request.action);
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
