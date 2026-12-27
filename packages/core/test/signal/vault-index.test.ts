import { afterEach, describe, expect, it, vi } from "vitest";
import { newDevice, type Device } from "../../src/enterprise/crypto";
import { applyLibraryChange, requestVault, verifyLibraryRevision, verifyRequest, voteVault } from "../../src/enterprise/vault";
import { createPersonalLibrary, createSharedLibrary } from "../../src/signal/vault-library";
import {
  VaultRepository, browseVault, findVault, vaultRows, type VaultBackend, type SealedIndex,
} from "../../src/signal/vault-index";
import { VaultExchange, vaultStatus, type VaultTransport } from "../../src/signal/vault-exchange";
import { VaultBrowser } from "../../src/signal/vault-browser";

const file = (path = "sample.txt") => ({ path, bytes: new TextEncoder().encode("local synthetic content"), mediaType: "text/plain" });
afterEach(() => { vi.useRealTimers(); });

function durable(device: Device, legacy: Awaited<ReturnType<VaultBackend["legacy"]>> = {}) {
  const backing = {
    saved: undefined as SealedIndex | undefined,
    fail: false, active: true, writes: true, cancelled: false, operations: [] as string[],
  };
  const backend: VaultBackend = {
    active: () => backing.active,
    writable: () => { if (!backing.writes) throw new Error("paused"); },
    confirm: async operation => {
      backing.operations.push(operation);
      if (backing.cancelled) throw new Error("cancelled");
    },
    read: async () => backing.saved,
    legacy: async () => legacy,
    commit: async (generation, next) => {
      if ((backing.saved?.generation ?? 0) !== generation) throw new Error("conflict");
      if (backing.fail) throw new Error("interrupted write");
      backing.saved = structuredClone(next);
    },
  };
  return { backing, repo: new VaultRepository(device, backend), relaunch: () => new VaultRepository(device, backend) };
}

