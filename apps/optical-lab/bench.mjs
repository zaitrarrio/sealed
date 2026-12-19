// Run after the lab build with Node 24 and Playwright. No network or webcam.
// node bench.mjs [--frames=5] [--height=720] [--display=960] [--json] [--node] [--cold]
// --cold reacquires geometry on each frame instead of tracking within scenes.
// --node runs the same simulation in Node with @napi-rs/canvas instead.
// Each synthetic exposure contains fresh packets. This gives a processing
// ceiling, not link goodput: capture, retransmissions, feedback and file I/O
// are absent. An unlocked exposure contributes zero accepted bytes.
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';

const require = createRequire(import.meta.url);
const number = (key, defaultValue, min, max) => {
  const arg = process.argv.find(x => x.startsWith('--' + key + '='));
  const n = arg ? Number(arg.split('=')[1]) : defaultValue;
  if (!Number.isInteger(n) || n < min || n > max) throw Error(`Expected --${key}=${min}..${max}`);
  return n;
};
const frames = number('frames', 5, 1, 200);
const height = number('height', 720, 360, 2160);
const size = number('display', 960, 360, 4096);
const server = createServer(async (req, res) => {
  if (req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>Optical simulation</title>');
    return;
  }
  if (/^\/[\w.-]+\.js$/.test(req.url)) {
    try {
      const js = await readFile(new URL('./public' + req.url, import.meta.url));
      res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(js);
      return;
    } catch { /* Missing build output */ }
  }
  res.writeHead(404).end();
});

