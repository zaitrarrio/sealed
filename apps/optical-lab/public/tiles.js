// A packet is one RS(112,96) codeword. No bit crosses a tile boundary. The two
// colour planes of quad are G and (R+B)/2, so each bit has a luminance component.
const CELLS = [0, 32, 24, 20];
const ORIGIN = 0.08;
const ACTIVE = 0.84;
const WORD = 112;
const LOW = 8, HIGH = 247;

function palette(bits) {
  const bytes = new Uint8Array((1 << bits) * 4);
  for (let code = 0; code < 1 << bits; code++) {
    bytes.set([
      code & (1 << (bits - 1)) ? HIGH : LOW,
      code & (bits === 3 ? 2 : 1) ? HIGH : LOW,
      code & (bits === 2 ? 2 : 1) ? HIGH : LOW, 255
    ], code * 4);
  }
  return new Uint32Array(bytes.buffer);
}
const palettes = [null, palette(1), palette(2), palette(3)];

// Four-level luminance uses the 36 spare cells in a 22×22 interior for
// two copies of each midtone. Opposite corners average out illumination
// gradients. Negative indices identify pilots, others are dibit offsets.
const grayLevels = [LOW, 88, 167, HIGH];
const grayPalette = new Uint32Array(Uint8Array.from(
  grayLevels.flatMap(value => [value,value,value,255])).buffer);
const grayCells = new Int16Array(24*24);
const grayData = [], grayPilots = [[],[],[],[]];
for (let y=0; y<24; y++) for (let x=0; x<24; x++) {
  const i = y*24+x;
  if (x===0 || x===23 || y===0 || y===23) {
    const edge = y===0 || y===23 ? x : y;
    if (edge>=2 && edge<22) grayPilots[edge & 2 ? 3 : 0].push(i);
  } else if (((x>=3 && x<=5) || (x>=18 && x<=20)) &&
             ((y>=3 && y<=5) || (y>=18 && y<=20))) {
    const level = (x<12)===(y<12) ? 1 : 2;
    grayCells[i] = -level;
    grayPilots[level].push(i);
  } else {
    grayCells[i] = grayData.length;
    grayData.push(i);
  }
}

// Reuse one raster per display. Integer edges avoid antialiasing. Expand each
// module row once and replicate whole scanlines, avoiding a draw call per bit.
const rasters = new WeakMap();
function raster(ctx, size, side) {
  let r = rasters.get(ctx);
  if (!r || r.size !== size || r.side !== side) {
    const at = Math.round(size * ORIGIN);
    const edge = Int32Array.from({length:side + 1}, (_, i) =>
      Math.round(size * (ORIGIN + ACTIVE * i / side)) - at);
    const width = edge[side];
    const image = ctx.createImageData(width, width);
    r = {size, side, image, at, edge, width, pixels:new Uint32Array(image.data.buffer)};
    rasters.set(ctx, r);
  }
  return r;
}

export function paint(ctx, size, { grid, bits, gray = false }, words) {
  const n = CELLS[bits], side = n * grid, mask = (1 << bits) - 1;
  const colors = gray ? grayPalette : palettes[bits];
  const {image, at, edge, width, pixels} = raster(ctx, size, side);
  for (let y = 0; y < side; y++) {
    const row = y % n, base = edge[y] * width;
    const line = Math.floor(y / n) * grid;
    const border = row === 0 || row === n - 1;
    let out = base;
    for (let tile = 0; tile < grid; tile++) {
      const word = words[line + tile];
      let bit = (row - 1) * (n - 2) * bits;
      for (let x = 0; x < n; x++) {
        // The same BBWW pattern on opposite edges produces 2x2 pilots
        // between tiles. Unused tail cells are also neutral pilots.
        let code;
        if (border || x === 0 || x === n - 1 || (!gray && bit >= WORD * 8)) {
          code = (border ? x : row) & 2 ? mask : 0;
        } else if (gray) {
          const k = grayCells[row*24+x];
          // Adjacent levels differ by a single bit (reflected Gray code).
          if (k < 0) code = -k;
          else {
            const pair = (word[k >>> 2] >>> (6 - 2*(k & 3))) & 3;
            code = pair ^ (pair >>> 1);
          }
        } else {
          const j = bit >>> 3;
          code = ((word[j] << 8 | word[j + 1]) >>> (16 - bits - (bit & 7))) & mask;
          bit += bits;
        }
        const end = base + edge[tile * n + x + 1], color = colors[code];
        while (out < end) pixels[out++] = color;
      }
    }
    const end = edge[y + 1] * width;
    for (let start = base + width; start < end; start += width) {
      pixels.copyWithin(start, base, base + width);
    }
  }
  ctx.putImageData(image, at, at);
}

