/**
 * Eight oriented landmarks in the quiet area of the test target. Every hue
 * occurs twice. A white pupil identifies the midpoint following its corner
 * clockwise, so rotation and reflection need no trial decodes.
 */
const positions = [
  [0.04, 0.04], [0.96, 0.04], [0.96, 0.96], [0.04, 0.96],
  [0.50, 0.04], [0.96, 0.50], [0.50, 0.96], [0.04, 0.50],
];
const colors = ["#ff2424", "#14ef28", "#244bff", "#ff15f0"];
const radius = 0.032;
const pigment = 0.022;
const pupil = 0.009;
const rays = Array.from({ length: 32 }, (_, i) => [Math.cos(i * Math.PI / 16), Math.sin(i * Math.PI / 16)]);

export function drawMarkers(ctx, size) {
  ctx.save();
  for (let id = 0; id < 8; id++) {
    const [x, y] = positions[id];
    const disc = (r, fill) => {
      ctx.fillStyle = fill;
      ctx.beginPath();
      ctx.arc(x * size, y * size, r * size, 0, 2 * Math.PI);
      ctx.fill();
    };
    disc(radius, "#000000");
    disc(pigment, colors[id % 4]);
    if (id >= 4) disc(pupil, "#ffffff");
  }
  ctx.restore();
}

function ink(r, g, b) {
  const hi = Math.max(r, g, b);
  const lo = Math.min(r, g, b);
  const span = hi - lo;
  if (span < 30 + hi * 0.15) return 0;
  if (g === lo && Math.min(r, b) - lo > 0.52 * span) return 4;
  if (r === hi && Math.max(b, g) - lo < span * 0.52) return 1;
  if (g === hi && Math.max(r, b) - lo < span * 0.52) return 2;
  if (b === hi && Math.max(r, g) - lo < span * 0.52) return 3;
  return 0;
}

// Bilinear luminance, with samples centered at (i + 0.5, j + 0.5).
export function light(rgba, w, x, y) {
  const i = Math.floor(x - 0.5), j = Math.floor(y - 0.5);
  const p = (j * w + i) * 4, q = p + 4 * w;
  if (i < 0 || j < 0 || i + 1 >= w || q + 6 >= rgba.length) return NaN;
  const fx = x - i - 0.5, fy = y - j - 0.5;
  const a = rgba[p] + 2 * rgba[p + 1] + rgba[p + 2];
  const b = rgba[p + 4] + 2 * rgba[p + 5] + rgba[p + 6];
  const c = rgba[q] + 2 * rgba[q + 1] + rgba[q + 2];
  const d = rgba[q + 4] + 2 * rgba[q + 5] + rgba[q + 6];
  return ((1 - fy) * (a + fx * (b - a)) + fy * (c + fx * (d - c))) / 4;
}

// Reuse the low-resolution connected-component buffers across video frames.
let mask = new Uint8Array(0), queue = new Int32Array(0);
function candidates(rgba, w, h) {
  const stride = Math.max(1, Math.ceil(Math.min(w, h) / 430));
  const cols = Math.floor(w / stride) + 2, rows = Math.floor(h / stride) + 2;
  const n = cols * rows;
  if (mask.length < n) {
    mask = new Uint8Array(n);
    queue = new Int32Array(n);
  }
  mask.fill(0, 0, n);
  const offset = stride >> 1;
  for (let j = 1; j < rows - 1; j++) {
    let p = ((offset + (j - 1) * stride) * w + offset) * 4;
    for (let i = j * cols + 1, end = i + cols - 2; i < end; i++, p += stride * 4) {
      mask[i] = ink(rgba[p], rgba[p + 1], rgba[p + 2]);
    }
  }
  const best = Array(8).fill(null);
  for (let start = cols; start < n - cols; start++) {
    const hue = mask[start];
    if (hue === 0) continue;
    let count = 1, sx = 0, sy = 0, xx = 0, xy = 0, yy = 0;
    queue[0] = start;
    mask[start] = 0;
    for (let k = 0; k < count; k++) {
      const m = queue[k], y = (m / cols) | 0, x = m - y * cols;
      sx += x; sy += y; xx += x * x; xy += x * y; yy += y * y;
      if (mask[m + 1] === hue) { mask[m + 1] = 0; queue[count++] = m + 1; }
      if (mask[m - 1] === hue) { mask[m - 1] = 0; queue[count++] = m - 1; }
      if (mask[m + cols] === hue) { mask[m + cols] = 0; queue[count++] = m + cols; }
      if (mask[m - cols] === hue) { mask[m - cols] = 0; queue[count++] = m - cols; }
    }
    if (count < 9 || count > n * 0.01) continue;
    sx /= count; sy /= count;
    xx = xx / count - sx * sx; xy = xy / count - sx * sy; yy = yy / count - sy * sy;
    const det = xx * yy - xy * xy;
    // A solid ellipse has area 4*pi*sqrt(det(covariance)). Holes decrease
    // this ratio. Reject long runs and irregular data-cell clusters early.
    if (det * 6 < (xx + yy) ** 2 || count < 6.3 * Math.sqrt(det)) continue;
    const x = (sx - 1) * stride + offset + 0.5, y = (sy - 1) * stride + offset + 0.5;
    const i = (Math.floor(y) * w + Math.floor(x)) * 4;
    const mid = ink(rgba[i], rgba[i + 1], rgba[i + 2]) !== hue;
    const id = hue - 1 + (mid ? 4 : 0);
    // Map a unit circle onto the fitted ellipse via its Cholesky factor.
    const scale = 2 * stride / (mid ? Math.sqrt(1 + (pupil / pigment) ** 2) : 1);
    const u = Math.sqrt(xx) * scale, v = xy / Math.sqrt(xx) * scale, z = Math.sqrt(det / xx) * scale;
    const r = Math.sqrt(u * z) * radius / pigment;
    let hits = 0, contrast = 0;
    for (let j = 0; j < 32; j += 4) {
      const [c, s] = rays[j], dx = u * c, dy = v * c + z * s;
      const dark = light(rgba, w, x + dx * 1.21, y + dy * 1.21);
      const bright = light(rgba, w, x + dx * 1.75, y + dy * 1.75);
      if (bright - dark > 36) { hits++; contrast += bright - dark; }
    }
    if (hits < 5) continue;
    const score = Math.sqrt(count) * contrast;
    if (!best[id] || best[id].score < score) best[id] = { id, x, y, r, score };
  }
  return best.filter(Boolean);
}