describe("Signal vault catalog", () => {
  it("resumes interrupted migration without rewriting legacy IDs, ciphertext or pending decisions", async () => {
    const [owner, peer] = [newDevice(), newDevice()];
    const personal = await createPersonalLibrary(owner, [file("reports/old.txt")]);
    const shared = await createSharedLibrary(owner, [owner.public, peer.public], 2, [file()]);
    const request = requestVault(shared.vault, owner, "archive");
    const votes = [voteVault(shared.vault, request, owner.public, owner, true)];
    const legacy = { personal, shared: { kind: "data" as const, threshold: 2, vault: shared.vault, files: shared.files, request, votes } };
    const copy = structuredClone(legacy);
    const { backing, repo, relaunch } = durable(owner, legacy);
    backing.fail = true;
    await expect(repo.read()).rejects.toThrow("interrupted");
    expect(backing.saved).toBeUndefined();
    backing.fail = false;
    const migrated = await relaunch().read();
    expect(migrated.personal).toEqual(personal);
    expect(migrated.items[0]?.state).toEqual(legacy.shared);
    expect(migrated.folders).toEqual(["reports"]);
    expect(await relaunch().read()).toEqual(migrated);
    expect(JSON.stringify(backing.saved)).not.toContain("old.txt");
    await repo.addFiles([file("reports/new.txt")]);
    const next = await relaunch().read();
    expect(next.personal?.files[0]).toEqual(personal.files[0]);
    expect(next.personal?.files).toHaveLength(2);
    expect(next.items[0]?.state).toEqual(copy.shared);
    expect(legacy).toEqual(copy);
    const id = personal.files[0]!.id;
    backing.writes = false;
    await expect(repo.addFiles([file("pause.txt")])).rejects.toThrow("paused");
    expect((await repo.readFile(id)).bytes).toEqual(file().bytes);
    backing.active = false;
    await expect(repo.readFile(id)).rejects.toThrow("revoked-device");
    backing.active = true;
    backing.saved!.generation++;
    await expect(repo.read()).rejects.toThrow();
  }, 30000);

  it("serializes concurrent generations and rejects empty, traversal, duplicate and non-empty selections", async () => {
    const { repo } = durable(newDevice());
    const generation = (await repo.read()).generation;
    const results = await Promise.allSettled([repo.addFolder(generation, "One"), repo.addFolder(generation, "Two")]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    await expect(repo.addFolder(generation, "Three")).rejects.toThrow("changed");
    for (const path of ["", "../unsafe", "notes/./file", "/absolute", "dir\\file", "F\u202eile"]) {
      await expect(repo.addFiles([file(path)])).rejects.toThrow();
    }
    await repo.addFiles([file("Nested/data.txt")]);
    await expect(repo.addFiles([file("nested/DATA.TXT")])).rejects.toThrow();
    const index = await repo.read();
    const rows = vaultRows(index.personal!.library.entries, index.folders);
    expect(browseVault(rows, "", "DATA", "Document", "Type").matches.map(m => m.name)).toEqual(["data.txt"]);
    const id = index.personal!.files[0]!.id;
    await expect(repo.remove(index.generation, ["dir:Nested", id])).rejects.toThrow();
    await expect(repo.remove(index.generation, ["unknown"])).rejects.toThrow();
    await repo.remove(index.generation, [id]);
    await expect(repo.readFile(id)).rejects.toThrow("no longer");
    expect((await repo.read()).folders).toContain("Nested");
    await repo.remove((await repo.read()).generation, ["dir:Nested"]);
    expect((await repo.read()).folders).not.toContain("Nested");
  }, 30000);

  it("creates named Data and Circle drafts, requires fresh verification and never discards protected vaults", async () => {
    const owner = newDevice();
    const roster = [owner.public, newDevice().public, newDevice().public];
    const { backing, repo } = durable(owner);
    const start = await repo.read();
    await expect(repo.draft(start.generation, "Bad", "data", [owner.public, owner.public], 2)).rejects.toThrow("distinct");
    await expect(repo.draft(start.generation, "Bad", "circle", roster, 2)).rejects.toThrow("three");
    await expect(repo.draft(start.generation, "Bad", "circle", roster.slice(1), 3)).rejects.toThrow("owner");
    const first = await repo.draft(start.generation, "Legal", "data", roster, 2);
    const second = await repo.draft((await repo.read()).generation, "Field", "circle", roster, 3);
    const before = await repo.read();
    expect(before.items.map(i => i.id)).toEqual([first, second]);
    backing.cancelled = true;
    await expect(repo.discard(before.generation, first)).rejects.toThrow("cancelled");
    expect(await repo.read()).toEqual(before);
    backing.cancelled = false;
    await repo.discard(before.generation, second);
    const next = await repo.read();
    await expect(repo.protect(next.generation, first, [{ ...file(), bytes: new Uint8Array(210 * 1024) }])).rejects.toThrow("480 KiB");
    expect(await repo.read()).toEqual(next);
    const id = await repo.protect(next.generation, first, [file()]);
    const index = await repo.read();
    expect(findVault(index, id).state?.vault.threshold).toBe(2);
    await expect(repo.discard(index.generation, id)).rejects.toThrow();
    await expect(repo.discard(index.generation, "personal")).rejects.toThrow();
    expect(backing.operations.every(op => !op.includes("Legal"))).toBe(true);
  }, 30000);
});

function network(n: number) {
  const devices = Array.from({ length: n }, () => newDevice());
  const events: Awaited<ReturnType<VaultTransport["list"]>>["events"] = [];
  const revoked = new Set<string>();
  let online = true;
  const clients = devices.map(device => {
    const { repo, relaunch, backing } = durable(device);
    const transport: VaultTransport = {
      async resolve(id) {
        const peer = devices.find(p => p.public.id === id)!;
        return { fp: id, public: peer.public, activeDevices: revoked.has(id) ? [] : [id] };
      },
      async post(fp, message) {
        if (!online) throw new Error("offline");
        expect(fp).toBe(message.packet.recipient);
        events.push({ ...message, seq: events.length + 1, sender: device.public.id, device: device.public.id });
      },
      async list(after) {
        return { events: events.filter(e => e.packet.recipient === device.public.id && e.seq > after && e.expiresAt > Date.now()).slice(0, 8) };
      },
    };
    return { repo, backing, x: new VaultExchange(repo, transport), restart: () => new VaultExchange(relaunch(), transport) };
  });
  return { clients, roster: devices.map(d => d.public), revoked, events, connect: (value: boolean) => { online = value; } };
}

/** Reach quorum with the owner and one peer, leaving any additional holders free to deny. */
async function readyData(net: ReturnType<typeof network>, name: string, expansion = false) {
  const { repo, x } = net.clients[0]!;
  const peer = net.clients[1]!.x;
  const roster = expansion ? net.roster.slice(0, 2) : net.roster;
  const draft = await repo.draft((await repo.read()).generation, name, "data", roster, 2);
  const data = expansion ? { ...file(), bytes: new Uint8Array(157 * 1024) } : file();
  const id = await repo.protect((await repo.read()).generation, draft, [data]);
  if (expansion) await x.request(await repo.read(), id, "new custodians", "rotate", 30, net.roster);
  else await x.request(await repo.read(), id, "read");
  await x.decide(await x.sync(), id, true);
  await peer.decide(await peer.sync(), id, true);
  await peer.sync();
  const index = await x.sync();
  expect(vaultStatus(findVault(index, id).state!)).toBe("Ready");
  return { id, index };
}

it("S09 catches a denial sent during verification and fails closed on unresolved senders and write errors", async () => {
  const net = network(3);
  const { x, repo, backing } = net.clients[0]!;
  const late = net.clients[2]!.x;
  const { id, index } = await readyData(net, "Survey");
  await late.decide(await late.sync(), id, false);
  expect(vaultStatus(findVault(await x.sync(), id).state!)).toBe("Ready");

  const confirm = repo.backend.confirm;
  repo.backend.confirm = async operation => {
    await confirm(operation);
    await late.sync(); // The third custodian's signed denial arrives during the owner's prompt.
  };
  const resolve = x.transport.resolve;
  x.transport.resolve = async key => {
    if (key === late.repo.device.public.id) throw new Error("contact unavailable");
    return resolve(key);
  };
  await expect(x.complete(index, id)).rejects.toThrow("pending custodian decision");
  expect((await repo.read()).generation).toBe(index.generation);

  repo.backend.confirm = confirm;
  x.transport.resolve = resolve;
  backing.fail = true;
  await expect(x.sync()).rejects.toThrow("interrupted write");
  await expect(x.complete(index, id)).rejects.toThrow("interrupted write");
  backing.fail = false;
  await expect(x.complete(index, id)).rejects.toThrow("Review updated decisions");
  const final = findVault(await repo.read(), id).state!;
  expect(vaultStatus(final)).toBe("Denied");
  expect(final.consumed).toBeFalsy();
}, 90000);

it("S09 rejects inactive and changed replacements and roster growth that would make future reads undeliverable", async () => {
  const net = network(4);
  const { x, repo } = net.clients[0]!;
  // The original two-person vault and its signed four-person proposal both fit.
  // Encrypting two more shares would exceed the connected read packet limit.
  const { id, index } = await readyData(net, "Field notes", true);
  const joining = net.roster[3]!.id;
  net.revoked.add(joining);
  await expect(x.complete(index, id)).rejects.toThrow("replacement custodians");
  net.revoked.clear();
  const resolve = x.transport.resolve;
  x.transport.resolve = key => resolve(key === joining ? net.roster[1]!.id : key);
  await expect(x.complete(index, id)).rejects.toThrow("replacement custodians");
  x.transport.resolve = resolve;
  await expect(x.complete(index, id)).rejects.toThrow("480 KiB");
  const original = await repo.read();
  expect(original.generation).toBe(index.generation);
  expect(findVault(original, id).holders).toEqual(net.roster.slice(0, 2));
  expect(findVault(original, id).state!.vault.revision).toBe(1);
}, 120000);

it("S09 cannot redirect an open to a second ready vault while refreshing", async () => {
  const net = network(2);
  const { x, repo, backing } = net.clients[0]!;
  const first = await readyData(net, "First");
  const second = await readyData(net, "Second");
  const approvals = backing.operations.length;
  const browser: VaultBrowser = new VaultBrowser({
    exchange: async () => x,
    contacts: async () => [],
    receipt: async () => { throw new Error("No file may open"); },
    sync: async () => {
      if (browser.selected === first.id) browser.choose(second.id);
      return second.index;
    },
  }, () => {}, first.id);
  browser.index = second.index;
  await browser.complete();
  browser.dispose();
  expect(browser.selected).toBe(second.id);
  expect(browser.error).toBe("");
  expect(browser.reader).toBeNull();
  expect(backing.operations).toHaveLength(approvals);
  const after = await repo.read();
  expect(after.generation).toBe(second.index.generation);
  for (const { id } of [first, second]) expect(vaultStatus(findVault(after, id).state!)).toBe("Ready");
}, 90000);

it("S09 three of five requires owner, tracks revocation, survives retry and consumes a single read", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { clients, roster, revoked, connect } = network(5);
  const owner = clients[0]!;
  const { repo, x } = owner;
  const draft = await repo.draft((await repo.read()).generation, "Field", "circle", roster, 3);
  const id = await repo.protect((await repo.read()).generation, draft, [file("observations/field.txt")]);
  await x.request(await repo.read(), id, "study", "open", 5);
  connect(false);
  expect((await x.sync()).outbox).toHaveLength(4);
  connect(true);
  expect((await owner.restart().sync()).outbox).toHaveLength(0);
  for (const peer of clients.slice(1, 4)) {
    const incoming = await peer.x.sync();
    expect(findVault(incoming, id).state!.request?.purpose).toBe("study");
    await peer.x.decide(incoming, id, true);
    await expect(peer.x.decide(await peer.repo.read(), id, true)).rejects.toThrow("Already decided");
    await peer.x.sync();
  }
  const index = await x.sync();
  expect(findVault(index, id).state?.votes).toHaveLength(3);
  await expect(x.complete(index, id)).rejects.toThrow("Quorum");
  await x.decide(index, id, true);
  const ready = await x.sync();
  expect(vaultStatus(findVault(ready, id).state!)).toBe("Ready");
  revoked.add(roster[1]!.id);
  await expect(x.complete(ready, id)).rejects.toThrow("custodian");
  revoked.clear();
  const read = await x.complete(ready, id);
  expect(read?.files).toEqual([file("observations/field.txt")]);
  expect(read?.expiresAt).toBe(Date.now() + 5 * 60_000);
  await expect(owner.restart().complete(await repo.read(), id)).rejects.toThrow();
  await x.request(await repo.read(), id, "repeat", "open", 5);
  vi.setSystemTime(Date.now() + 5 * 60_000);
  const after = await owner.restart().sync();
  expect(vaultStatus(findVault(after, id).state!)).toBe("Expired");
  await expect(x.decide(after, id, true)).rejects.toThrow();
}, 90000);