// Project a module centre and interpolate camera samples in sensor space.
// H uses pixel edges as the origin, so (0.5,0.5) is the first pixel centre.
function sample(rgba, w, h, H, u, v, rgb) {
  const z = 1 / (H[6]*u + H[7]*v + 1);
  const px = (H[0]*u + H[1]*v + H[2])*z - 0.5;
  const py = (H[3]*u + H[4]*v + H[5])*z - 0.5;
  if (!(px >= 0 && py >= 0 && px < w - 1 && py < h - 1)) return false;
  const x = px | 0, y = py | 0, fx = px - x, fy = py - y;
  const p = (y*w + x)*4, q = p + 4*w;
  const a = (1-fx)*(1-fy), b = fx*(1-fy), c = (1-fx)*fy, d = fx*fy;
  rgb[0] = a*rgba[p]   + b*rgba[p+4] + c*rgba[q]   + d*rgba[q+4];
  rgb[1] = a*rgba[p+1] + b*rgba[p+5] + c*rgba[q+1] + d*rgba[q+5];
  rgb[2] = a*rgba[p+2] + b*rgba[p+6] + c*rgba[q+2] + d*rgba[q+6];
  return true;
}

// Every pair of consecutive pilots is the same colour. When the projection
// drifts to the right its right sample bleeds towards the next (opposite)
// colour more than its left sample. Combine opposite edges to estimate the
// residual displacement in each axis, independently for each tile.
function calibrate(rgba, w, h, H, u, v, step, n, rgb, levels, retry) {
  levels.fill(0);
  let dx = 0, dy = 0;
  for (let edge = 0; edge < 4; edge++) {
    const horizontal = edge < 2;
    const fixed = edge & 1 ? n - 1 : 0;
    for (let i = 2; i < n - 2; i++) {
      const x = horizontal ? i : fixed, y = horizontal ? fixed : i;
      if (!sample(rgba, w, h, H, u + x*step, v + y*step, rgb)) return false;
      const light = i & 2;
      const k = light ? 3 : 0;
      levels[k] += rgb[0]; levels[k+1] += rgb[1]; levels[k+2] += rgb[2];
      const luma = (rgb[0] + 2*rgb[1] + rgb[2]) * 0.25;
      const drift = (light ? -1 : 1) * (i & 1 ? 1 : -1) * luma;
      if (horizontal) dx += drift;
      else dy += drift;
    }
  }
  const count = 2 * (n - 4);
  for (let i = 0; i < 3; i++) {
    levels[i] /= count;
    levels[i+3] = levels[i+3] / count - levels[i];
  }
  const contrast = (levels[3] + 2*levels[4] + levels[5])*0.25;
  // A half-cell offset can erase black/white contrast while leaving a
  // strong phase signal. Allow one recentering pass in that case. A truly
  // washed-out tile will have neither contrast nor a phase signal.
  const phase = Math.max(Math.abs(dx), Math.abs(dy)) * 2 / count;
  if (contrast < 30 && (retry || phase < 30)) return false;
  for (let i = 0; i < 3; i++) {
    levels[i] += levels[i+3] * 0.5;
    levels[i+3] = 2 / Math.max(20, levels[i+3]);
  }
  const scale = 2 / (Math.max(30, contrast) * count);
  levels[6] = Math.max(-0.48, Math.min(0.48, dx*scale));
  levels[7] = Math.max(-0.48, Math.min(0.48, dy*scale));
  return true;
}