// Normal equations for homography with H[8] = 1, as in Facet's homographyFromPoints.
export function fit(points, landmarks = positions) {
  const m = new Float64Array(8 * 9);
  for (const { id, x: u, y: v } of points) {
    const [x, y] = landmarks[id];
    for (const row of [[x, y, 1, 0, 0, 0, -u * x, -u * y, u], [0, 0, 0, x, y, 1, -v * x, -v * y, v]]) {
      for (let i = 0; i < 8; i++) {
        if (!row[i]) continue;
        for (let j = 0; j < 9; j++) m[i * 9 + j] += row[i] * row[j];
      }
    }
  }
  for (let i = 0; i < 8; i++) {
    let pivot = i;
    for (let j = i + 1; j < 8; j++) if (Math.abs(m[j * 9 + i]) > Math.abs(m[pivot * 9 + i])) pivot = j;
    if (Math.abs(m[pivot * 9 + i]) < 1e-10) return null;
    for (let j = i; j < 9; j++) {
      const tmp = m[i * 9 + j];
      m[i * 9 + j] = m[pivot * 9 + j];
      m[pivot * 9 + j] = tmp;
    }
    const d = m[i * 9 + i];
    for (let j = i; j < 9; j++) m[i * 9 + j] /= d;
    for (let k = 0; k < 8; k++) {
      if (k === i) continue;
      const f = m[k * 9 + i];
      for (let j = i; j < 9; j++) m[k * 9 + j] -= f * m[i * 9 + j];
    }
  }
  return Array.from({ length: 8 }, (_, i) => m[9 * i + 8]);
}

export function project(h, x, y) {
  const w = 1 + h[6] * x + h[7] * y;
  return [(h[0] * x + h[1] * y + h[2]) / w, (h[3] * x + h[4] * y + h[5]) / w];
}

// Outliers include a partly covered ring and accidental matches in image
// content. Score the pose by position and projected area before edge fitting.
function agree(h, points) {
  if (!h || 1 + Math.min(0, h[6]) + Math.min(0, h[7]) < 0.2) return [];
  return points.filter(({ id, x, y, r }) => {
    const [a, b] = positions[id], [u, v] = project(h, a, b);
    if (Math.hypot(u - x, v - y) > Math.max(2, 0.2 * r)) return false;
    const area = (h[0] - h[6] * u) * (h[4] - h[7] * v) - (h[1] - h[7] * u) * (h[3] - h[6] * v);
    const predicted = radius * Math.sqrt(Math.abs(area)) / (1 + h[6] * a + h[7] * b);
    return predicted > 0.6 * r && predicted < 1.5 * r;
  });
}

function consensus(points) {
  const all = agree(fit(points), points);
  if (all.length === points.length) return all;
  let best = all;
  // At most 70 subsets. Normal captures take just the all-points fit.
  for (let i = 0; i < points.length - 3; i++) {
    for (let j = i + 1; j < points.length - 2; j++) {
      for (let k = j + 1; k < points.length - 1; k++) {
        for (let l = k + 1; l < points.length; l++) {
          const inliers = agree(fit([points[i], points[j], points[k], points[l]]), points);
          if (inliers.length > best.length) best = inliers;
          if (best.length >= points.length - 1) return best;
        }
      }
    }
  }
  return best;
}

