// node build.mjs && node experiments/stripes.mjs [--frames=8] [--seed=20261217]
// Monochrome, equal area and payload. Isolate packet shape by keeping the
// pilots, modulation, decoder and packet protection identical for all arms.
// Camera pose is supplied to every decoder. No registration or link timing
// is tested here. The control is a matched square, not production tiles.js.
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { encode, decode, PAYLOAD, probeBytes } from "../public/protocol.js";

const side = 128, packets = 16;
const layouts = [32, 64, 128, 16, 8].map(w => {
  const h = 1024 / w;
  const mapping = [];
  for (let y = 0; y < side; y += h) for (let x = 0; x < side; x += w) {
    const blocks = [];
    for (let j = 0; j < h; j += 8) for (let i = 0; i < w; i += 8) {
      blocks.push((y+j)*side+x+i);
    }
    mapping.push(blocks);
  }
  return { shape: w+"x"+h, mapping };
});

// Every 8×8 block has four black and four white references plus seven
// contiguous bytes. A packet uses exactly 16 such blocks in all layouts.
const black = [0, 6, 56, 62], white = [1, 7, 57, 63];
const data = Array.from({ length: 64 }, (_, i) => i)
  .filter(i => !black.includes(i) && !white.includes(i));
function offset(i) { return (i >> 3)*side+(i & 7); }
const ink = black.map(offset), paper = white.map(offset), bits = data.map(offset);

export function renderMono(words, shape) {
  const { mapping } = layouts.find(l => l.shape === shape);
  const display = new Uint8Array(side*side).fill(8);
  for (let i = 0; i < packets; i++) {
    let bit = 0;
    for (const base of mapping[i]) {
      for (const p of paper) display[base+p] = 247;
      for (const p of bits) {
        if (words[i][bit >> 3] & (128 >> (bit & 7))) display[base+p] = 247;
        bit++;
      }
    }
  }
  return display;
}

// Input is a rectified 128×128 single-channel image. No reference to the
// scene, exposure boundary or original bytes is available at decode time.
export function decodeMono(image, shape, run) {
  const { mapping } = layouts.find(l => l.shape === shape);
  return mapping.map(blocks => {
    const word = new Uint8Array(112), erasures = [];
    let bit = 0;
    for (const base of blocks) {
      let lo = 0, hi = 0;
      for (const p of ink) lo += image[base+p];
      for (const p of paper) hi += image[base+p];
      if ((hi-lo)/4 < 32) {
        for (let i = 0; i < 7; i++) erasures.push((bit >> 3)+i);
      }
      const threshold = (hi+lo)/8;
      for (const p of bits) {
        if (image[base+p] > threshold) word[bit >> 3] |= 128 >> (bit & 7);
        bit++;
      }
    }
    return erasures.length > 16 ? null : decode({ word, erasures }, run);
  });
}

const width = 1280, height = 720, extent = 416, yaw = 22;
const rolls = [0, 5, 15, 30, 45, 60, 75, 85, 90, 135, 180];
const scenes = {
  clean: {},
  cut: { moving: true },
  scan: { moving: true, scan: 0.45 },
  glare: { spot: true },
  cover: { cover: true },
  combined: { moving: true, scan: 0.45, spot: true },
};

// Project a tilted display into a 720p sensor. Cache the map for each roll.
// At every active pixel store screen address, sensor readout phase, static
// glare, and the projected Y coordinate of the display scan.
function camera(degrees) {
  const a = degrees*Math.PI/180, t = yaw*Math.PI/180;
  const c = Math.cos(a), s = Math.sin(a), k = Math.sin(t)*extent/(0.78*width), ca = Math.cos(t);
  const n = width*height;
  const index = new Uint32Array(n), address = new Uint16Array(n);
  const gain = new Float32Array(n), glow = new Float32Array(n);
  const sensorY = new Float32Array(n), screenY = new Float32Array(n), cover = new Uint8Array(n);
  const sensor = new Uint8ClampedArray(n).fill(68);
  let end = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const dx = (x+0.5-width/2)/extent, dy = (y+0.5-height/2)/extent;
    const px = c*dx+s*dy, py = c*dy-s*dx;
    const u = px/(ca-k*px), v = py*(1+k*u);
    if (Math.abs(u) >= 0.5 || Math.abs(v) >= 0.5) continue;
    address[end] = Math.floor((v+0.5)*side)*side + Math.floor((u+0.5)*side);
    index[end] = y*width+x;
    gain[end] = 0.78-0.15*dx;
    glow[end] = 470*Math.max(0, 1-((dx-0.11)/0.23)**2-((dy+0.07)/0.185)**2);
    cover[end] = dx < -0.19 && dy > 0.18 ? 1 : 0;
    sensorY[end] = dy;
    screenY[end] = v;
    end++;
  }
  // Known pose. Project cell centers into the sensor, using the same
  // nearest-pixel plus 4-neighbor low-pass sampler in each arm.
  const centers = Uint32Array.from({ length: side**2 }, (_, i) => {
    const u = ((i % side)+0.5)/side-0.5, v = ((i >> 7)+0.5)/side-0.5;
    const scale = extent/(1+k*u);
    const x = Math.floor(width/2+scale*(ca*u*c-v*s));
    const y = Math.floor(height/2+scale*(ca*u*s+v*c));
    assert(x >= 1 && x < width-1 && y >= 1 && y < height-1);
    return y*width+x;
  });
  return (first, second, scene, phase, seed) => {
    for (let i = 0; i < end; i++) {
      // Time in units of one active-height sensor readout. The 6% ramp
      // models integration across an update, not a binary ideal seam.
      const relative = sensorY[i]-(scene.scan || 0)*screenY[i]-phase;
      const mix = scene.moving ? Math.min(1, Math.max(0, relative/0.06 + 0.5)) : 0;
      const p = address[i];
      const signal = first[p]+mix*(second[p]-first[p]);
      seed = (Math.imul(seed, 1664525)+1013904223) >>> 0;
      const noise = (seed / 2**32 - 0.5)*16;
      sensor[index[i]] = scene.cover && cover[i] ? 80+noise :
        14 + noise + gain[i]*signal + (scene.spot ? glow[i] : 0);
    }
    const image = new Uint8Array(centers.length);
    for (let i = 0; i < image.length; i++) {
      const p = centers[i];
      image[i] = (4*sensor[p]+sensor[p-1]+sensor[p+1]+sensor[p-width]+sensor[p+width])/8;
    }
    return image;
  };
}