// Keep at most twelve unreliable byte positions. Return weakest first for
// optional shortened erasure retries. A confident byte is never an erasure.
function weakest(confidence) {
  const indices = [];
  for (let i = 0; i < WORD; i++) {
    const value = confidence[i];
    if (value >= 0.38) continue;
    let k = indices.length;
    if (k === 12 && value >= confidence[indices[11]]) continue;
    while (k && value < confidence[indices[k-1]]) k--;
    indices.splice(k, 0, i);
    if (indices.length > 12) indices.pop();
  }
  return indices;
}

function around(plane, i, stride) {
  return 0.25 * (plane[i-3] + plane[i+3] + plane[i-stride] + plane[i+stride]);
}

// Luminance-only path. Reuse the RGB scratch space for one luma plane,
// one four-neighbour average and eight pilot means. The measured levels
// need no assumed camera gamma. Black/white references still drive lock.
const grayWeights = [0,0.12,0.25,0.38,0.48,0.54,0.60];
function readGray(plane, confidence) {
  const side = 24, cells = side*side, refs = 2*cells;
  for (let i=0; i<cells; i++) {
    const p = i*3;
    plane[i] = (plane[p] + 2*plane[p+1] + plane[p+2])*0.25;
  }
  for (let i=0; i<cells; i++) {
    const left = i%side ? i-1 : i, right = i%side===side-1 ? i : i+1;
    const up = i<side ? i : i-side, down = i>=cells-side ? i : i+side;
    plane[cells+i] = (plane[left]+plane[right]+plane[up]+plane[down])*0.25;
  }
  for (let p=0; p<4; p++) {
    let value=0, neighbor=0;
    const pilots = grayPilots[p];
    for (const i of pilots) {
      value += plane[i];
      neighbor += plane[cells+i];
    }
    plane[refs+p] = value/pilots.length;
    plane[refs+p+4] = neighbor/pilots.length;
  }
  // Try a bounded set of inverse blur filters. Use one sample per byte to
  // minimize the distance to its closest filtered pilot. The square-root
  // weight balances residual spread against noise amplification.
  let best=Infinity, amount=0, low=0, mid=0, high=0, inv0=0, inv1=0, inv2=0;
  for (const weight of grayWeights) {
    const a = plane[refs]   - weight*plane[refs+4];
    const b = plane[refs+1] - weight*plane[refs+5];
    const c = plane[refs+2] - weight*plane[refs+6];
    const d = plane[refs+3] - weight*plane[refs+7];
    if (Math.min(b-a,c-b,d-c) < 0.06) continue;
    const t0=(a+b)/2, t1=(b+c)/2, t2=(c+d)/2;
    let error = 0;
    for (let j=0; j<grayData.length; j+=4) {
      const i = grayData[j];
      const value = plane[i] - weight*plane[cells+i];
      const target = value<t0 ? a : value<t1 ? b : value<t2 ? c : d;
      error += Math.abs(value-target);
    }
    error *= Math.sqrt(1-weight)/(d-a);
    if (error < best) {
      best=error; amount=weight;
      low=t0; mid=t1; high=t2;
      inv0=2/(b-a); inv1=2/(c-b); inv2=2/(d-c);
    }
    if (error < 0.05) break;
  }
  if (!Number.isFinite(best)) return null;
  const word = new Uint8Array(WORD);
  confidence.fill(1);
  for (let k=0; k<grayData.length; k++) {
    const i = grayData[k], j = k >>> 2;
    const value = plane[i] - amount*plane[cells+i];
    const code = value < low ? 0 : value < mid ? 1 : value < high ? 3 : 2;
    word[j] |= code << (6 - 2*(k & 3));
    const reliability = Math.min(Math.abs(value-low)*inv0,
      Math.abs(value-mid)*inv1, Math.abs(value-high)*inv2);
    confidence[j] = Math.min(confidence[j],reliability);
  }
  return {word,erasures:weakest(confidence)};
}

