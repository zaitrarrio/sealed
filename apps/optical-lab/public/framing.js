import { Sweep } from "./control.js";
import { PROFILES } from "./protocol.js";

export const SEARCH_MS = 30000;
export const framingHint = "Move back until the whole white square and all eight circles fit inside the camera view.";

// Use the shortest projected edge, not the size of the video or sender canvas.
// The display feasibility check is still applied independently by Sweep.
export function projectedSide(H) {
  if (!H) return 0;
  const points = [[0,0],[1,0],[1,1],[0,1]].map(([x,y]) => {
    const z = H[6]*x + H[7]*y + 1;
    return [(H[0]*x + H[1]*y + H[2])/z, (H[3]*x + H[4]*y + H[5])/z];
  });
  const side = Math.min(...points.map(([x,y],i) => {
    const [u,v] = points[(i+1)%4];
    return Math.hypot(x-u,y-v);
  }));
  return Number.isFinite(side) ? Math.min(65535, Math.round(side)) : 0;
}

// Camera counters are cumulative within a mode. Test *recent* differences
// so 15 seconds spent aiming cannot dilute a subsequent good second.
export class Framing {
  previous = {ms:0, seen:0, locked:0, unique:0};
  consecutive = 0;
  firstLockMs = null;
  firstPacketMs = null;
  observe(s) {
    const prev = this.previous;
    if (s.ms <= prev.ms) return false;
    if (s.locked && this.firstLockMs == null) this.firstLockMs = s.ms;
    if (s.unique && this.firstPacketMs == null) this.firstPacketMs = s.ms;
    const locked = s.locked-prev.locked;
    const good = s.span !== 0 && locked >= 1 && locked >= (s.seen-prev.seen)*0.4 && s.unique > prev.unique;
    this.consecutive = good ? this.consecutive+1 : 0;
    this.previous = {...s};
    return this.consecutive >= 2 && s.locked >= 3 && s.unique >= 3;
  }
}

export class GuidedSweep extends Sweep {
  constructor(side, allowed, auto) {
    super(side, allowed);
    this.auto = auto;
    this.initial = [...this.eligible];
    this.searches = [];
    this.discarded = [];
    this.search();
  }

  search() {
    this.gate = new Framing();
    this.searches.push({});
    this.current = 0;
    return "probe";
  }

  // Start the measured probe in a fresh epoch. Never count the framing
  // packets or waiting time as evidence for or against a particular density.
  observe(s, displayed) {
    if (this.gate) {
      const ready = this.gate.observe(s);
      const {firstLockMs,firstPacketMs} = this.gate;
      Object.assign(this.searches.at(-1), {
        ms:s.ms, seen:s.seen, locked:s.locked, unique:s.unique, dropped:s.dropped,
        span:s.span, rings:s.rings, firstLockMs, firstPacketMs, ready,
      });
      if (!ready) return s.ms >= SEARCH_MS ? "timeout" : "wait";
      this.gate = null;
      this.eligible = this.initial.filter(i => {
        const p = PROFILES[i];
        // Keep the baseline even at long range. Explicit comparisons and
        // fixed settings may still test beyond Auto's sampling budget.
        return !this.auto || i === 0 || !s.span || s.span*0.84 >= 1.5*32*p.grid;
      });
      this.queue = this.eligible.filter(i => !this.auto || !this.eligible.some(j =>
        PROFILES[i].grid === PROFILES[j].grid && PROFILES[j].fps < PROFILES[i].fps));
      // If the link keeps moving, verify the robust profile again and
      // start file delivery there. The live controller can still step up.
      if (this.searches.length >= 3) this.queue = [0];
      this.current = this.queue.shift();
      return "probe";
    }

    const enough = s.seen >= 3 && s.locked >= s.seen*0.4 && s.unique >= 3;
    const duration = this.auto ? (this.recheck ? 950 : 700) : 1600;
    if (s.ms < duration || (!enough && s.ms < 1600)) return "wait";

    // A missed lock invalidates this comparison. Return to wide tiles
    // rather than walking through increasingly dense unreadable targets.
    const lost = s.seen < 3 || s.locked < s.seen*0.4;
    if (!this.recheck && this.auto && !enough && this.current !== 0) this.queue = [];
    this.report(this.current, s);
    Object.assign(this.history.at(-1), {displayUpdates:displayed, span:s.span, rings:s.rings});
    if (lost || (this.current === 0 && !enough) || (!this.queue.length && !this.ranked().length)) {
      if (this.searches.length >= 3) return "unstable";
      this.discarded.push(this.history);
      this.history = [];
      this.finalists = undefined;
      this.recheck = false;
      return this.search();
    }
    if (!this.queue.length) return "send";
    this.current = this.queue.shift();
    return "probe";
  }
}
