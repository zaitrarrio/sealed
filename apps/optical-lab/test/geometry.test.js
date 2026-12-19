import assert from "node:assert/strict";
import test from "node:test";
import { createTracker, drawMarkers, locate } from "../public/geometry.js";

// Independent image formation. Record the sender's drawing operations, then
// inverse-project each sensor sample, including a colored payload and glare.
const discs = [];
drawMarkers({
  save() {}, restore() {}, beginPath() {},
  arc(x, y, r) { this.disc = [x, y, r]; },
  fill() {
    const rgb = parseInt(this.fillStyle.slice(1), 16);
    discs.push([...this.disc, [rgb >> 16, (rgb >> 8) & 255, rgb & 255]]);
  },
}, 1);
const white = [255, 255, 255];
const palette = Array.from({ length: 8 }, (_, i) => [i & 1 ? 255 : 0, i & 2 ? 255 : 0, i & 4 ? 255 : 0]);

function target(x, y, glare, data) {
  if (x < 0 || y < 0 || x > 1 || y > 1) return [31, 45, 59];
  if (glare && (x - glare[0]) ** 2 + (y - glare[1]) ** 2 < 0.17 ** 2) return white;
  if (x > 0.08 && x < 0.92 && y > 0.08 && y < 0.92) {
    const cell = Math.floor(x * 147) + 149 * Math.floor(y * 147);
    return palette[(Math.imul(cell ^ (cell >>> 3), 0x9e3779b9) >>> 29)];
  }
  if (data) {
    for (let i = discs.length - 1; i >= 0; i--) {
      const [u, v, r, rgb] = discs[i];
      if ((x - u) ** 2 + (y - v) ** 2 <= r * r) return rgb;
    }
  }
  return white;
}

function render({ size, theta, mirror, g, h, glare, data = true, blur = false, detect = locate }) {
  const dim = 856, mid = dim / 2;
  const c = Math.cos(theta), s = Math.sin(theta), flip = mirror ? -1 : 1;
  const rgba = new Uint8ClampedArray(dim * dim * 4);
  for (let i = 0; i < dim * dim; i++) {
    const u = (i % dim + 0.5 - mid) / size, v = (Math.floor(i / dim) + 0.5 - mid) / size;
    const a = (c * u + s * v) * flip, b = c * v - s * u, w = 1 - g * a - h * b;
    const rgb = target(0.5 + a / w, 0.5 + b / w, glare, data);
    const noise = (Math.imul(i, 2654435761) >>> 28) - 8;
    for (let k = 0; k < 3; k++) rgba[i * 4 + k] = 27 + rgb[k] * (0.62 + k * 0.07) + noise;
    rgba[i * 4 + 3] = 255;
  }
  if (blur) {
    for (const stride of [4, dim * 4]) {
      const src = rgba.slice();
      for (let i = stride; i < rgba.length - stride; i++) {
        rgba[i] = (src[i - stride] + 2 * src[i] + src[i + stride]) / 4;
      }
    }
  }
  const H = detect(rgba, dim, dim);
  if (!data) return assert.equal(H, null);
  assert.ok(H, "no pose found");
  let worst = 0;
  for (let i = 0; i <= 10; i++) for (let j = 0; j <= 10; j++) {
    const x = 0.08 + i * 0.084, y = 0.08 + j * 0.084, w = 1 + H[6] * x + H[7] * y;
    const k = size / (1 + g * (x - 0.5) + h * (y - 0.5));
    const a = k * (x - 0.5) * flip, b = k * (y - 0.5);
    const dx = (H[0] * x + H[1] * y + H[2]) / w - (mid + c * a - s * b);
    const dy = (H[3] * x + H[4] * y + H[5]) / w - (mid + s * a + c * b);
    worst = Math.max(worst, Math.hypot(dx, dy));
  }
  assert.ok(worst < 0.6, "max sensor registration error " + worst + " px");
}

test("circular landmarks register a skewed, rotated target with any one landmark lost", () => {
  const glare = [[0, 0], [1, 0], [1, 1], [0, 1], [0.5, 0], [1, 0.5], [0.5, 1], [0, 0.5]];
  glare.forEach((patch, i) => render({
    size: 460, g: 0.21, h: -0.13, glare: patch, blur: true,
    theta: Math.PI * i / 4 + 0.18, mirror: i % 2,
  }));
});

test("inverted, mirrored, and upright targets", () => {
  for (let i = 0; i < 4; i++) render({ size: 720, theta: i * Math.PI / 2, g: 0, h: 0, mirror: i % 2 });
});

test("no pose from random payload or a plain image", () => {
  render({ size: 590, theta: -0.1, g: -0.08, h: 0.1, data: false });
  assert.equal(locate(new Uint8ClampedArray(400 * 450 * 4), 400, 450), null);
});

test("tracking verifies motion, rejects stale poses and reacquires within one frame", () => {
  const detect = createTracker();
  const scene = { size: 630, theta: 0, g: 0.08, h: -0.04, detect };
  render(scene);
  render({ ...scene, theta: 0.002, glare: [0.04, 0.04] });
  render({ ...scene, data: false });
  render(scene);
  render({ ...scene, size: 425, theta: 0.6 });
  // The same eight locations have different landmark identities after a roll.
  for (let i = 0; i < 4; i++) {
    render({ ...scene, g: 0, h: 0, theta: i * Math.PI / 2 });
  }
});