function readTile(rgba, w, h, H, u, v, step, n, bits, rgb, levels, confidence, plane, gray, gain) {
  for (let pass = 0; pass < 2; pass++) {
    if (!calibrate(rgba, w, h, H, u, v, step, n, rgb, levels, pass)) return null;
    u -= step * levels[6];
    v -= step * levels[7];
    if (Math.abs(levels[6]) + Math.abs(levels[7]) < 0.38) break;
  }
  // Retain one calibrated tile. The 4:2:0 correction below can then use
  // all four adjacent colours without four more projections per symbol.
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if (!sample(rgba, w, h, H, u + x*step, v + y*step, rgb)) return null;
      const i = 3*(y*n+x);
      plane[i]   = (rgb[0] - levels[0])*levels[3];
      plane[i+1] = (rgb[1] - levels[1])*levels[4];
      plane[i+2] = (rgb[2] - levels[2])*levels[5];
    }
  }
  if (gray) return readGray(plane,confidence);
  const word = new Uint8Array(WORD);
  confidence.fill(1);
  let pending = 0, available = 0, j = 0;
  for (let row = 1; row < n - 1; row++) {
    const stride = 3*n;
    for (let col = 1; col < n - 1; col++) {
      const p = row*stride + col*3;
      let r = plane[p], g = plane[p+1], b = plane[p+2];
      if (bits > 1 && Math.min(Math.abs(r), Math.abs(g), Math.abs(b)) < 0.6) {
        // Camera chroma subsampling smears hue across adjacent modules more
        // than luminance. Subtract the local average, with stronger chroma
        // correction. Only change ambiguous channels. Constants were swept
        // on mirrored perspective frames after 2x2 chroma averaging.
        const nr = around(plane, p, stride);
        const ng = around(plane, p+1, stride);
        const nb = around(plane, p+2, stride);
        const luma = 0.299*r + 0.587*g + 0.114*b;
        const nearby = 0.299*nr + 0.587*ng + 0.114*nb;
        const base = luma - 0.25*nearby;
        if (Math.abs(r) < 0.6) r = base + 1.65*(r - luma - 0.55*(nr - nearby));
        if (Math.abs(g) < 0.6) g = base + 1.65*(g - luma - 0.55*(ng - nearby));
        if (Math.abs(b) < 0.6) b = base + 1.65*(b - luma - 0.55*(nb - nearby));
      }
      let code, reliability;
      if (bits === 1) {
        let mono = (r+2*g+b)*0.25;
        // Compensate for light spilled from surrounding cells. Restrict the
        // correction to low-margin decisions, preserving high-confidence bits.
        if (gain && Math.abs(mono) < 0.55) {
          const surround = (around(plane,p,stride) + 2*around(plane,p+1,stride) + around(plane,p+2,stride))*0.25;
          mono -= gain * Math.max(-1, Math.min(1, surround));
        }
        code = mono > 0 ? 1 : 0;
        reliability = Math.abs(mono);
      } else if (bits === 2) {
        const rb = (r+b)*0.5;
        code = (rb > 0 ? 2 : 0) | (g > 0 ? 1 : 0);
        reliability = Math.min(Math.abs(rb), Math.abs(g));
      } else {
        code = (r > 0 ? 4 : 0) | (g > 0 ? 2 : 0) | (b > 0 ? 1 : 0);
        reliability = Math.min(Math.abs(r), Math.abs(g), Math.abs(b));
      }
      confidence[j] = Math.min(confidence[j], reliability);
      pending = (pending << bits) | code;
      available += bits;
      if (available >= 8) {
        available -= 8;
        word[j++] = pending >>> available;
        if (j === WORD) return { word, erasures:weakest(confidence) };
        if (available) confidence[j] = reliability;
      }
    }
  }
  return null;
}

export function read(rgba, width, height, H, { grid, bits, gray = false, gain = 0.4 }) {
  const n = CELLS[bits], step = ACTIVE / (n * grid);
  const rgb = new Float64Array(3), levels = new Float64Array(8);
  const confidence = new Float32Array(WORD);
  const plane = new Float32Array(n*n*3);
  const out = new Array(grid * grid);
  for (let i = 0; i < out.length; i++) {
    const u = ORIGIN + (n*(i%grid) + 0.5)*step;
    const v = ORIGIN + (n*Math.floor(i/grid) + 0.5)*step;
    out[i] = readTile(rgba, width, height, H, u, v, step, n, bits, rgb, levels, confidence, plane, gray, gain);
  }
  return out;
}
