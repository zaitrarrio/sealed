// node experiments/repair.mjs [--seeds=12] [--runs]
// Paired packet-erasure simulation. Both arms use the shipping Sender, codec
// and Receiver. Only the mapping from scheduler order to screen slots changes.
// Wall time is a simulated frame clock. No image, network or CPU timing here.
import assert from "node:assert/strict";
import { PAYLOAD, PROFILES, Sender, Receiver, decode } from "../public/protocol.js";

const seedCount = Number(process.argv.find(a => a.startsWith("--seeds="))?.split("=")[1] ?? 12);
assert(Number.isInteger(seedCount) && seedCount >= 1 && seedCount <= 256, "--seeds must be 1..256");
const profile = PROFILES.find(p => p.grid === 8 && p.bits === 3);
const { grid, fps } = profile;
const slots = grid * grid, frameMs = 1000 / fps;
const defaultSize = 128 * 1024 + 37; // deliberately partial final packet
const flushMs = 100, stallMs = 30000, limitMs = 45000;
const settings = [
  { name: "clean" },
  { name: "frame loss", frameLoss: .25 },
  { name: "random holes", tileLoss: .25 },
  { name: "fixed hole", mask: "square" },
  { name: "vertical glare", mask: "columns" },
  { name: "horizontal glare", mask: "rows" },
  { name: "slow acknowledgments", lagMs: 700 },
  { name: "combined", mask: "columns", frameLoss: .2, tileLoss: .08, ackLoss: .1, lagMs: 200 },
  // With no ACKs, an exact number of full frames can replay a packet in
  // the same masked column every time. A short stream fits inside 550 ms.
  { name: "aligned glare with delayed ACKs", bytes: 8*slots*PAYLOAD, mask: "columns", lagMs: 1000 },
  { name: "aligned glare without ACKs", bytes: 8*slots*PAYLOAD, mask: "columns", ackLoss: 1 },
  { name: "blocked control", frameLoss: 1 },
].map(s => ({ bytes: defaultSize, lagMs: 50, frameLoss: 0, tileLoss: 0, ackLoss: 0, ...s }));

function generator(seed) {
  let x = Math.imul(seed, 0x9e3779b1);
  return () => {
    x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
    return (x >>> 0) / 4294967296;
  };
}

// Sender moves the most recently transmitted packets to the end of flight
// in their emission order. Read that order back even when the final few
// packets wrap within one display update. Check that undoing the rotation
// preserves every transmitted word, including repeats.
function unshuffle(tx, words) {
  const pending = [...tx.flight.values()];
  const count = pending.length;
  const first = (count - slots % count) % count;
  const order = Array.from({length: slots}, (_, j) => pending[(first + j) % count].word);
  const offset = Math.floor((Math.imul(tx.frame, 0x9e3779b1) >>> 0) * slots / 4294967296);
  for (let i = 0; i < slots; i++) assert.equal(order[i], words[(i + offset) % slots]);
  return order;
}

