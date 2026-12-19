import { Framing, SEARCH_MS } from "./framing.js";
import { Sweep } from "./control.js";
import { Adaptive } from "./adaptive.js";
import { PROFILES } from "./protocol.js";

// No sweep. Measure actual decoded frames during the last second of aiming.
// Restrict upgrades to binary patterns with at least 1.5 projected pixels
// per module. Initial payloads have a more conservative two-pixel budget.
export function chooseBinary(side, span, cameraFps) {
  const available = new Sweep(side).eligible.filter(i =>
    PROFILES[i].bits === 1 && (i === 0 || span*0.84 >= 1.5*32*PROFILES[i].grid));
  const order = available.filter(i => {
    const {grid,fps} = PROFILES[i];
    if (i === 0) return true;
    if (grid > 8 || span*0.84 < 2*32*grid) return false;
    if (fps === 30) return cameraFps >= 24;
    if (grid === 8) return cameraFps >= 16;
    if (grid === 6) return cameraFps >= 12;
    return fps <= 12;
  }).sort((a,b) => PROFILES[b].grid - PROFILES[a].grid || PROFILES[b].fps - PROFILES[a].fps);
  const adaptive = new Adaptive(order.map(profile => ({profile,score:0})), available);
  adaptive.delay = 2;
  return adaptive;
}

export class FastStart {
  gate = new Framing();
  searches = [{}];
  samples = [{ms:0, seen:0}];
  constructor(side) { this.side = side; }
  observe(s) {
    const ready = this.gate.observe(s);
    this.samples.push({ms:s.ms,seen:s.seen});
    while (this.samples.length > 2 && this.samples[1].ms <= s.ms - 1000) this.samples.shift();
    const first = this.samples[0];
    const cameraFps = Math.round(10000*(s.seen-first.seen)/Math.max(1,s.ms-first.ms))/10;
    const {ms,seen,locked,unique,dropped,span,rings} = s;
    const {firstLockMs,firstPacketMs} = this.gate;
    this.searches[0] = {ms,seen,locked,unique,dropped,span,rings,firstLockMs,firstPacketMs,cameraFps,ready};
    if (!ready) return s.ms >= SEARCH_MS ? "timeout" : "wait";
    this.adaptive = chooseBinary(this.side,span,cameraFps);
    return "send";
  }
}
