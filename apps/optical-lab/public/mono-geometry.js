// The edge marks are deliberately off-center. Reading their positions around
// the perimeter resolves both rotation and handedness without any color cues.
// The data area and outer ring radius match the earlier optical target.
import { fit, project, light, refine } from "./geometry.js";

const marks = [
  [0.04, 0.04], [0.23, 0.04], [0.96, 0.04], [0.96, 0.33],
  [0.96, 0.96], [0.57, 0.96], [0.04, 0.96], [0.04, 0.27],
];
const directions = Array.from({ length: 8 }, (_, i) =>
  [Math.cos(i * Math.PI / 4), Math.sin(i * Math.PI / 4)]);
const rings = [[0.032, "#000000"], [0.022, "#ffffff"], [0.012, "#000000"]];

export function drawMarkers(ctx, size) {
  ctx.save();
  for (const [x, y] of marks) for (const [r, color] of rings) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x * size, y * size, r * size, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

// Downsample for connected components only. All edge fits use the original
// sensor pixels. Estimate the split from trimmed luminance extrema.
let mask = new Uint8Array(0), queue = new Int32Array(0);
function findRings(rgba, w, h) {
  const stride = Math.ceil(Math.min(w, h) / 510);
  const cols = Math.floor(w / stride) + 2, rows = Math.floor(h / stride) + 2;
  const n = cols * rows, offset = stride >> 1;
  if (mask.length < n) {
    mask = new Uint8Array(n);
    queue = new Int32Array(n);
  }
  const hist = new Int32Array(256);
  mask.fill(255, 0, n);
  for (let j = 1; j < rows - 1; j++) {
    let p = ((offset + (j - 1) * stride) * w + offset) * 4;
    for (let i = j * cols + 1, end = i + cols - 2; i < end; i++, p += stride * 4) {
      const y = (rgba[p] + 2 * rgba[p + 1] + rgba[p + 2]) >> 2;
      mask[i] = y;
      hist[y]++;
    }
  }
  let lo = 0, hi = 255, a = 0, b = 0;
  while (lo < 255 && (a += hist[lo]) < n * 0.03) lo++;
  while (hi > 0 && (b += hist[hi]) < n * 0.03) hi--;
  if (hi - lo < 40) return [];
  const cut = (lo + hi) / 2;
  const points = [];
  for (let start = cols; start < n - cols; start++) {
    if (mask[start] >= cut) continue;
    let count = 1, sx = 0, sy = 0, xx = 0, xy = 0, yy = 0;
    queue[0] = start;
    mask[start] = 255;
    for (let k = 0; k < count; k++) {
      const m = queue[k], y = (m / cols) | 0, x = m - y * cols;
      sx += x; sy += y; xx += x * x; xy += x * y; yy += y * y;
      if (mask[m + 1] < cut) { mask[m + 1] = 255; queue[count++] = m + 1; }
      if (mask[m - 1] < cut) { mask[m - 1] = 255; queue[count++] = m - 1; }
      if (mask[m + cols] < cut) { mask[m + cols] = 255; queue[count++] = m + cols; }
      if (mask[m - cols] < cut) { mask[m - cols] = 255; queue[count++] = m - cols; }
    }
    if (count < 8 || count > n * 0.003) continue;
    sx /= count; sy /= count;
    xx = xx / count - sx * sx; xy = xy / count - sx * sy; yy = yy / count - sy * sy;
    const det = xx * yy - xy * xy;
    if (det <= 0 || det * 7 < (xx + yy) ** 2 || count < 10 * Math.sqrt(det)) continue;
    const x = (sx - 1) * stride + offset + 0.5, y = (sy - 1) * stride + offset + 0.5;
    const center = light(rgba, w, x, y);
    if (center >= cut) continue;
    // Map the unit circle to the estimated central ellipse. Require a white
    // annulus, black outer ring and white quiet zone along independent rays.
    const scale = 2 * stride;
    const u = Math.sqrt(xx) * scale, v = xy / Math.sqrt(xx) * scale, z = Math.sqrt(det / xx) * scale;
    let hits = 0, score = 0;
    for (const [c, s] of directions) {
      const dx = u * c, dy = v * c + z * s;
      const inside = light(rgba, w, x + dx * 1.42, y + dy * 1.42);
      const rim = light(rgba, w, x + dx * 2.25, y + dy * 2.25);
      const outside = light(rgba, w, x + dx * 3.03, y + dy * 3.03);
      const contrast = Math.min(inside, outside) - Math.max(center, rim);
      if (contrast > 35) { hits++; score += contrast; }
    }
    if (hits >= 5) points.push({ x, y, r: Math.sqrt(u * z) / 0.012, score: score * Math.sqrt(count) });
  }
  return points.sort((a, b) => b.score - a.score).slice(0, 8);
}

// Sort around the centroid, then match possible starts, directions and
// missing marks. Only matching collinear triples warrant a homography fit.
function match(points) {
  const n = points.length;
  if (n < 6) return null;
  const cx = points.reduce((s, p) => s + p.x, 0) / n;
  const cy = points.reduce((s, p) => s + p.y, 0) / n;
  points = points.toSorted((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
  const line = points.map((a, i) => {
    const b = points[(i + 1) % n], c = points[(i + 2) % n];
    return Math.abs((b.x-a.x)*(c.y-a.y) - (b.y-a.y)*(c.x-a.x)) < 0.025 * a.r * c.r;
  });
  const key = line.reduce((key, on, i) => key | (on << i), 0);
  for (const ids of orders[n].get(key) || []) {
    const tagged = points.map((p, i) => ({ ...p, id: ids[i] }));
    const H = fit(tagged, marks);
    if (!H || 1 + Math.min(H[6], 0) + Math.min(H[7], 0) < 0.2) continue;
    if (tagged.every(p => {
      const [x,y] = project(H, ...marks[p.id]);
      return Math.hypot(x-p.x, y-p.y) < Math.max(2, p.r * 0.006);
    })) return { H, tagged };
  }
  return null;
}

const orders = { 6: new Map(), 7: new Map(), 8: new Map() };
for (let bits = 0; bits < 256; bits++) {
  const ids = marks.map((_, i) => i).filter(i => (bits >> i) & 1);
  if (ids.length < 6) continue;
  for (let start = 0; start < ids.length; start++) {
    const order = [...ids.slice(start), ...ids.slice(0, start)];
    for (const sequence of [order, order.toReversed()]) {
      const n = sequence.length;
      let key = 0;
      for (let i = 0; i < n; i++) {
        const a = marks[sequence[i]], b = marks[sequence[(i+1)%n]], c = marks[sequence[(i+2)%n]];
        if ((a[0] === b[0] && b[0] === c[0]) || (a[1] === b[1] && b[1] === c[1])) key |= 1 << i;
      }
      if (!orders[n].has(key)) orders[n].set(key, []);
      orders[n].get(key).push(sequence);
    }
  }
}

function polish(H, points, rgba, w, minimum, tolerance = 0.9) {
  const refined = points.map(p => refine(H, p, rgba, w, marks)).filter(Boolean);
  if (refined.length < minimum) return null;
  const pose = fit(refined, marks);
  if (!pose) return null;
  for (const p of refined) {
    const [x, y] = project(pose, ...marks[p.id]);
    if (!(Math.hypot(x - p.x, y - p.y) < tolerance)) return null;
  }
  return pose;
}

export function locate(rgba, w, h, diagnostic) {
  if (diagnostic) diagnostic.relaxed = false;
  if (w < 48 || h < 48 || rgba.length !== w*h*4) return null;
  const points = findRings(rgba, w, h);
  if (diagnostic) diagnostic.rings = points.length;
  let full;
  // If clutter resembles a ring, retry without the weakest candidate.
  for (let n = points.length; n >= 6; n--) {
    const pose = match(points.slice(0, n));
    if (!pose) continue;
    if (n === 8) full = pose;
    const first = polish(pose.H, pose.tagged, rgba, w, 6);
    const second = first && polish(first, pose.tagged, rgba, w, 6);
    if (second) return second;
  }
  // Mild lens distortion can push a valid large target just outside the
  // planar error budget. Only after all strict fits fail, require all eight
  // independently refined rings and a short edge of at least 750 pixels.
  if (!full) return null;
  const corners = [[0,0],[1,0],[1,1],[0,1]].map(([x,y]) => project(full.H,x,y));
  const side = Math.min(...corners.map(([x,y],i) => {
    const [u,v] = corners[(i+1)%4];
    return Math.hypot(x-u,y-v);
  }));
  if (!(side >= 750)) return null;
  const tolerance = Math.min(2, side / 450);
  const first = polish(full.H, full.tagged, rgba, w, 8, tolerance);
  const pose = first && polish(first, full.tagged, rgba, w, 8, tolerance);
  if (pose && diagnostic) diagnostic.relaxed = true;
  return pose;
}

// Only a verified current-frame fit can propagate. Seven rings include at
// least three asymmetric edge positions, which rule out rotation and mirror.
export function createTracker() {
  const all = marks.map((_, id) => ({ id }));
  let last = null;
  return (rgba, w, h, diagnostic) => {
    if (diagnostic) diagnostic.relaxed = false;
    if (last && rgba.length === w*h*4) {
      const pose = polish(last, all, rgba, w, 7);
      last = pose && polish(pose, all, rgba, w, 7);
      if (last) return last;
    }
    last = locate(rgba, w, h, diagnostic);
    return last;
  };
}

// Known dark centers and light annuli are independent of the payload.
// Ignore isolated reflections by using medians across the eight landmarks.
export function ringLevels(H,rgba,w,h) {
  const blacks = [], whites = [];
  for (const [x,y] of marks) {
    const center = light(rgba,w,...project(H,x,y));
    const white = light(rgba,w,...project(H,x+0.017,y));
    if (Number.isFinite(center) && Number.isFinite(white)) {
      blacks.push(center);
      whites.push(white);
    }
  }
  if (blacks.length < 5) return null;
  const median = values => values.sort((a,b)=>a-b)[values.length >> 1];
  return {black:median(blacks),white:median(whites)};
}
