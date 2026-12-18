import { project } from "./geometry.js";

// The relay accepts only this small allowlist. No device ID, labels,
// full track settings, geometry, preview frames or permissions are sent.
const keys = ["zoom","focusMode","focusDistance","exposureMode","exposureCompensation","exposureTime"];
const modes = ["none","manual","single-shot","continuous"];
const range = r => Number.isFinite(r?.min) && Number.isFinite(r?.max) && r.max > r.min;
const bound = (v,lo,hi) => Math.max(lo,Math.min(hi,v));
function rounded(value, r) {
  const step = r.step > 0 ? r.step : 0;
  const n = step ? r.min + Math.round((value-r.min)/step)*step : value;
  return Number(bound(n,r.min,r.max).toPrecision(9));
}
function read(track, name) {
  try { return track[name]?.() || {}; } catch { return {}; }
}
export function captureOptions(height, allowZoom) {
  return { audio:false, video:{
    facingMode:{ideal:"environment"},width:{ideal:Math.round(height*16/9)},height:{ideal:height},
    frameRate:{ideal:60}, ...(allowZoom ? {zoom:true} : {}),
  }};
}

export function snapshot(track) {
  const caps = read(track,"getCapabilities");
  const actual = read(track,"getSettings");
  const out = {type:"optics",available:0};
  keys.forEach((key,i) => {
    const x = actual[key], r = caps[key], mode = key.endsWith("Mode");
    if (track.applyConstraints && (mode ? Array.isArray(r) && r.some(m=>modes.includes(m) && m !== "none") : range(r)))
      out.available |= 1 << i;
    if (mode ? modes.includes(x) : (Number.isFinite(x) && Math.abs(x)<=1e12 && (key==="exposureCompensation" || x>=0)))
      out[key] = x;
  });
  return out;
}

// Fraction of the image needed if zooming about the optical center.
// Account for off-center, rolled and tilted targets, including the far corner.
export function footprint(H,w,h) {
  let radius = 0;
  for (const [u,v] of [[0,0],[1,0],[1,1],[0,1]]) {
    const [x,y] = project(H,u,v);
    radius = Math.max(radius,Math.abs(2*x/w-1),Math.abs(2*y/h-1));
  }
  return radius;
}

export class AutoCamera {
  constructor(track, notify, now=()=>performance.now(), settle=()=>new Promise(r=>setTimeout(r,180))) {
    this.track = track;
    this.notify = notify;
    this.now = now;
    this.settle = settle;
    this.caps = read(track,"getCapabilities");
    this.actual = snapshot(track);
    this.originalZoom = this.actual.zoom;
    this.constraints = {};
    this.disabled = new Set();
    this.zoomSteps = this.misses = this.changes = 0;
    this.cooldown = 0;
    this.frames = [];
  }
  report() {
    if (this.stopped) return;
    this.actual = snapshot(this.track);
    this.notify(this.actual);
  }
  stop() { this.stopped = true; }

  async change(key, value) {
    if (this.busy || this.stopped || this.disabled.has(key) || !this.track.applyConstraints) return false;
    this.busy = true;
    this.frames = [];
    try {
      const next = {...this.constraints,[key]:value};
      await this.track.applyConstraints({advanced:[next]});
      await this.settle();
      if (this.stopped) return false;
      this.report();
      const x = this.actual[key];
      const tolerance = Math.max(0.0001, (this.caps[key]?.step || 0)*0.51);
      if (x === value || (typeof value === "number" && Number.isFinite(x) && Math.abs(x-value) < tolerance)) {
        this.constraints = next;
        return true;
      }
      // A browser can resolve an advanced constraint without applying it.
      this.disabled.add(key);
      return false;
    } catch {
      this.disabled.add(key);
      this.report();
      return false;
    } finally {
      this.busy = false;
      this.cooldown = this.now()+450;
    }
  }
  async start() {
    for (const key of ["focusMode","exposureMode"]) {
      const list = this.caps[key];
      if (!Array.isArray(list)) continue;
      const mode = ["continuous","single-shot"].find(m=>list.includes(m));
      if (mode && this.actual[key]!==mode) await this.change(key,mode);
    }
    this.report();
  }

