import { PAYLOAD, PROFILES } from "./protocol.js";

export const rate = stat => stat.ms ? stat.unique * PAYLOAD * 1000 / stat.ms : 0;
export function result(profile, stat) {
  const { ms, seen, locked, valid, unique, washed, decodeUs, dropped } = stat;
  return {
    profile, ms, seen, locked, valid, unique, washed, decodeUs, dropped,
    bytesPerSecond: rate(stat),
    lock: locked / Math.max(seen, 1),
    validFraction: valid / Math.max(1, seen * PROFILES[profile].grid ** 2),
  };
}

// Probe all viable settings, then repeat the top two in reverse order.
// Use the poorer repeat to avoid promoting a transient peak.
export class Sweep {
  constructor(side, allowed = PROFILES.map((_,i) => i)) {
    this.queue = PROFILES.flatMap(({ bits, grid }, i) =>
      allowed.includes(i) && side * 0.84 >= [0, 32, 24, 20][bits] * grid * 1.75 ? [i] : []);
    if (!this.queue.length) this.queue.push(0);
    this.queue.sort((a,b) => PROFILES[a].grid - PROFILES[b].grid || PROFILES[a].fps - PROFILES[b].fps);
    this.eligible = [...this.queue];
    this.history = [];
    this.recheck = false;
  }
  report(profile, stat) {
    this.history.push(result(profile, stat));
    if (!this.queue.length && !this.recheck) {
      this.finalists = this.ranked().slice(0, 2).map(r => r.profile);
      this.queue = [...this.finalists].reverse();
      this.recheck = true;
    }
  }
  ranked() {
    const scores = new Map();
    for (const row of this.history) {
      const reliable = row.seen >= 3 && row.lock >= 0.4 && row.unique >= 3;
      const score = reliable ? row.bytesPerSecond : 0;
      scores.set(row.profile, Math.min(scores.get(row.profile) ?? Infinity, score));
    }
    return [...scores].filter(([, score]) => score > 0)
      .map(([profile, score]) => ({ profile, score }))
      .sort((a, b) => {
        const confirmed = r => this.finalists?.includes(r.profile) ? 1 : 0;
        return confirmed(b) - confirmed(a) || b.score - a.score;
      }).filter((_, i, rows) => !this.finalists || this.queue.length ||
        rows.some(r => this.finalists.includes(r.profile)));
  }
}

// React to actual new packets, not to duplicate decodes or nominal capacity.
// A probe of a faster setting is reversed if two windows do not sustain a gain.
export class Adapt {
  constructor(ranked) {
    this.ladder = ranked.map(r => r.profile);
    if (!this.ladder.includes(0)) this.ladder.push(0);
    this.pos = this.bad = this.steady = this.baseline = this.trial = 0;
    this.previous = {ms:0, unique:0};
  }
  get current() { return this.ladder[this.pos]; }
  observe(stat) {
    const dt = stat.ms - this.previous.ms;
    if (dt < 900) return false;
    const speed = (stat.unique - this.previous.unique) * 1000 / dt;
    this.previous = stat;
    const origin = this.pos;
    if (this.trial) {
      if (speed < this.baseline * 1.1) {
        this.pos++;
        this.trial = 0;
      } else this.trial--;
    } else {
      const p = PROFILES[this.current];
      const poor = speed < p.grid ** 2 * p.fps * 0.14;
      this.bad = poor ? this.bad + 1 : 0;
      this.steady = poor ? 0 : this.steady + 1;
      if (this.bad >= 2 && this.pos < this.ladder.length - 1) {
        this.pos++;
      } else if (this.steady >= 6 && this.pos > 0) {
        this.baseline = speed;
        this.pos--;
        this.trial = 2;
      }
    }
    if (this.pos === origin) return false;
    this.bad = this.steady = 0;
    this.previous = {ms:0, unique:0};
    return true;
  }
}