it("S09 denial, withdrawal, stale events and holds cannot authorize access", async () => {
  const { clients, roster } = network(2);
  const { repo, x } = clients[0]!;
  const peer = clients[1]!.x;
  const draft = await repo.draft((await repo.read()).generation, "Records", "data", roster, 2);
  const id = await repo.protect((await repo.read()).generation, draft, [file()]);
  await x.request(await repo.read(), id, "read");
  await x.sync();
  await peer.decide(await peer.sync(), id, false);
  await peer.sync();
  const denied = await x.sync();
  expect(vaultStatus(findVault(denied, id).state!)).toBe("Denied");
  await expect(x.complete(denied, id)).rejects.toThrow();
  await x.request(denied, id, "again");
  await x.sync();
  await x.withdraw(await repo.read(), id);
  await x.sync();
  expect(vaultStatus(findVault(await peer.sync(), id).state!)).toBe("Withdrawn");
  await x.hold(await repo.read(), id, true);
  const held = await repo.read();
  await expect(x.request(held, id, "invalid")).rejects.toThrow();
  await expect(repo.discard(held.generation, id)).rejects.toThrow();
  await x.sync();
  expect(vaultStatus(findVault(await peer.sync(), id).state!)).toBe("Held");
  await x.hold(await repo.read(), id, false);
  await x.request(await repo.read(), id, "after release");
  await x.sync();
  const current = findVault(await peer.sync(), id).state!;
  expect(current.vault.revision).toBe(3);
  expect(vaultStatus(current)).toBe("Waiting");
}, 60000);