async function simulate({ frames, height: h, size, cold, mono, gain, createCanvas }) {
  const root = createCanvas ? './public/' : '/';
  const { locate, drawMarkers, createTracker } = await import(root + 'mono-geometry.js');
  const { paint, read } = await import(root + 'tiles.js');
  const { PROFILES, PAYLOAD: payloadSize, encode, decode } = await import(root + 'protocol.js');
  const w = Math.round(h * 8 / 9) * 2;
  const run = 0x452991ab;
  const context = (width, height) => {
    if (createCanvas) return createCanvas(width, height).getContext('2d');
    const el = document.createElement('canvas');
    el.width = width;
    el.height = height;
    return el.getContext('2d', { willReadFrequently: true });
  };
  const display = context(size, size), room = context(w, h);
  display.fillStyle = 'white';
  display.fillRect(0, 0, size, size);
  drawMarkers(display, size);

  // Stable data, geometry, background and shot noise across reruns.
  let seed;
  function random() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  }
  seed = 7;
  room.fillStyle = '#2e3038';
  room.fillRect(0, 0, w, h);
  for (let i = 0; i < 120; i++) {
    room.fillStyle = ['#ff251a', '#254bf0', '#90949f', '#0dda27', '#bb16bc', 'white'][i % 6];
    room.fillRect(random()*w, random()*h, 5 + random()*w*0.09, 2 + random()*25);
  }
  const background = room.getImageData(0, 0, w, h).data;
  const rgba = new Uint8ClampedArray(w*h*4), scratch = new Uint8ClampedArray(w*h*4);

  // Mild separable blur. The optional chroma stage averages color differences
  // over a 2×2 sensor block while retaining full-resolution Rec. 709 luma.
  function optics(blur, chroma) {
    const line = w*4;
    for (let i = 4; i < rgba.length-4; i++) {
      scratch[i] = rgba[i]*(1-2*blur) + (rgba[i-4] + rgba[i+4])*blur;
    }
    for (let i = line; i < rgba.length-line; i++) {
      rgba[i] = scratch[i]*(1-2*blur) + (scratch[i-line] + scratch[i+line])*blur;
    }
    if (!chroma) return;
    const taps = [0, 4, line, line+4];
    for (let y = 0; y < h-1; y += 2) {
      for (let x = 0; x < w; x += 2) {
        const i = (y*w+x)*4;
        let r = 0, g = 0, b = 0;
        for (const t of taps) {
          r += rgba[i+t]; g += rgba[i+t+1]; b += rgba[i+t+2];
        }
        r *= 0.25; g *= 0.25; b *= 0.25;
        for (const t of taps) {
          const j = i+t;
          const delta = (rgba[j]-r)*0.2126 + (rgba[j+1]-g)*0.7152 + (rgba[j+2]-b)*0.0722;
          rgba[j] = r + delta; rgba[j+1] = g + delta; rgba[j+2] = b + delta;
        }
      }
    }
  }

  // Inverse pinhole projection from sensor pixels to the display. Roll about
  // the optical axis follows yaw. Horizontal reflection is applied last.
  function capture(scene, first, second, step) {
    rgba.set(background);
    if (scene.blind) return rgba;
    const angle = (scene.roll + (random()-0.5)*1.5)*Math.PI/180;
    const cosine = Math.cos(angle), sine = Math.sin(angle);
    const yaw = scene.yaw*Math.PI/180, tilt = Math.cos(yaw);
    const side = h*scene.scale, perspective = side*Math.sin(yaw)/(w*0.78);
    const cx = w/2 + (random()-0.5)*6, cy = h/2 + (random()-0.5)*6;
    const seam = h*(0.43 + 0.04*(step % 4));
    const reflection = scene.mirror ? -1 : 1;
    for (let y = 0; y < h; y++) {
      const dy = (y+0.5-cy)/side;
      const mix = second ? Math.max(0, Math.min(1, (y-seam)/(h*0.05)+0.5)) : 0;
      const base = mix === 1 ? second : first;
      for (let x = 0; x < w; x++) {
        const dx = (x+0.5-cx)*reflection/side;
        const px = dx*cosine + dy*sine, py = dy*cosine - dx*sine;
        const u = px/(tilt - perspective*px), v = py*(1+perspective*u);
        if (scene.cover && u < -0.28 && v < -0.31) continue;
        const sx = (u+0.5)*size-0.5, sy = (v+0.5)*size-0.5;
        if (sx < 0 || sy < 0 || sx >= size-1 || sy >= size-1) continue;
        const fx = sx-(sx|0), fy = sy-(sy|0);
        const a = ((sy|0)*size+(sx|0))*4, b = a + 4*size, out = (y*w+x)*4;
        // Saturating spot and halo cover both data and references. The
        // dimmer side models illumination falloff and a slight white bias.
        const spot = scene.glare ? 420*Math.max(0, 1-((dx-0.12)/0.23)**2-((dy+0.06)/0.17)**2) : 0;
        const gain = 0.80 - 0.13*dx;
        const offset = 16 + spot + (random()-0.5)*8;
        for (let c = 0; c < 3; c++) {
          let value = (1-fy)*((1-fx)*base[a+c]+fx*base[a+c+4]) + fy*((1-fx)*base[b+c]+fx*base[b+c+4]);
          if (mix > 0 && mix < 1) {
            const next = (1-fy)*((1-fx)*second[a+c]+fx*second[a+c+4]) + fy*((1-fx)*second[b+c]+fx*second[b+c+4]);
            value += mix*(next-value);
          }
          rgba[out+c] = offset + value*(gain + 0.035*(1-c));
        }
      }
    }
    optics(scene.blur, scene.chroma);
    return rgba;
  }

  const scenes = [
    { name: 'front', scale: 0.89, roll: 0, yaw: 0, blur: 0.09 },
    { name: 'tilt', scale: 0.68, roll: 17, yaw: 30, blur: 0.16 },
    { name: 'mirror', scale: 0.65, roll: 133, yaw: -11, blur: 0.15, mirror: true },
    { name: 'glare', scale: 0.83, roll: -89, yaw: 12, blur: 0.14, glare: true },
    { name: 'corner', scale: 0.78, roll: 96, yaw: -19, blur: 0.12, cover: true },
    { name: 'split', scale: 0.84, roll: 179, yaw: -10, blur: 0.14, split: true },
    { name: '4:2:0', scale: 0.84, roll: 3, yaw: 9, blur: 0.20, chroma: true },
    { name: 'clutter', blind: true },
  ];
  const rows = [];
  for (const [index, setting] of PROFILES.entries()) {
    if (mono && setting.bits !== 1) continue;
    const profile = {...setting, gain};
    const count = profile.grid**2;
    const length = count*2*frames*payloadSize;
    for (const scene of scenes) {
      let locked = 0, accepted = 0, falseAccepts = 0, washed = 0;
      const timings = [];
      const acquire = cold ? locate : createTracker();
      const rounds = scene.blind ? 1 : frames;
      for (let frame = 0; frame < rounds; frame++) {
        const startId = count*frame*2;
        const known = [];
        seed = 12 + frame;
        function makeDisplay() {
          const words = Array.from({ length: count }, () => {
            const bytes = Uint8Array.from({ length: payloadSize }, () => random()*256);
            const word = encode(run, startId + known.length, length, bytes);
            known.push(word);
            return word;
          });
          paint(display, size, profile, words);
          return display.getImageData(0, 0, size, size).data;
        }
        const first = scene.blind ? null : makeDisplay();
        const second = scene.split ? makeDisplay() : null;
        seed = 517 + frame;
        capture(scene, first, second, frame);
        if (!frame && scene.name === 'front') {
          // Warm up before taking short latency samples for this profile.
          for (let j = 0; j < 3; j++) {
            const H = locate(rgba, w, h);
            if (H) read(rgba, w, h, H, profile).forEach(tile => decode(tile, run));
          }
        }
        const start = performance.now();
        const H = acquire(rgba, w, h);
        const tiles = H && read(rgba, w, h, H, profile);
        const packets = tiles && tiles.map(tile => tile && decode(tile, run));
        timings.push(performance.now()-start);
        if (!H) continue;
        locked++;
        for (let i = 0; i < count; i++) {
          if (!tiles[i]) washed++;
          const packet = packets[i];
          if (!packet) continue;
          // A rolling exposure can legitimately decode either epoch.
          const relative = packet.id-startId;
          const expected = known[relative];
          const actual = encode(run, packet.id, packet.totalLength, packet.payload);
          if (expected && relative % count === i && expected.every((byte, n) => actual[n] === byte)) accepted++;
          else falseAccepts++;
        }
      }
      const slots = count*rounds;
      const mean = timings.reduce((a, b) => a+b)/rounds;
      timings.sort((a,b) => a-b);
      const percentile = p => timings[Math.ceil(p*timings.length)-1];
      const ceiling = Math.min(profile.fps, 1000/Math.max(0.01, mean))*accepted*payloadSize/rounds/1024;
      rows.push({
        index, profile: profile.name, scene: scene.name, locked, frames: rounds,
        accepted, slots, falseAccepts, washed, p50ms: percentile(0.5), p95ms: percentile(0.95), ceilingKiBs: ceiling,
      });
    }
  }
  return { w, h, display: size, frames, cold, gain, profiles: PROFILES, scenes, rows };
}

