// After node build.mjs, with @napi-rs/canvas installed:
// node experiments/grayscale.mjs [--frames=6] [--side=560] [--seed=20261217]
// Matched binary (32×32 cells) and four-level (24×24) luminance tiles.
// Exact transforms isolate the effect of modulation and camera processing.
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
const display = createCanvas(size,size), ctx = display.getContext("2d");
const sensor = createCanvas(width,width).getContext("2d");
ctx.fillStyle = "white";
ctx.fillRect(0,0,size,size);
const conditions = [
  {name:"clear"}, {name:"glare",glare:true}, {name:"420",chroma:true},
  {name:"gamma-0.65",gamma:0.65}, {name:"gamma-1.6",gamma:1.6},
  {name:"blur",blur:true},
  {name:"combined",glare:true,chroma:true,gamma:1.4,blur:true},
];
const scratch = new Uint8ClampedArray(width*width);
const luma = new Uint8ClampedArray(width*width);
const glare = Uint16Array.from({length:luma.length}, (_,i) => {
  const u = ((i%width+0.5-width/2)/side-0.12)/0.23;
  const v = ((Math.floor(i/width)+0.5-width/2)/side+0.06)/0.17;
  return 440*Math.max(0,1-u*u-v*v);
});
const rgba = new Uint8ClampedArray(luma.length*4).fill(255);
function camera(data, condition) {
  const lut = Uint8ClampedArray.from({length:256}, (_,i) => 255*(i/255)**(condition.gamma ?? 1));
  for (let i=0; i<luma.length; i++) {
    luma[i] = lut[data[4*i]] + (condition.glare ? glare[i] : 0);
  }
  if (condition.blur) {
    for (let i=1; i<luma.length-1; i++) scratch[i] = (luma[i-1]+3*luma[i]+luma[i+1])/5;
    for (let i=width; i<luma.length-width; i++) luma[i] = (scratch[i-width]+3*scratch[i]+scratch[i+width])/5;
  }
  // A slight camera cast makes chroma nonzero even on a neutral screen.
  for (let i=0; i<luma.length; i++) {
    const p = i*4;
    rgba[p] = luma[i]; rgba[p+1] = 0.97*luma[i]; rgba[p+2] = 0.86*luma[i];
  }
  if (!condition.chroma) return;
  const offsets = [0,4,width*4,width*4+4];
  for (let y=0; y<width; y+=2) for (let x=0; x<width; x+=2) {
    const i = (y*width+x)*4;
    let r=0, g=0, b=0;
    for (const d of offsets) {
      r += rgba[i+d]; g += rgba[i+d+1]; b += rgba[i+d+2];
    }
    r *= 0.25; g *= 0.25; b *= 0.25;
    for (const d of offsets) {
      const p = i+d;
      const dy = 0.2126*(rgba[p]-r) + 0.7152*(rgba[p+1]-g) + 0.0722*(rgba[p+2]-b);
      rgba[p] = r+dy; rgba[p+1] = g+dy; rgba[p+2] = b+dy;
    }
  }
}

const rows = [];
for (const grid of [6,8,10]) {
  const slots = grid*grid, length = slots*frames*PAYLOAD;
  const arms = [false,true].map(gray => ({
    profile: {bits:gray?2:1, grid, fps, gray},
    totals: conditions.map(({name}) => ({
      grid, mode:gray?"gray4":"binary", condition:name, slots:slots*frames,
      accepted:0, falseAccepts:0, perFrame:[]
    }))
  }));
  for (let frame=0; frame<frames; frame++) {
    const start = frame*slots;
    const payloads = Array.from({length:slots}, (_,i) => probeBytes(run,start+i));
    const words = payloads.map((bytes,i) => encode(run,start+i,length,bytes));
    const theta = (5+2*Math.sin(frame*1.3))*Math.PI/180;
    const a = side*Math.cos(theta), b = side*Math.sin(theta);
    const x = width/2 + 0.9*Math.sin(frame*2.3) - (a-b)/2;
    const y = width/2 + 0.8*Math.cos(frame*1.7) - (a+b)/2;
    const H = [a,-b,x,b,a,y,0,0];
    for (const {profile,totals} of arms) {
      paint(ctx,size,profile,words);
      sensor.setTransform(a/size,b/size,-b/size,a/size,x,y);
      sensor.drawImage(display,0,0);
      const data = sensor.getImageData(0,0,width,width).data;
      for (const [k,condition] of conditions.entries()) {
        camera(data,condition);
        const tiles = read(rgba,width,width,H,profile), t = totals[k];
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
  experiment:"grayscale", engine:process.version, canvas:require("@napi-rs/canvas/package.json").version,
  run, frames, fps, displayPx:size, squareSensorPx:width, targetSidePx:side, packetBytes:PAYLOAD,
  caveat:"Synthetic, exact pose. Bound = exact unique payload bytes per exposure × scheduled fps. No timing, camera drops, ARQ, or registration.",
  falseAccepts, rows
};
console.log(JSON.stringify(report,null,2));
if (falseAccepts || ["binary","gray4"].some(m => !rows.some(t => t.mode===m && t.condition==="clear" && t.accepted>0))) {
  process.exitCode = 1;
}