function trial(setting, seed, shuffle, bytes) {
  const tx = new Sender(seed, bytes), rx = new Receiver();
  const random = generator(seed ^ 0x8ab326ef);
  const ackRandom = generator(seed ^ 0x31d24917);
  const x0 = Math.floor(random() * (grid - 3));
  const y0 = Math.floor(random() * (grid - 3));
  const stripe = seed % (grid - 1);
  const blocked = Array.from({length: slots}, (_, i) => {
    const x = i % grid, y = Math.floor(i / grid);
    switch (setting.mask) {
      case "square": return x >= x0 && x < x0+4 && y >= y0 && y < y0+4;
      case "columns": return x === stripe || x === stripe + 1;
      case "rows": return y === stripe || y === stripe + 1;
      default: return false;
    }
  });
  let ms = 0, lastProgress = 0, longestGapMs = 0, sent = 0, received = 0;
  let batch = new Set();
  const waiting = [];
  while (!rx.complete && ms - lastProgress < stallMs && ms < limitMs) {
    while (waiting.length && waiting[0].at <= ms) tx.acknowledge(waiting.shift().ids, ms);
    if (process.argv.includes("--fixed-rto")) tx.retryMs = 550;
    const frame = tx.words(profile, ms);
    assert(frame && frame.length === slots, "premature sender completion");
    const words = shuffle ? frame : unshuffle(tx, frame);
    sent += slots;
    const before = rx.unique;
    // The random stream consumes the same samples for each time and screen
    // position in both arms, regardless of ACKs and duplicate packets.
    const dropped = random() < setting.frameLoss;
    for (let i = 0; i < slots; i++) {
      const missing = random() < setting.tileLoss;
      if (dropped || blocked[i] || missing) continue;
      const p = decode({ word: words[i] }, seed);
      assert(p, "undamaged codeword rejected");
      rx.add(p);
      batch.add(p.id); // ACK duplicates too, in case the first ACK was lost
      received++;
    }
    ms += frameMs;
    if (ms % flushMs === 0) {
      if (ackRandom() >= setting.ackLoss && batch.size)
        waiting.push({ at: ms + setting.lagMs, ids: batch });
      batch = new Set();
    }
    if (rx.unique > before) lastProgress = ms;
    longestGapMs = Math.max(longestGapMs, ms - lastProgress);
  }
  if (rx.complete) assert.deepEqual(rx.bytes, bytes, "corrupt reassembly");
  return {
    ms, verified: rx.complete, stalled: longestGapMs >= stallMs,
    longestGapMs, sent, repeats: sent - tx.next, received, duplicates: received - rx.unique,
  };
}

const rounded = n => Math.round(n * 1000) / 1000;
function summarize(results, size) {
  const sum = key => results.reduce((n, row) => n + row[key], 0);
  const times = results.filter(r => r.verified).map(r => r.ms).sort((a,b) => a-b);
  const mid = Math.floor(times.length / 2);
  return {
    trials: results.length, verified: times.length,
    stallRate: rounded(sum("stalled") / results.length),
    medianMs: times.length ? (times[mid] + times[(times.length-1)-mid]) / 2 : null,
    maxGapMs: Math.max(...results.map(r => r.longestGapMs)),
    repeatFraction: rounded(sum("repeats") / sum("sent")),
    duplicateFraction: sum("received") ? rounded(sum("duplicates") / sum("received")) : null,
    goodputKiBs: rounded(size * times.length * 1000 / sum("ms") / 1024),
  };
}

const results = settings.map(setting => {
  const runs = [];
  for (let seed = 1; seed <= seedCount; seed++) {
    const rand = generator(seed ^ 0xfac1ab27);
    const bytes = Uint8Array.from({length: setting.bytes}, () => rand() * 256);
    const baseline = trial(setting, seed, false, bytes);
    const deployed = trial(setting, seed, true, bytes);
    if (!setting.mask && !setting.tileLoss) assert.deepEqual(baseline, deployed);
    if (setting.frameLoss === 1) assert(deployed.stalled && !deployed.verified);
    if (setting.name === "clean") assert(deployed.verified);
    if (setting.ackLoss === 1) assert(baseline.stalled && deployed.verified);
    runs.push({seed, baseline, deployed});
  }
  const baseline = summarize(runs.map(r => r.baseline), setting.bytes);
  const deployed = summarize(runs.map(r => r.deployed), setting.bytes);
  return {
    setting, baseline, deployed,
    gainPct: baseline.goodputKiBs ? rounded(100*(deployed.goodputKiBs/baseline.goodputKiBs-1)) : null,
    ...(process.argv.includes("--runs") ? {runs} : {}),
  };
});
console.log(JSON.stringify({
  experiment: "repair", fixedRto:process.argv.includes("--fixed-rto"), profile, payloadPerPacket: PAYLOAD, flushMs, stallMs, limitMs,
  method: "Paired packet masks and frame losses on a simulated clock. Baseline undoes only spatial rotation. Deployed uses the original Sender order. ACK losses affect the reply path only, and the receiver can finish without a final acknowledgment. Static masks erase 25% of the grid.",
  metrics: "Median covers byte-verified completions. Aggregate goodput includes failed time. Repeat fraction counts transmitted slots reusing an ID. Duplicate fraction covers received packets only. A stall means 30 seconds without new IDs.",
  results,
}, null, 2));