  async observe({H, width, height, levels, packets, epoch}, phase, slots) {
    if (this.stopped || this.busy || !this.actual.available || this.now() < this.cooldown) return;
    if (epoch !== this.epoch) {
      this.epoch = epoch;
      this.frames = [];
      this.misses = 0;
    }
    const a = this.actual, z = this.caps.zoom;
    if (!H) {
      this.frames = [];
      // A zoom change that crops the target must be reversible without lock.
      if (++this.misses >= 10) {
        if (this.zoomSteps && a.zoom>this.originalZoom) {
          this.zoomSteps = 3;
          return this.change("zoom",this.originalZoom);
        }
        if (this.evTrial) return this.undoExposure();
      }
      return;
    }
    this.misses = 0;
    const fill = footprint(H,width,height);
    const yieldRate = packets.length/Math.max(1,slots);
    this.frames.push({fill,yieldRate,levels});
    if (this.frames.length > 12) this.frames.shift();

    // Move in small steps while aiming. Freeze magnification during file
    // delivery to avoid repeated focus changes and lost packets.
    if (phase !== "data" && this.frames.length >= 6 && range(z) && a.zoom>0 &&
        this.zoomSteps<3 && !this.disabled.has("zoom") && !this.evTrial) {
      const fills = this.frames.slice(-6).map(f=>f.fill);
      const max = Math.max(...fills);
      if (max - Math.min(...fills) < 0.04 && (max < 0.68 || max > 0.94)) {
        const zoom = rounded(Math.min(this.originalZoom*1.8,a.zoom*bound(0.82/max,0.8,1.2)),z);
        // Do not round a wide step into a crop.
        if (zoom !== a.zoom && (zoom < a.zoom || max*zoom/a.zoom < 0.9)) {
          this.zoomSteps++;
          return this.change("zoom",zoom);
        }
      }
    }
    if (phase === "align" || this.frames.length < 12) return;
    const score = this.frames.reduce((n,f)=>n+f.yieldRate,0)/this.frames.length;
    if (this.evTrial) {
      if (epoch !== this.evTrial.epoch || score < this.evTrial.score + 0.04) return this.undoExposure();
      this.evTrial = null;
      return;
    }
    // Compare known black and white ring samples. White alone is expected
    // on a binary screen. Do not chase normal data pattern changes.
    if (score >= 0.55 || this.changes >= 2) return;
    const samples = this.frames.map(f=>f.levels).filter(Boolean);
    if (samples.length < 10) return;
    const dark = samples.reduce((n,v)=>n+v.black,0)/samples.length;
    const bright = samples.reduce((n,v)=>n+v.white,0)/samples.length;
    const ev = this.caps.exposureCompensation;
    if (range(ev) && Number.isFinite(a.exposureCompensation) &&
        ["continuous","single-shot"].includes(a.exposureMode) && !this.disabled.has("exposureCompensation")) {
      const dir = dark>65 && bright>235 ? -1 : bright<125 ? 1 : 0;
      const next = rounded(a.exposureCompensation+dir*Math.max(ev.step||0,1/3),ev);
      if (dir && Math.abs(next-a.exposureCompensation)<=1 && next!==a.exposureCompensation) {
        this.changes++;
        if (await this.change("exposureCompensation",next))
          this.evTrial = {initial:a.exposureCompensation,score,epoch};
        return;
      }
    }
    // When continuous autofocus is available it stays in charge. On
    // one-shot-only cameras request a fresh focus after persistent misses.
    if (score < 0.15 && this.caps.focusMode?.includes("single-shot") &&
        !this.caps.focusMode.includes("continuous") && !this.disabled.has("focusMode")) {
      this.changes++;
      return this.change("focusMode","single-shot");
    }
  }
  undoExposure() {
    const value = this.evTrial.initial;
    this.evTrial = null;
    return this.change("exposureCompensation",value);
  }
}