// A colored disc's pixel centroid drifts under perspective and color fringing.
// Find the black-to-white boundary along *projected* rays. Differences of
// opposite radii cancel uniform threshold bias, including exposure changes.
export function refine(h, point, rgba, w, landmarks = positions) {
  const [x, y] = landmarks[point.id];
  const [cx, cy] = project(h, x, y);
  function edge(c, s) {
    const [px, py] = project(h, x + radius * c, y + radius * s);
    const dx = px - cx, dy = py - cy;
    const low = light(rgba, w, px - dx * 0.17, py - dy * 0.17);
    const high = light(rgba, w, px + dx * 0.17, py + dy * 0.17);
    if (!(high - low >= 38)) return NaN;
    const threshold = (low + high) / 2;
    let a = -0.17, b = 0.17, left = low, right = high;
    for (let i = 0; i < 4; i++) {
      const t = (a + b) * 0.5;
      const v = light(rgba, w, px + t * dx, py + t * dy);
      if (v < threshold) { a = t; left = v; } else { b = t; right = v; }
    }
    return a + (b - a) * (threshold - left) / (right - left);
  }
  let xx = 0, xy = 0, yy = 0, sx = 0, sy = 0;
  for (let i = 0; i < 16; i++) {
    const [c, s] = rays[i];
    const error = (edge(c, s) - edge(-c, -s)) * radius / 2;
    if (!Number.isFinite(error)) continue;
    xx += c * c; xy += c * s; yy += s * s;
    sx += c * error; sy += s * error;
  }
  const det = xx * yy - xy * xy;
  if (det < 10) return null;
  const [u, v] = project(h, x + (yy * sx - xy * sy) / det, y + (xx * sy - xy * sx) / det);
  return { ...point, x: u, y: v };
}

/**
 * Return [a,b,c,d,e,f,g,h] mapping normalized target coordinates to sensor
 * pixels; the top-left pixel center is (0.5,0.5). No previous pose is reused.
 */
export function locate(rgba, width, height) {
  if (width < 48 || height < 48 || rgba.length !== width * height * 4) return null;
  let points = candidates(rgba, width, height);
  if (points.length < 4) return null;
  points = consensus(points);
  if (points.length < 4) return null;
  let h = fit(points);
  for (let pass = 0; pass < 2; pass++) {
    if (!h) return null;
    const refined = points.map(p => refine(h, p, rgba, width)).filter(Boolean);
    if (refined.length < 4) return null;
    h = fit(refined);
  }
  return agree(h, points).length >= 4 ? h : null;
}

// A stable camera can verify its pose with sparse reads instead of a full
// component scan. Check hue again, even when only the data changed: a 90°
// roll, for example, leaves all eight black rings in the same locations.
function track(previous, rgba, w, h, secondPass = false) {
  const matches = [];
  for (let id = 0; id < positions.length; id++) {
    const [x, y] = positions[id];
    let hits = 0;
    for (let i = 0; i < 32; i += 8) {
      const [c, s] = rays[i];
      const [u, v] = project(previous, x + 0.0155 * c, y + 0.0155 * s);
      if (u < 0 || v < 0 || u >= w || v >= h) continue;
      const p = (Math.floor(v) * w + Math.floor(u)) * 4;
      if (ink(rgba[p], rgba[p + 1], rgba[p + 2]) === id % 4 + 1) hits++;
    }
    if (hits < 3) continue;
    const point = refine(previous, { id }, rgba, w);
    if (point) matches.push(point);
  }
  if (matches.length < 6) return null;
  const pose = fit(matches);
  if (!pose) return null;
  let movement = 0;
  for (const { id, x, y } of matches) {
    const [u, v] = project(pose, ...positions[id]);
    if (!(Math.hypot(u - x, v - y) < 0.65)) return null;
    const [a, b] = project(previous, ...positions[id]);
    movement = Math.max(movement, Math.hypot(u - a, v - b));
  }
  // Motion near the edge of the search window can bias the contrast
  // threshold. Resample once around the updated pose to remove that bias.
  if (movement > 1.2) return secondPass ? null : track(pose, rgba, w, h, true);
  return pose;
}

/** One per camera. A missed check triggers reacquisition on this same frame. */
export function createTracker() {
  let last = null;
  return (rgba, width, height) => {
    if (rgba.length !== width * height * 4 || width < 48 || height < 48) {
      last = null;
      return null;
    }
    const pose = last && track(last, rgba, width, height);
    last = pose || locate(rgba, width, height);
    return last;
  };
}
