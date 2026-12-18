// node experiments/frequency.mjs [--frames=12] [--seed=20261217]
// Paired, luminance-only modulation experiment. The payload occupies the same
// 16×16 sensor pixels in each arm. Both send 12 bits per block, have mean
// 128 and a peak deviation of 112 before quantization. No optics reset at
// block boundaries. Geometry, sample timing and the block grid are known.
import assert from "node:assert/strict";

function option(name, fallback, lo, hi) {
  const arg = process.argv.find(a => a.startsWith("--" + name + "="));
  const n = arg ? Number(arg.split("=")[1]) : fallback;
  assert(Number.isInteger(n) && n >= lo && n <= hi, name + " must be in " + lo + ".." + hi);
  return n;
}
const seed = option("seed", 20261217, 1, 0xffffffff);
const frames = option("frames", 12, 6, 120);
const training = Math.floor(frames / 3);
const n = 16, cells = 4, pitch = n/cells, side = 20, w = n*side;
const mean = 128, peak = 112, noiseSD = 3;
const treatments = [
  {name:"clear"},
  ...[1.5, 2.5, 3.5, 4.5, 5.5].map(radius => ({name:"disk " + radius, radius})),
  ...[1, 1.5, 2, 2.5, 3].map(sigma => ({name:"Gaussian " + sigma, sigma})),
  {name:"horizontal motion 7", motion:7},
  {name:"horizontal motion 11", motion:11},
];
const gains = [0, 0.5, 1, 2, 4]; // applied before either demodulator
const round = v => Math.round(v * 100000) / 100000;
let state = seed;
function random() {
  state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
  return (state >>> 0) / 4294967296;
}

// Direct codebook: two interleaved groups of eight cells. Each holds
// six bits in four bright and four dark cells. Drop three complement pairs
// from C(8,4)=70 so every payload maps to one balanced pattern.
const masks = [];
for (let i=0; i<128; i++) {
  let weight = 0;
  for (let v=i; v; v &= v-1) weight++;
  if (weight === 4 && ![0x0f, 0x33, 0x55].includes(i)) masks.push(i, i^255);
}
assert.equal(masks.length,64);
function cell(x,y) {
  const col = Math.floor(x/pitch), row = Math.floor(y/pitch);
  return ((col+row)%2)*8 + 2*row + Math.floor(col/2);
}
const pixelCell = Uint8Array.from({length:n*n}, (_,i) => cell(i%n,Math.floor(i/n)));
function binary(id) {
  const pattern = masks[id & 63] | (masks[id >> 6] << 8);
  return Float64Array.from(pixelCell, c => (pattern >> c) & 1 ? peak : -peak);
}

// DCT-II. Select the 12 lowest non-DC frequencies, including both orientations
// at each radius. Normalize each block before display, preserving all signs.
// A fixed peak constraint means unequal RMS energy, which is reported.
const modes = [];
for (let v=0; v<=3; v++) for (let u=0; u<=3; u++)
  if (u*u+v*v>0 && u*u+v*v<=10) modes.push([u,v]);
assert.equal(modes.length,12);
const f = (t,k) => (k ? Math.SQRT2 : 1)*Math.cos(Math.PI*(t+0.5)*k/n);
const basis = modes.map(([u,v]) => Float64Array.from({length:n*n},
  (_,i) => f(i%n,u)*f(Math.floor(i/n),v)/n));
function dct(id) {
  const out = new Float64Array(n*n);
  let largest = 0;
  for (let k=0; k<basis.length; k++) {
    const sign = (id >> k) & 1 ? 1 : -1;
    for (let j=0; j<out.length; j++) out[j] += sign*basis[k][j];
  }
  for (const value of out) largest = Math.max(largest,Math.abs(value));
  for (let j=0; j<out.length; j++) out[j] *= peak/largest;
  return out;
}

