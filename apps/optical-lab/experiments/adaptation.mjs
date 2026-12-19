// Run: node experiments/adaptation.mjs
// Exercise the actual mode controller with deterministic synthetic counters.
// This isolates policy decisions. It does not simulate the codec, file tail,
// outstanding ACKs or verifier. The packet counts are not camera goodput.
import assert from "node:assert/strict";
import { Sweep, Adapt } from "../public/control.js";
import { Adaptive } from "../public/adaptive.js";
import { PROFILES, PAYLOAD } from "../public/protocol.js";

// Snapshot from bench.mjs --node --frames=5 --height=720 --display=960 --json,
// tracking enabled, Node 24.24.0. Accepted tiles across FIVE synthetic frames,
// in PROFILES order. Holding these constant keeps policy comparisons repeatable.
const accepted = {
  front: [20, 80, 180, 180, 180, 320, 320, 500, 720, 1280, 1661, 0],
  tilt:  [20, 80, 180, 180, 180, 320, 320, 500, 679,    4,    0, 0],
  glare: [ 6, 55, 130, 140, 140, 262, 265, 410, 603,  857,  584, 0],
  "4:2:0": [20, 80, 180, 180, 180, 320, 320, 499, 1, 0, 0, 0],
};
const tickMs = 250, changeMs = 50, side = 960, repeats = 100;
const measured = accepted.front.map((_, i) => i);
const rates = {};
for (const [scene, counts] of Object.entries(accepted)) {
  assert.equal(counts.length, measured.length);
  rates[scene] = counts.map((n, i) => n * PROFILES[i].fps / 5);
}
const viable = new Sweep(side, measured).queue;
const best = scene => viable.reduce((i, j) => rates[scene][i] >= rates[scene][j] ? i : j);
const ticks = seconds => 1000 * seconds / tickMs;
const seconds = t => t * tickMs / 1000;
const start = ticks(12), length = ticks(60);

function run(seed, initial, drop, durationTicks) {
  const end = start + durationTicks;
  function rand() {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  }
  // Common random numbers: every policy sees the same 3% lost windows
  // and the same 75-100% availability on each of the remaining ticks.
  function jitter() { return rand() < 0.03 ? 0 : 0.75 + rand() * 0.25; }
  const noise = Array.from({length}, jitter);
  const scene = t => t < start ? initial : t < end ? drop : "front";
  const sample = (key, profile, availability, switching) =>
    Math.floor(rates[key][profile] * (tickMs - (switching ? changeMs : 0)) / 1000 * availability);
  const fresh = () => ({ms:0, seen:0, locked:0, valid:0, unique:0, washed:0, decodeUs:0, dropped:0});
  function update(stat, key, profile, availability, switching) {
    const n = sample(key, profile, availability, switching);
    const seen = Math.ceil(PROFILES[profile].fps * tickMs / 1000);
    return { ...stat, ms: stat.ms + tickMs, seen: stat.seen + seen,
      locked: stat.locked + (availability ? seen : 0),
      valid: stat.valid + n, unique: stat.unique + n };
  }

  const sweep = new Sweep(side, measured);
  let probeMs = 0;
  while (sweep.queue.length) {
    const p = sweep.queue.shift();
    let stat = fresh();
    while (stat.ms < 1600) stat = update(stat, initial, p, jitter(), !stat.ms);
    sweep.report(p, stat);
    probeMs += stat.ms;
  }
  const ranked = sweep.ranked();
  assert.ok(ranked.length, "calibration found no usable mode");
  const winner = ranked[0].profile;
  // Oracle can choose any display-eligible profile on every tick, instantly.
  const ideal = noise.map((q, t) => sample(scene(t), best(scene(t)), q, false));
  const sum = (xs, from = 0, to = length) => xs.slice(from, to).reduce((a, b) => a + b, 0);
  const sustained = (xs, from, to) => {
    // First time at which TWO successive seconds each deliver >=80% of
    // available packets. Null if it never happens during this phase.
    const n = ticks(1);
    const meets = i => {
      const possible = sum(ideal, i, i+n);
      return possible > 0 && sum(xs, i, i+n) >= 0.8 * possible;
    };
    for (let t = from; t <= to-2*n; t++) if (meets(t) && meets(t+n)) return seconds(t-from);
    return null;
  };
  function measure(control) {
    const switches = [];
    let stat = fresh(), gap = 0, longest = 0;
    const packets = noise.map((q, t) => {
      const p = control?.current ?? winner;
      const old = stat.unique;
      stat = update(stat, scene(t), p, q, t > 0 && !stat.ms);
      const n = stat.unique - old;
      gap = n ? 0 : gap + 1;
      longest = Math.max(longest, gap);
      if (control?.observe(stat)) {
        switches.push([seconds(t+1), control.current]);
        stat = fresh();
      }
      return n;
    });
    const fraction = (a, b) => 100 * sum(packets, a, b) / sum(ideal, a, b);
    return { packets: sum(packets), pctIdeal: fraction(0, length),
      duringPctIdeal: fraction(start, end), afterPctIdeal: fraction(end, length),
      maxStallS: seconds(longest), dropResponseS: sustained(packets, start, end),
      recoveryS: sustained(packets, end, length), switches: switches.length,
      changes: switches };
  }
  return { winner, probeMs, idealPackets: sum(ideal), fixed: measure(null), legacy: measure(new Adapt(ranked)), auto: measure(new Adaptive(ranked, viable)) };
}

