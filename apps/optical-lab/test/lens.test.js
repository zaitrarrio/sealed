import test from "node:test";
import assert from "node:assert/strict";
import { drawMarkers, locate, createTracker } from "../public/mono-geometry.js";
import { paint, read } from "../public/tiles.js";
import { encode, decode, probeBytes, MAX_WIRE, PROFILES } from "../public/protocol.js";

const w = 1080, h = 1920, display = 1838, run = 7;
const profile = PROFILES.find(p => p.bits === 1 && p.grid === 8);
const bytes = Array.from({length:64}, (_,i) => probeBytes(run,i));

// Record the real monochrome display raster and circle positions, without
// requiring a browser or graphics dependencies in the unit test environment.
const rings = [];
drawMarkers({
  save() {}, restore() {}, beginPath() {},
  arc(x,y,r) { this.circle = [x,y,r]; },
  fill() { rings.push([...this.circle,this.fillStyle === "#000000" ? 0 : 255]); },
}, 1);
let raster;
paint({
  createImageData(width) { return {width,data:new Uint8ClampedArray(4*width*width)}; },
  putImageData(image,offset) { raster = {...image,offset}; },
}, display, profile, bytes.map((b,i)=>encode(run,i,MAX_WIRE,b)));

function exposure(k, side=900) {
  const rgba = new Uint8ClampedArray(w*h*4);
  rgba.fill(30);
  const ox = (w-side)/2+11.5, oy = (h-side)/2+21.5;
  for (let j=0; j<h; j++) for (let i=0; i<w; i++) {
    // Inverse radial warp. k is the fractional radial shift at the
    // nominal corner radius. The square is slightly off the lens axis.
    const x = i+0.5-w/2, y = j+0.5-h/2;
    const shift = k*2*(x*x+y*y)/(side*side);
    const u = (i+0.5+shift*x-ox)/side, v = (j+0.5+shift*y-oy)/side;
    if (u<0 || u>=1 || v<0 || v>=1) continue;
    const a = Math.floor(u*display)-raster.offset, b = Math.floor(v*display)-raster.offset;
    let gray = 255;
    if (a>=0 && b>=0 && a<raster.width && b<raster.width) {
      gray = raster.data[4*(b*raster.width+a)];
    } else {
      for (const [cx,cy,r,value] of rings) {
        if ((u-cx)**2+(v-cy)**2<=r*r) gray=value;
      }
    }
    const p = 4*(j*w+i);
    rgba[p] = rgba[p+1] = rgba[p+2] = gray;
    rgba[p+3] = 255;
  }
  return rgba;
}

test("strict registration is preferred and a mild radial warp recovers exact packets", () => {
  for (const k of [0,0.01,0.015]) {
    const pixels = exposure(k), diag = {};
    const H = locate(pixels,w,h,diag);
    assert.ok(H, "missing geometry at "+k);
    assert.equal(diag.relaxed, k>0);
    const packets = read(pixels,w,h,H,profile).map(tile=>decode(tile,run));
    assert.equal(packets.length,64);
    packets.forEach((p,i) => {
      assert.equal(p?.id,i);
      assert.deepEqual(p.payload,bytes[i]);
    });
  }
});

test("bounded lens fallback rejects excessive distortion and does not persist across a blackout", () => {
  const track = createTracker(), diag = {};
  assert.ok(track(exposure(0.01),w,h,diag));
  assert.equal(diag.relaxed,true);
  assert.equal(track(new Uint8ClampedArray(w*h*4),w,h,diag),null);
  assert.equal(diag.relaxed,false);
  assert.equal(track(exposure(0.04),w,h,diag),null);
  assert.ok(track(exposure(0),w,h,diag));
  assert.equal(diag.relaxed,false);
});