function codebook(encode) {
  let energy = 0;
  const words = Array.from({length:4096}, (_,i) => {
    const data = encode(i);
    let sum = 0, largest = 0;
    for (const v of data) {
      sum += v; largest = Math.max(largest,Math.abs(v)); energy += v*v;
    }
    assert(Math.abs(sum) < 1e-7 && Math.abs(largest-peak) < 1e-7);
    return Uint8Array.from(data,v => Math.round(mean+v));
  });
  return {words, rms:round(Math.sqrt(energy/(4096*n*n)))};
}
const books = { binary:codebook(binary), dct:codebook(dct) };

function display(book, ids) {
  const out = new Float64Array(w*w);
  for (let b=0; b<ids.length; b++) {
    const x = (b%side)*n, y = Math.floor(b/side)*n;
    const word = book.words[ids[b]];
    for (let j=0; j<n; j++) out.set(word.subarray(j*n,(j+1)*n), (y+j)*w+x);
  }
  return out;
}

// The guard ring is populated with unrelated data, then excluded from scoring.
// Convolve the entire image. No per-block mirroring or cyclic prefix.
function convolve(source, condition) {
  const {sigma,radius,motion} = condition;
  if (!sigma && !radius && !motion) return source;
  const r = sigma ? Math.ceil(3*sigma) : Math.floor(radius || motion/2);
  const offsets = [], weights = [];
  const halfHeight = radius ? r : 0;
  for (let y=-halfHeight; y<=halfHeight; y++) for (let x=-r; x<=r; x++) {
    if (radius && x*x+y*y > radius*radius) continue;
    offsets.push(y*w+x);
    weights.push(sigma ? Math.exp(-x*x/(2*sigma*sigma)) : 1);
  }
  const total = weights.reduce((a,b) => a+b);
  const pass = (input, stride) => {
    const out = new Float64Array(w*w);
    // During the horizontal Gaussian pass, leave every row available for
    // the vertical pass. All evaluated pixels have a 16 px guard ring.
    const xMargin = stride === 1 ? r : 0, yMargin = radius || stride > 1 ? r : 0;
    for (let y=yMargin; y<w-yMargin; y++) for (let x=xMargin; x<w-xMargin; x++) {
      const i = y*w + x;
      let sum = 0;
      for (let j=0; j<offsets.length; j++) sum += input[i+offsets[j]*stride]*weights[j];
      out[i] = sum/total;
    }
    return out;
  };
  const first = pass(source,1);
  return sigma ? pass(first,w) : first;
}

// Cell averages for direct binary decoding, correlations for the DCT arm.
// Project the raw image and one common, fixed high-pass filter once. Vary
// its gain on training frames only, then freeze it for independent frames.
const block = new Float64Array(n*n), high = new Float64Array(n*n);
const raw = new Float64Array(16), detail = new Float64Array(16);
function project(image, start, direct) {
  raw.fill(0); detail.fill(0);
  for (let y=0; y<n; y++) for (let x=0; x<n; x++) {
    const i=y*n+x, p=start+y*w+x;
    const v = image[p];
    const residual = v - (image[p-pitch]+image[p+pitch]+image[p-pitch*w]+image[p+pitch*w])/4;
    if (direct) {
      const j = pixelCell[i];
      raw[j] += v;
      detail[j] += residual;
    } else {
      block[i] = v-mean;
      high[i] = residual;
    }
  }
  if (!direct) for (let k=0; k<basis.length; k++) {
    const b = basis[k];
    let a=0, d=0;
    for (let i=0; i<n*n; i++) { a += b[i]*block[i]; d += b[i]*high[i]; }
    raw[k] = a;
    detail[k] = d;
  }
}