function option(key, fallback, max) {
  const item = process.argv.find(a => a.startsWith("--"+key+"="));
  const n = item ? Number(item.split("=")[1]) : fallback;
  assert(Number.isInteger(n) && n > 0 && n <= max, "Invalid --"+key);
  return n;
}
function main() {
  const frames = option("frames", 8, 256), run = option("seed", 20261217, 0xffffffff);
  const total = frames*2*packets*PAYLOAD;
  const trials = Array.from({ length: frames }, (_, frame) => {
    const start = frame*2*packets;
    const known = Array.from({ length: 2*packets }, (_, i) =>
      encode(run, start+i, total, probeBytes(run, start+i)));
    const targets = layouts.map(({ shape }) => [
      renderMono(known.slice(0, packets), shape), renderMono(known.slice(packets), shape),
    ]);
    return { targets, known, start };
  });
  const summary = {}, byRoll = {};
  let falseAccepts = 0;
  for (const name of Object.keys(scenes)) {
    summary[name] = {};
    byRoll[name] = {};
    for (const { shape } of layouts) summary[name][shape] = 0;
  }
  for (const degrees of rolls) {
    const capture = camera(degrees);
    for (const [name, scene] of Object.entries(scenes)) {
      const counts = {};
      for (const [arm, { shape }] of layouts.entries()) {
        let recovered = 0;
        for (const [frame, { targets, known, start }] of trials.entries()) {
          const phase = ((frame+0.5)/frames - 0.5)*1.02;
          const image = capture(...targets[arm], scene, phase, run+frame);
          const decoded = decodeMono(image, shape, run);
          for (let i = 0; i < packets; i++) {
            const packet = decoded[i];
            if (!packet) continue;
            const id = packet.id-start;
            const reference = known[id];
            if (reference && (id === i || (scene.moving && id === i+packets)) &&
                packet.totalLength === total && packet.payload.every((b, j) => reference[12+j] === b)) {
              recovered++;
            } else falseAccepts++;
          }
        }
        counts[shape] = recovered;
        summary[name][shape] += recovered;
      }
      byRoll[name][degrees] = counts;
    }
  }
  // Angle-only rule selected after the 8-phase pilot. Use
  // --frames=17 --seed=292130 for a separate phase/noise check.
  const orientationOnly = {};
  for (const [name, counts] of Object.entries(byRoll)) {
    orientationOnly[name] = 0;
    for (const roll of rolls) {
      const h = Math.min(roll, 180-roll), v = Math.abs(roll-90);
      const shape = h <= 5 ? "128x8" : h <= 20 ? "64x16" :
        v <= 5 ? "8x128" : v <= 20 ? "16x64" : "32x32";
      orientationOnly[name] += counts[roll][shape];
    }
  }
  console.log(JSON.stringify({
    description: "Exact monochrome packet accepts. One of two refreshes may decode per slot. No camera or network timing.",
    sensor: [width, height], centerSizePixels: extent, yaw, rolls, frames, run, scenes,
    cells: [side, side], packets, payloadBytes: PAYLOAD, falseAccepts,
    slotsPerRoll: packets*frames, slotsPerScene: rolls.length*packets*frames,
    summary, orientationOnly, byRoll,
  }, null, 2));
  assert.equal(falseAccepts, 0);
  for (const count of Object.values(summary.clean)) assert.equal(count, rolls.length*packets*frames);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
