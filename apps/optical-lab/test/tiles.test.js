import assert from "node:assert/strict";
import test from "node:test";
import { paint, read } from "../public/tiles.js";

// Draw through the Canvas2D API without a browser or native dependencies.
function fixture(bits, grid, size, seed = 123456789, gray = false) {
  const profile = {bits, grid, gray};
  const words = Array.from({length:grid*grid}, () =>
    Uint8Array.from({length:112}, () => (seed = Math.imul(seed, 1664525) + 1013904223) >>> 24));
  const data = new Uint8ClampedArray(4*size*size).fill(255);
  const ctx = {
    createImageData(width,height) {
      return {data:new Uint8ClampedArray(4*width*height), width, height};
    },
    putImageData(image,x,y) {
      const stride = image.width * 4;
      for (let i=0; i<image.height; i++) {
        data.set(image.data.subarray(i*stride, (i+1)*stride), ((y+i)*size+x)*4);
      }
    }
  };
  paint(ctx,size,profile,words);
  return {profile, size, words, data, H:[size,0,0,0,size,0,0,0]};
}

for (const bits of [1,2,3]) {
  test(`all 896 bits survive fractional cell sizes, ${bits} bit(s) per module`, () => {
    const {data, size, H, profile, words} = fixture(bits,8,1001);
    const result = read(data,size,size,H,profile);
    assert.deepEqual(result.map(tile => tile.word),words);
    assert.deepEqual(result.flatMap(tile => tile.erasures),[]);
    assert.equal(data[0],255);
    assert.equal(data[4 * (400*size+size-1)],255);
  });
}

test("a washed-out tile becomes an erasure, other packets are preserved", () => {
  const {data,size,H,profile,words} = fixture(3,5,1000);
  for (let y=416; y<584; y++) data.fill(255, (y*size+416)*4, (y*size+584)*4);
  const result = read(data,size,size,H,profile);
  assert.equal(result[12],null);
  for (let i=0; i<words.length; i++) if (i!==12) assert.deepEqual(result[i].word,words[i]);
});

test("a dim, ambiguous cell marks the right byte and caps erasures", () => {
  const {data,size,H,profile} = fixture(1,3,800);
  // 7px per cell, first packet x,y=64. Cell (17,1) is the first bit of byte 2.
  for (let y=71; y<78; y++) data.fill(127, (y*size+183)*4, (y*size+190)*4);
  const result = read(data,size,size,H,profile);
  assert.deepEqual(result[0].erasures,[2]);
  for (let y=71; y<160; y++) data.fill(127, (y*size+71)*4, (y*size+267)*4);
  assert.equal(read(data,size,size,H,profile)[0].erasures.length,12);
});

// Inverse perspective warp with a four-tap low-pass filter, local vignetting,
// colour cast and uneven additive light. The transform includes a reflection.
function camera(data, size) {
  const [a,b,c,d,e,f,g,h] = [-800,185,876, 105,719,35, 0.09,-0.045];
  const rgba = new Uint8ClampedArray(data.length);
  for (let y=0; y<size; y++) {
    for (let x=0; x<size; x++) {
      const px=x+0.5, py=y+0.5;
      const det=(a-g*px)*(e-h*py)-(b-h*px)*(d-g*py);
      const u=((px-c)*(e-h*py)-(py-f)*(b-h*px))/det;
      const v=((py-f)*(a-g*px)-(px-c)*(d-g*py))/det;
      const ix=Math.floor(u*size), iy=Math.floor(v*size);
      if (ix < 1 || iy < 1 || ix>=size-1 || iy>=size-1) continue;
      const p=(iy*size+ix)*4, q=(y*size+x)*4;
      for (let ch=0; ch<3; ch++) {
        const j=p+ch;
        const blurred=(data[j-4]+data[j+4]+data[j-size*4]+data[j+size*4]+2*data[j])/6;
        rgba[q+ch] = 11+70*u+(0.73-0.26*u-0.09*v-0.055*ch)*blurred;
      }
    }
  }
  return {rgba,H:[a,b,c,d,e,f,g,h]};
}

test("perspective, mirror, blurred pixels and uneven light with subpixel registration error", () => {
  for (const bits of [1,2,3]) {
    const {data,size,profile,words} = fixture(bits,5,1050);
    const {rgba,H} = camera(data,size);
    H[2] += 0.9;
    H[5] -= 0.8;
    const result = read(rgba,size,size,H,profile);
    assert.deepEqual(result.map(tile => tile.word),words);
  }
});

