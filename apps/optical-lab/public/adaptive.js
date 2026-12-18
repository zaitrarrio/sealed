import { PAYLOAD, PROFILES } from "./protocol.js";

const capacity = i => PROFILES[i].fps * PROFILES[i].grid ** 2;

// All rates are *new* packets per second. Mode changes reset the camera's
// cumulative counters. Trial frames still carry the file, including repairs.
export class Adaptive {
  constructor(ranked, eligibleIndices = []) {
    this.order = ranked.map(r => r.profile);
    if (!this.order.includes(0) && (!eligibleIndices.length || eligibleIndices.includes(0))) this.order.push(0);
    this.reference = new Map(ranked.map(r => [r.profile, (r.score || 0) / PAYLOAD]));
    // Keep failed initial probes eligible for a later change of lighting or pose.
    this.eligible = [...new Set(eligibleIndices)].sort((a,b) => capacity(a) - capacity(b));
    this.current = this.order[0];
    this.trial = null;
    this.delay = 6;
    this.reset();
  }

  reset() {
    this.previous = { ms: 0, unique: 0 };
    this.bad = this.stable = this.sum = 0;
  }

  change(next) {
    this.current = next;
    this.reset();
    return true;
  }

  observe(stat) {
    const dt = stat.ms - this.previous.ms;
    if (dt < 450) return false;
    const speed = (stat.unique - this.previous.unique) * 1000 / dt;
    if (dt < 900 && (!(this.falling || this.trial) || speed > capacity(this.current) * 0.02)) return false;
    const noPackets = speed === 0 && stat.locked > (this.previous.locked || 0);
    this.previous = stat;

    if (this.trial) {
      const probe = this.trial;
      probe.rate += speed;
      // Stop quickly after a large loss. Otherwise compare two windows to the
      // preceding steady mean, so a single jittery reading cannot force a win.
      if (++probe.count === 1 && speed >= 0.8 * probe.baseline) return false;
      this.trial = null;
      const average = probe.rate / probe.count;
      if (speed < 0.8 * probe.baseline || average < probe.baseline * 1.1) {
        this.delay = Math.min(probe.from === this.order[0] ? 24 : 6, Math.ceil(this.delay * 1.5));
        return this.change(probe.from);
      }
      this.delay = 6;
      this.order = [this.current, ...this.order.filter(i => i !== this.current)];
      this.reference.set(this.current, average);
      this.reset();
      this.previous = stat;
      return false;
    }

    const p = this.current;
    const reference = this.reference.get(p) || 0;
    const poor = speed < (reference ? reference * 0.5 : capacity(p) * 0.12);
    if (poor && (!speed || p !== this.order.at(-1))) {
      this.stable = this.sum = 0;
      const fallback = this.order.slice(this.order.indexOf(p) + 1).find(i => capacity(i) <= capacity(p));
      // One locked second without packets or two weak seconds starts fallback.
      // Once in free fall, step through near-zero modes every half-second.
      if (++this.bad >= (this.falling || noPackets ? 1 : 2) && fallback != null) {
        this.falling = speed < capacity(p) * 0.03;
        this.delay = 4;
        return this.change(fallback);
      }
      return false;
    }

    this.falling = false;
    this.bad = 0;
    this.sum += speed;
    if (++this.stable < this.delay) return false;
    // Retest the known winner directly instead of spending several seconds
    // at every intermediate density. At the top, challenge one faster mode.
    const next = p === this.order[0]
      ? this.eligible.find(i => capacity(i) > capacity(p))
      : this.order[0];
    if (next == null) return false;
    this.trial = { from:p, baseline:this.sum / this.stable, rate:0, count:0 };
    return this.change(next);
  }
}
