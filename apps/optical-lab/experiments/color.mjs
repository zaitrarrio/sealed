// From apps/optical-lab after node build.mjs, with @napi-rs/canvas installed:
// node experiments/color.mjs [--frames=6] [--side=560] [--seed=20261217]
// Use an exact transform to isolate the modulation and error-correction layers
// from landmark detection. The grids are experimental matched alternatives.
import { createRequire } from "node:module";
import { paint, read } from "../public/tiles.js";
import { encode, decode, PAYLOAD, probeBytes } from "../public/protocol.js";

const require = createRequire(import.meta.url);
const { createCanvas } = require("@napi-rs/canvas");
function option(name, fallback, lo, hi) {
  const arg = process.argv.find(a => a.startsWith("--" + name + "="));
  const n = arg ? Number(arg.split("=")[1]) : fallback;
  if (!Number.isInteger(n) || n < lo || n > hi) throw Error(`--${name} must be ${lo}..${hi}`);
  return n;
}
const frames = option("frames", 6, 1, 60);
const side = option("side", 560, 256, 1440);
const run = option("seed", 20261217, 1, 0xffffffff);
const fps = 15, size = 1200, width = Math.ceil(side*0.6)*2;
const display = createCanvas(size, size);
const ctx = display.getContext("2d");
const sensor = createCanvas(width, width).getContext("2d");
ctx.fillStyle = "white";
ctx.fillRect(0,0,size,size);

function capture(frame) {
  // Matched 3°–7° roll and subpixel motion, repeated in every arm.
  const theta = (5 + 2*Math.sin(frame*1.3))*Math.PI/180;
  const a = side*Math.cos(theta), b = side*Math.sin(theta);
  const x = width/2 + 0.9*Math.sin(frame*2.3) - (a-b)/2;
  const y = width/2 + 0.8*Math.cos(frame*1.7) - (a+b)/2;
  sensor.resetTransform();
  sensor.fillStyle = "#444";
  sensor.fillRect(0,0,width,width);
  sensor.setTransform(a/size, b/size, -b/size, a/size, x, y);
  sensor.drawImage(display, 0, 0);
  return { data: sensor.getImageData(0,0,width,width).data, H:[a,-b,x,b,a,y,0,0] };
}

// Fixed symmetric separable lens blur in sensor pixels.
const row = width*4;
const scratch = new Uint8ClampedArray(width*row);
function blur(data) {
  for (let i=4; i<data.length-4; i++) {
    scratch[i] = (data[i-4] + 3*data[i] + data[i+4]) / 5;
  }
  for (let i=row; i<data.length-row; i++) {
    data[i] = (scratch[i-row] + 3*scratch[i] + scratch[i+row]) / 5;
  }
}

// Simulate a camera that stores one chroma pair per 2x2 block, preserving
// full-resolution Rec. 709 luma, with nearest chroma reconstruction.
function subsample(data) {
  const offsets = [0,4,row,row+4];
  for (let y=0; y<width; y+=2) {
    for (let x=0; x<width; x+=2) {
      const i = y*row + 4*x;
      let r=0, g=0, b=0;
      for (const d of offsets) {
        r += data[i+d]; g += data[i+d+1]; b += data[i+d+2];
      }
      r *= 0.25; g *= 0.25; b *= 0.25;
      for (const d of offsets) {
        const p = i+d;
        const dy = 0.2126*(data[p]-r) + 0.7152*(data[p+1]-g) + 0.0722*(data[p+2]-b);
        data[p] = r+dy; data[p+1] = g+dy; data[p+2] = b+dy;
      }
    }
  }
}

// Glare is fixed on the sensor, so its footprint does not depend on modulation.
const glare = new Uint16Array(width*width);
for (let y=0; y<width; y++) {
  for (let x=0; x<width; x++) {
    const u = ((x+0.5-width/2)/side-0.12)/0.23;
    const v = ((y+0.5-width/2)/side+0.06)/0.17;
    glare[y*width+x] = 440*Math.max(0,1-u*u-v*v);
  }
}
function illuminate(data) {
  for (let i=0; i<glare.length; i++) {
    const extra = glare[i];
    if (!extra) continue;
    data[i*4] += extra;
    data[i*4+1] += extra;
    data[i*4+2] += extra;
  }
}

const conditions = ["clear","blur","420","glare","blur+420","blur+420+glare"];
const modes = ["mono","quad","rgb"];
const rows = [];
for (const grid of [6,8,10]) {
  const slots = grid*grid, length = slots*frames*PAYLOAD;
  const arms = modes.map((mode,i) => ({
    profile: {bits:i+1, grid, fps}, mode,
    totals: conditions.map(condition => ({
      grid, mode, condition, slots: slots*frames, accepted:0, falseAccepts:0, perFrame:[]
    }))
  }));
  for (let frame=0; frame<frames; frame++) {
    const start = frame*slots;
    const payloads = Array.from({length:slots}, (_,i) => probeBytes(run,start+i));
    const words = payloads.map((bytes,i) => encode(run,start+i,length,bytes));
    for (const {profile,totals} of arms) {
      paint(ctx,size,profile,words);
      const {data,H} = capture(frame);
      for (const t of totals) {
        const input = data.slice();
        if (t.condition.includes("glare")) illuminate(input);
        if (t.condition.includes("blur")) blur(input);
        if (t.condition.includes("420")) subsample(input);
        const tiles = read(input,width,width,H,profile);
        let exact = 0;
        for (let i=0; i<slots; i++) {
          const packet = decode(tiles[i],run);
          if (!packet) continue;
          if (packet.id===start+i && packet.totalLength===length &&
              packet.payload.length===PAYLOAD && packet.payload.every((v,j) => v===payloads[i][j])) exact++;
          else t.falseAccepts++;
        }
        t.perFrame.push(exact);
        t.accepted += exact;
      }
    }
  }
  for (const {totals} of arms) for (const t of totals) {
    t.yieldPct = Number((100*t.accepted/t.slots).toFixed(2));
    t.payloadBpsBound = Math.floor(t.accepted*PAYLOAD*fps/frames);
    rows.push(t);
  }
}
const falseAccepts = rows.reduce((s,t) => s+t.falseAccepts,0);
const report = {
  experiment:"modulation", engine:process.version, canvas:require("@napi-rs/canvas/package.json").version,
  run, frames, fps, displayPx:size, squareSensorPx:width, targetSidePx:side, packetBytes:PAYLOAD,
  caveat:"Synthetic, exact pose. Bound = exact unique payload bytes per exposure × scheduled fps. No timing, camera drops, ARQ, or registration.",
  falseAccepts, rows
};
console.log(JSON.stringify(report,null,2));
if (falseAccepts || modes.some(m => !rows.some(t => t.mode===m && t.condition==="clear" && t.accepted>0))) {
  process.exitCode = 1;
}