test("dense RGB under simulated 4:2:0 keeps at least 90% of tiles in the RS budget", () => {
  const {data,size,profile,words} = fixture(3,12,1050);
  const {rgba,H} = camera(data,size);
  // Keep each pixel's luminance, but average chroma over every 2x2 block.
  const stride = 4*size;
  const luma = p => 0.299*rgba[p] + 0.587*rgba[p+1] + 0.114*rgba[p+2];
  for (let y=0; y<size; y+=2) {
    for (let x=0; x<size; x+=2) {
      const p=y*stride+4*x;
      const avg = i => (rgba[i]+rgba[i+4]+rgba[i+stride]+rgba[i+4+stride])*0.25;
      const r=avg(p), g=avg(p+1), b=avg(p+2);
      const mean = 0.299*r + 0.587*g + 0.114*b;
      for (const q of [p,p+4,p+stride,p+stride+4]) {
        const diff=luma(q)-mean;
        rgba[q]=r+diff;
        rgba[q+1]=g+diff;
        rgba[q+2]=b+diff;
      }
    }
  }
  for (const shift of [0.3,1.5]) {
    const estimated=H.slice();
    estimated[2]+=shift;
    estimated[5]-=shift;
    const result = read(rgba,size,size,estimated,profile);
    const usable = result.filter((tile,i) => tile &&
      tile.word.reduce((errors,value,j) => errors + Number(value !== words[i][j]),0) <= 8);
    assert.ok(usable.length / words.length >= 0.9, `${usable.length} of ${words.length} recoverable`);
  }
});

test("a mixed exposure preserves independent rows from both frames", () => {
  const {data,size,H,profile,words} = fixture(2,4,800);
  const next = fixture(2,4,800,987654321);
  data.set(next.data.subarray(0,4*size*400));
  const result = read(data,size,size,H,profile);
  for (let i=0; i<words.length; i++) {
    assert.deepEqual(result[i].word,i<8 ? next.words[i] : words[i]);
  }
});

test("four-level pilots compensate for nonlinear luminance without chroma", () => {
  const {data,size,H,profile,words} = fixture(2,8,1001,4567,true);
  for (const gamma of [0.6,1,1.6,2.0]) {
    const exposure = data.slice();
    const lut = Uint8ClampedArray.from({length:256}, (_,v) => 10 + 235*(v/255)**gamma);
    const levels = new Set();
    for (let i=0; i<data.length; i+=4) {
      // Skip the pure white quiet area outside the optical field.
      if (data[i]===255) continue;
      if (data[i]!==data[i+1] || data[i]!==data[i+2]) assert.fail("Unexpected colour");
      levels.add(data[i]);
      exposure[i] = exposure[i+1] = exposure[i+2] = lut[data[i]];
    }
    assert.equal(levels.size,4);
    const result = read(exposure,size,size,H,profile);
    assert.deepEqual(result.map(t => t.word),words);
  }
});

test("gray pilot loss rejects an obscured packet without contaminating adjacent tiles", () => {
  const {data,size,H,profile,words} = fixture(2,5,1000,919,true);
  // Leave all the outer BBWW pilots intact but wash out the inner 22×22 cells.
  for (let y=423; y<577; y++) data.fill(255, (y*size+423)*4, (y*size+577)*4);
  const result = read(data,size,size,H,profile);
  assert.equal(result[12],null);
  for (let i=0; i<words.length; i++) if (i!==12) assert.deepEqual(result[i].word,words[i]);
});

test("gray deblurring adapts to measured pilot values", () => {
  // Exactly two pixels per cell, 1-3-1 kernel on both sensor axes.
  const {data,size,H,profile,words} = fixture(2,7,400,3232,true);
  for (const offset of [4,size*4]) {
    const src = data.slice();
    for (let i=offset; i<data.length-offset; i++) {
      data[i] = (src[i-offset]+3*src[i]+src[i+offset])/5;
    }
  }
  const result = read(data,size,size,H,profile);
  const corrected = result.filter((tile,i) => tile &&
    tile.word.reduce((errors,value,j) => errors + Number(value !== words[i][j]),0) <= 8);
  assert.ok(corrected.length >= words.length*0.95, `${corrected.length} packets in RS budget`);
});