async function benchmark() {
  const options = { frames, height, size, mono:process.argv.includes('--mono'), gain:number('gain',40,0,80)/100, cold: process.argv.includes('--cold') };
  if (process.argv.includes('--node')) {
    const { createCanvas } = require('@napi-rs/canvas');
    return { engine: 'Node ' + process.version, ...await simulate({ ...options, createCanvas }) };
  }
  const { chromium } = require('playwright');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let browser;
  try {
    const executablePath = process.env.CHROME || (existsSync('/usr/lib/chromium/chromium') ? '/usr/bin/chromium' : undefined);
    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage();
    await page.goto('http://127.0.0.1:' + server.address().port);
    return { engine: 'Chromium ' + browser.version(), ...await page.evaluate(simulate, options) };
  } finally {
    await browser?.close();
    server.close();
  }
}

const report = await benchmark();
report.warning = 'Synthetic exposures only. Ceiling uses decode time and target fps. No capture, repair, delivery or feedback overhead.';
if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2));
else {
  console.log(`${report.engine} · ${report.display}px display → ${report.w}×${report.h} sensor · ${report.cold ? "full scan" : "tracking"}`);
  console.log(report.warning);
  console.table(report.rows.map(r => ({
    mode: r.profile, scene: r.scene, lock: r.locked+'/'+r.frames,
    tiles: r.accepted+'/'+r.slots, false: r.falseAccepts, washed: r.washed,
    p50ms: r.p50ms.toFixed(1), p95ms: r.p95ms.toFixed(1), 'max KiB/s': r.ceilingKiBs.toFixed(1),
  })));
}
// A difficult scene can defeat some modes. At least one must work in
// every visible scene, and clutter alone should never trigger registration.
for (const scene of report.scenes) {
  const group = report.rows.filter(r => r.scene === scene.name);
  if (group.some(r => r.falseAccepts || (scene.blind && r.locked))
      || (!scene.blind && !group.some(r => r.accepted > 0))) {
    console.error('Optical regression in ' + scene.name);
    process.exitCode = 1;
  }
}