// Exhaustive maximum correlation among the 64 legal balanced masks.
// All have constant weight. Evaluating all masks also resolves invalid
// top-four hard decisions without silently dropping difficult blocks.
const bright = masks.map(m => Array.from({length:8}, (_,i) => i).filter(i => (m>>i)&1));
const readings = new Float64Array(16);
function group(offset) {
  let best=-Infinity, id=0;
  for (let i=0; i<64; i++) {
    const a = bright[i];
    const sum = readings[offset+a[0]]+readings[offset+a[1]]+readings[offset+a[2]]+readings[offset+a[3]];
    if (sum>best) { best=sum; id=i; }
  }
  return id;
}
function demodulate(direct, gain) {
  if (direct) {
    for (let k=0; k<16; k++) readings[k] = raw[k]+gain*detail[k];
    return group(0) | (group(8)<<6);
  }
  let id=0;
  for (let k=0; k<12; k++) if (raw[k]+gain*detail[k]>0) id |= 1<<k;
  return id;
}

const count = (side-2)**2;
function scores() {
  return {train:new Uint32Array(gains.length), raw:0, chosen:0, gain:0};
}
function measure(record, input, condition, ids, noise, train, direct) {
  const image = convolve(input, condition);
  const camera = new Uint8ClampedArray(w*w);
  for (let i=0; i<camera.length; i++) camera[i] = image[i]+noise[i];
  for (let y=1; y<side-1; y++) for (let x=1; x<side-1; x++) {
    const expected = ids[y*side+x];
    project(camera, y*n*w+x*n, direct);
    if (train) {
      for (let g=0; g<gains.length; g++) record.train[g] += demodulate(direct,gains[g]) === expected;
    } else {
      record.raw += demodulate(direct,0) === expected;
      record.chosen += demodulate(direct,record.gain) === expected;
    }
  }
  if (train) record.gain = gains[record.train.indexOf(Math.max(...record.train))];
}

const records = treatments.map(() => ({binary:scores(), dct:scores()}));
for (let frame=0; frame<frames; frame++) {
  const ids = Uint16Array.from({length:side*side}, () => random()*4096);
  const noise = Float64Array.from({length:w*w}, () =>
    Math.sqrt(-2*Math.log(random())) * Math.cos(2*Math.PI*random()) * noiseSD);
  for (const arm of ["binary","dct"]) {
    const input = display(books[arm], ids);
    for (let t=0; t<treatments.length; t++)
      measure(records[t][arm], input, treatments[t], ids, noise, frame<training, arm==="binary");
  }
}
const testCount = count*(frames-training);
function summarize(s) {
  return {rawFraction:round(s.raw/testCount), tunedGain:s.gain,
    matchedBlocks:s.chosen, tunedFraction:round(s.chosen/testCount)};
}
const results = treatments.map((condition,i) => {
  const {binary,dct} = records[i];
  return {condition, binary:summarize(binary), dct:summarize(dct),
    deltaPercentagePoints:round(100*(dct.chosen-binary.chosen)/testCount)};
});
for (const arm of ["binary","dct"]) assert.equal(records[0][arm].raw, testCount);
console.log(JSON.stringify({
  experiment:"Direct balanced binary cells versus signed low-frequency DCT coefficients",
  engine:process.version, seed, frames, trainingFrames:training, testBlocksPerCondition:testCount,
  sensorSidePx:w, blockSidePx:n, payloadBits:12, cellPitchPx:pitch, coefficientIndices:modes,
  linearLight:{mean, peakDeviation:peak, binaryRms:books.binary.rms, dctRms:books.dct.rms,
    inputAndOutputBits:8, additiveGaussianNoiseSD:noiseSD},
  method:"Both arms use identical payloads and noise. Uniform defocus disk radii, Gaussian sigma and motion kernel lengths are in pixels. Filter gain maximizes training matches separately per condition and arm, with lower gain winning ties.",
  metric:"Fraction of exact 12-bit test blocks. Deltas are DCT minus direct, after held-out equalization. Corruption is identified by ground truth.",
  limits:"Synthetic, linear, monochrome. Known block geometry, blur class and timing. No camera acquisition, rolling exposure, resampling, glare, FEC, synchronization, feedback or file verification. Equal peak and mean constrain display range, not RMS power. Results cannot establish transfer throughput.",
  gains, results,
},null,2));