function compare(initial, drop) {
  const runs = Array.from({length:repeats}, (_, i) => run(0x5ea1ed + i, initial, drop, ticks(12) + (i * 13 + 24) % 49));
  const quantile = (xs, p) => {
    const sorted = xs.filter(x => x != null).sort((a, b) => a - b);
    return sorted.length ? +sorted[Math.ceil(sorted.length * p) - 1].toFixed(2) : null;
  };
  const summarize = key => {
    const values = name => runs.map(r => r[key][name]);
    const metrics = ["packets", "pctIdeal", "duringPctIdeal", "afterPctIdeal",
      "maxStallS", "dropResponseS", "recoveryS", "switches"];
    return {
      median: Object.fromEntries(metrics.map(m => [m, quantile(values(m), 0.5)])),
      p95MaxStallS: quantile(values("maxStallS"), 0.95),
      dropMisses: values("dropResponseS").filter(n => n === null).length,
      recoveryMisses: values("recoveryS").filter(n => n === null).length,
    };
  };
  return {
    phases: [initial, drop, "front"], oracleIndices: [initial, drop, "front"].map(best),
    medianProbeMs: quantile(runs.map(r => r.probeMs), 0.5),
    medianIdealPackets: quantile(runs.map(r => r.idealPackets), 0.5),
    fixed: summarize("fixed"), legacy: summarize("legacy"), auto: summarize("auto"),
    firstRun: { winner: runs[0].winner, changesTimeAndProfile: runs[0].auto.changes },
  };
}
console.log(JSON.stringify({
  model: "Synthetic controller replay. No hardware, no file I/O. Fixed holds the sweep winner. Legacy uses Adapt. Auto uses Adaptive. All exclude setup. Oracle switches instantly.",
  timing: "60 s per run with 12 s initial, a 12–24 s drop varied in 250 ms increments and then clear. Response and recovery measure delay to the first two consecutive seconds each >=80% of ideal. Null times excluded from medians. Misses count runs without such a window.",
  repeats, tickMs, changeMs, side, payloadBytes: PAYLOAD, profiles: measured.map(i => PROFILES[i].name),
  scenarios: [compare("front", "4:2:0"), compare("front", "tilt"),
    compare("front", "glare"), compare("4:2:0", "glare")],
}, null, 2));