describe("S08 protected changes", () => {
  async function provision(n: number) {
    const net = network(n);
    const { x, repo, backing } = net.clients[0]!;
    const draft = await repo.draft((await repo.read()).generation, "Protected", "data", net.roster, n);
    const id = await repo.protect((await repo.read()).generation, draft, [file("before.txt")]);
    const peer = net.clients[1]!.x;
    const approve = async () => {
      await x.decide(await x.sync(), id, true);
      await peer.decide(await peer.sync(), id, true);
      await peer.sync();
      return x.sync();
    };
    return { ...net, id, repo, x, backing, approve, peer };
  }

  it("uses the old threshold and owner, carries proof to continuing custodians and rejects replay", async () => {
    const { clients, roster, x, repo, approve, peer, id } = await provision(3);
    const initial = await repo.read();
    const old = findVault(initial, id).state!.vault;
    await expect(x.requestPolicy(initial, id, "invalid", roster, 1)).rejects.toThrow();
    await x.requestPolicy(initial, id, "New custodians", roster.slice(0, 2), 2);
    const partial = await approve();
    expect(findVault(partial, id).threshold).toBe(3);
    await expect(x.complete(partial, id)).rejects.toThrow("Quorum");
    const third = clients[2]!.x;
    await third.decide(await third.sync(), id, true);
    await third.sync();
    const ready = await x.sync();
    const { request, votes } = findVault(ready, id).state!;
    expect(() => verifyRequest(old, request!, old.owner)).toThrow("unexpected request");
    await x.complete(ready, id);
    const changed = findVault(await x.sync(), id);
    expect(changed.holders).toEqual(roster.slice(0, 2));
    expect(changed.threshold).toBe(2);
    expect(changed.state!.vault.epoch).not.toBe(old.epoch);
    expect(() => verifyLibraryRevision(old, changed.state!.vault, request!, votes.slice(0, 2))).toThrow();
    expect(() => verifyLibraryRevision(old, changed.state!.vault, request!, [votes[0]!, votes[1]!, votes[1]!])).toThrow();
    expect(findVault(await peer.sync(), id).state!.vault).toEqual(changed.state!.vault);
    await expect(x.complete(ready, id)).rejects.toThrow("changed");
    await x.request(await repo.read(), id, "read");
    const opened = await x.complete(await approve(), id);
    expect(opened?.files).toEqual([file("before.txt")]);
  }, 120000);

  it("binds the staged bytes, preserves prior ciphertext on failure and applies add and remove after restart", async () => {
    const { x, repo, clients, backing, approve, id } = await provision(2);
    const before = await repo.read();
    await expect(x.requestFiles(before, id, "Unsafe", [file("../bad")], [])).rejects.toThrow("path");
    await expect(x.requestRetirement(before, id, "Early")).rejects.toThrow("Remove all files");
    const addition = file("private/after.txt");
    await x.requestFiles(before, id, "Replace document", [addition], ["before.txt"]);
    const ready = await approve();
    const state = findVault(ready, id).state!;
    expect(JSON.stringify(state.request)).not.toContain(addition.path);
    expect(JSON.stringify(backing.saved)).not.toContain(addition.path);
    expect(state.vault).toEqual(findVault(before, id).state!.vault);
    await expect(applyLibraryChange(state.vault, state.request!, repo.device, state.votes, [],
      { ...state.staged!, remove: [] })).rejects.toThrow("staged files changed");
    backing.fail = true;
    await expect(x.complete(ready, id)).rejects.toThrow("interrupted");
    backing.fail = false;
    expect((await repo.read()).generation).toBe(ready.generation);
    await clients[0]!.restart().complete(await repo.read(), id);
    const updated = await x.sync();
    const entry = findVault(updated, id);
    expect(entry.history.some(s => s.staged)).toBe(false);
    expect(entry.history[0]!.vault).toEqual(state.vault);
    await x.request(updated, id, "Review replacement");
    expect((await x.complete(await approve(), id))?.files).toEqual([addition]);
  }, 120000);

  it("requires proven emptiness, expired access, no hold and separate owner-confirmed retirement", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { x, repo, backing, peer, approve, id } = await provision(2);
    await x.request(await repo.read(), id, "Read", "open", 5);
    await x.complete(await approve(), id);
    vi.setSystemTime(Date.now() + 10);
    await x.requestFiles(await repo.read(), id, "Empty it", [], ["before.txt"]);
    await x.complete(await approve(), id);
    const empty = await x.sync();
    expect(findVault(empty, id).state!.vault.empty).toBe(true);
    await expect(x.requestRetirement(empty, id, "Early")).rejects.toThrow("grants");
    vi.setSystemTime(Date.now() + 5 * 60000);
    await x.hold(empty, id, true);
    await expect(x.requestRetirement(await repo.read(), id, "Held")).rejects.toThrow("hold");
    await x.hold(await repo.read(), id, false);
    await expect(x.requestRetirement(await repo.read(), id, "Queued")).rejects.toThrow("Deliver queued");
    await x.requestRetirement(await x.sync(), id, "End project");
    const ready = await approve();
    backing.cancelled = true;
    await expect(x.complete(ready, id)).rejects.toThrow("cancelled");
    backing.cancelled = false;
    await x.complete(ready, id);
    const final = await x.sync();
    expect(vaultStatus(findVault(final, id).state!)).toBe("Retired");
    expect(vaultStatus(findVault(await peer.sync(), id).state!)).toBe("Retired");
    expect(findVault(final, id).history.some(s => s.request?.change?.kind === "retire")).toBe(true);
    await expect(x.request(final, id, "Reopen")).rejects.toThrow();
    await expect(x.hold(final, id, true)).rejects.toThrow();
    await expect(repo.discard(final.generation, id)).rejects.toThrow();
  }, 120000);
});
