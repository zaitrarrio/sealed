/**
 * T5 waveform (Research Proposal §§5–7, Appendix C).
 *
 * Data cells are 4-level and gray-labeled, so a patch carries more bits than T4's one-bit cells while
 * neighboring levels stay one step apart. Four low-frequency Walsh–Hadamard tiles (the separable half of
 * BASIS_CODEBOOK) sit in the interior corners: they calibrate black and white after blur, and they are the
 * patterns Appendix C shows remain identifiable when a one-cell checkerboard has collapsed.
 * The receiver tries a Laplacian equalizer at two gains, corrects the dibit block with RS(105, 71), and keeps the CRC that passes.
 */
import { ReedSolomon } from "../fec/index";
import { crc16CcittFalse } from "./header";
import { PATCH_CELLS, PATCH_HEADER_BYTES, type PatchPacket, type PatchType } from "./patch-modem";

/** Fountain symbol size. 64 / 48 = 1.333, above the 20% gap versus T4's 48-byte symbols. Multiple of 8 for RaptorQ. */
export const LEARNED_PAYLOAD_BYTES = 64;

/** Header + padded payload slot + CRC. Short payloads are zero-padded to the slot before the CRC. */
const RS_K = PATCH_HEADER_BYTES + LEARNED_PAYLOAD_BYTES + 2;
/** One dibit per data cell. 420 cells / 4 = 105 coded bytes, so RS can correct 17 byte errors. */
const RS_N = 105;
const RS = new ReedSolomon(RS_N, RS_K);

/** Laplacian gains. 0 is exact on a sharp frame; 0.35 restores 4-level decisions at about half a cell of blur. */
export const EQUALIZER_GAINS = [0, 0.35] as const;

/** Experiment A blur sweep the predicted-throughput comparison is scored on. */
export const PREDICTED_BLUR_SIGMAS = [0.2, 0.5, 0.8, 1.2, 1.5] as const;

/** Gray labeling: adjacent dibits differ by one level, so a one-step slice error flips one bit. */
const LEVEL_OF_DIBIT = [0, 1, 3, 2] as const;
const DIBIT_OF_LEVEL = [0, 1, 3, 2] as const;

/**
 * Low-frequency 4×4 tiles. Indices 0, 2, 8 and 15 of BASIS_CODEBOOK:
 * horizontal half, vertical half, two-cell stripes, center row.
 */
const TEMPLATES: readonly (readonly number[])[] = [
  [1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0],
  [1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0],
  [1, 1, 1, 1, 0, 0, 0, 0, 1, 1, 1, 1, 0, 0, 0, 0],
  [0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0],
];

const SIDE = PATCH_CELLS;
const INTERIOR = SIDE - 2;

interface Cell {
  ix: number;
  iy: number;
}

let dataCellsCache: Cell[] | null = null;

function isTemplateCell(ix: number, iy: number): boolean {
  const onX = (ix >= 1 && ix <= 4) || (ix >= 19 && ix <= 22);
  const onY = (iy >= 1 && iy <= 4) || (iy >= 19 && iy <= 22);
  return onX && onY;
}

/** Interior cells that carry dibits, prime-step 13 so a glare spot does not take consecutive bits. */
export function learnedDataCells(): readonly Cell[] {
  if (dataCellsCache) return dataCellsCache;
  const raster: Cell[] = [];
  for (let iy = 1; iy <= INTERIOR; iy++) {
    for (let ix = 1; ix <= INTERIOR; ix++) {
      if (!isTemplateCell(ix, iy)) raster.push({ ix, iy });
    }
  }
  const n = raster.length;
  const order: Cell[] = [];
  for (let s = 0; s < n; s++) order.push(raster[(s * 13) % n] as Cell);
  dataCellsCache = order;
  return order;
}

function paintTemplates(levels: Uint8Array): void {
  const origins = [
    [1, 1],
    [19, 1],
    [1, 19],
    [19, 19],
  ] as const;
  for (let t = 0; t < TEMPLATES.length; t++) {
    const origin = origins[t] as readonly [number, number];
    const pattern = TEMPLATES[t] as readonly number[];
    for (let k = 0; k < 16; k++) {
      const x = origin[0] + (k % 4);
      const y = origin[1] + Math.floor(k / 4);
      levels[y * SIDE + x] = pattern[k] === 1 ? 3 : 0;
    }
  }
}

/** Levels 0..3, one per cell of a 24×24 patch. */
export function encodeLearnedLevels(packet: PatchPacket): Uint8Array {
  if (packet.payload.length < 1 || packet.payload.length > LEARNED_PAYLOAD_BYTES) {
    throw new RangeError(`learned payload must be 1..${LEARNED_PAYLOAD_BYTES} bytes`);
  }
  const levels = new Uint8Array(SIDE * SIDE);
  paintTemplates(levels);

  const body = new Uint8Array(RS_K);
  const typeCode = packet.type === "descriptor" ? 1 : packet.type === "end" ? 2 : 0;
  body[0] = ((packet.epoch & 0x03) << 6) | ((typeCode & 0x03) << 4) | (packet.patchId & 0x0f);
  body[1] = packet.sbn & 0xff;
  body[2] = (packet.esi >> 8) & 0xff;
  body[3] = packet.esi & 0xff;
  body[4] = packet.payload.length & 0xff;
  body.set(packet.payload, PATCH_HEADER_BYTES);
  const crc = crc16CcittFalse(body.subarray(0, PATCH_HEADER_BYTES), body.subarray(PATCH_HEADER_BYTES, PATCH_HEADER_BYTES + LEARNED_PAYLOAD_BYTES));
  body[RS_K - 2] = (crc >> 8) & 0xff;
  body[RS_K - 1] = crc & 0xff;
  const coded = RS.encode(body);

  const cells = learnedDataCells();
  if (cells.length !== RS_N * 4) throw new Error("learned data-cell count does not match the Reed-Solomon block");
  let sym = 0;
  for (let i = 0; i < coded.length; i++) {
    const b = coded[i] as number;
    for (let shift = 6; shift >= 0; shift -= 2) {
      const cell = cells[sym++];
      if (!cell) throw new Error("learned patch ran out of data cells");
      levels[cell.iy * SIDE + cell.ix] = LEVEL_OF_DIBIT[(b >> shift) & 0x03] as number;
    }
  }
  return levels;
}

export interface LearnedCellDecode {
  packet: PatchPacket | null;
  llrs: Float64Array;
  bits: Uint8Array;
  erasure: boolean;
  crcPassed: boolean;
  reliability: number;
}

function sharpen(src: ArrayLike<number>, gain: number): Float64Array {
  const out = new Float64Array(src.length);
  for (let i = 0; i < src.length; i++) out[i] = src[i] as number;
  if (gain === 0) return out;
  for (let y = 1; y < SIDE - 1; y++) {
    for (let x = 1; x < SIDE - 1; x++) {
      const c = src[y * SIDE + x] as number;
      const lap = 4 * c - (src[y * SIDE + x - 1] as number) - (src[y * SIDE + x + 1] as number) - (src[(y - 1) * SIDE + x] as number) - (src[(y + 1) * SIDE + x] as number);
      out[y * SIDE + x] = c + gain * lap;
    }
  }
  return out;
}

function calibrate(obs: ArrayLike<number>): { lo: number; hi: number } | null {
  let lo = 0;
  let hi = 0;
  let loN = 0;
  let hiN = 0;
  const origins = [
    [1, 1],
    [19, 1],
    [1, 19],
    [19, 19],
  ] as const;
  for (let t = 0; t < TEMPLATES.length; t++) {
    const origin = origins[t] as readonly [number, number];
    const pattern = TEMPLATES[t] as readonly number[];
    for (let k = 0; k < 16; k++) {
      const x = origin[0] + (k % 4);
      const y = origin[1] + Math.floor(k / 4);
      const v = obs[y * SIDE + x] as number;
      if (!Number.isFinite(v)) continue;
      if (pattern[k] === 1) {
        hi += v;
        hiN++;
      } else {
        lo += v;
        loN++;
      }
    }
  }
  if (loN < 8 || hiN < 8) return null;
  return { lo: lo / loN, hi: hi / hiN };
}

function tryGain(observed: ArrayLike<number>, patchId: number, gain: number): LearnedCellDecode {
  const fail = (erasure: boolean, reliability: number): LearnedCellDecode => ({
    packet: null,
    llrs: new Float64Array(0),
    bits: new Uint8Array(0),
    erasure,
    crcPassed: false,
    reliability,
  });
  const plane = sharpen(observed, gain);
  const cal = calibrate(plane);
  if (!cal) return fail(true, 0);
  const span = cal.hi - cal.lo;
  const reliability = Math.max(0, Math.min(1, span));
  if (span < 0.08) return fail(true, reliability);

  const cells = learnedDataCells();
  const coded = new Uint8Array(RS_N);
  const llrList: number[] = [];
  const bitList: number[] = [];
  let sym = 0;
  for (let i = 0; i < RS_N; i++) {
    let byte = 0;
    for (let shift = 6; shift >= 0; shift -= 2) {
      const cell = cells[sym++] as Cell;
      const v = plane[cell.iy * SIDE + cell.ix] as number;
      const norm = (v - cal.lo) / span;
      const scaled = Math.max(0, Math.min(3, norm * 3));
      const level = Math.max(0, Math.min(3, Math.round(scaled)));
      const dibit = DIBIT_OF_LEVEL[level] as number;
      byte |= dibit << shift;
      const mag = Math.max(0.25, (0.5 - Math.abs(scaled - level)) * 8);
      bitList.push((dibit >> 1) & 1, dibit & 1);
      const sign1 = (dibit & 2) !== 0 ? 1 : -1;
      const sign0 = (dibit & 1) !== 0 ? 1 : -1;
      llrList.push(sign1 * mag, sign0 * mag);
    }
    coded[i] = byte;
  }

  const body = RS.decode(coded);
  if (!body) return fail(false, reliability);
  const len = body[4] as number;
  if (len < 1 || len > LEARNED_PAYLOAD_BYTES) return fail(false, reliability);
  const header0 = body[0] as number;
  const epoch = (header0 >> 6) & 0x03;
  const typeCode = (header0 >> 4) & 0x03;
  const decodedPatchId = header0 & 0x0f;
  const type: PatchType = typeCode === 1 ? "descriptor" : typeCode === 2 ? "end" : "data";
  const sbn = body[1] as number;
  const esi = ((body[2] as number) << 8) | (body[3] as number);
  if (decodedPatchId !== patchId) return fail(false, reliability);

  const header = body.subarray(0, PATCH_HEADER_BYTES);
  const slot = body.subarray(PATCH_HEADER_BYTES, PATCH_HEADER_BYTES + LEARNED_PAYLOAD_BYTES);
  const receivedCrc = ((body[RS_K - 2] as number) << 8) | (body[RS_K - 1] as number);
  if (receivedCrc !== crc16CcittFalse(header, slot)) return fail(false, reliability);

  return {
    packet: {
      epoch,
      type,
      patchId,
      sbn,
      esi,
      payload: Uint8Array.from(slot.subarray(0, len)),
    },
    llrs: Float64Array.from(llrList),
    bits: Uint8Array.from(bitList),
    erasure: false,
    crcPassed: true,
    reliability,
  };
}

/** Decode one sampled 24×24 patch. `observed[y * 24 + x]` is linear luma. */
export function decodeLearnedCell(observed: ArrayLike<number>, patchId: number, gains: readonly number[] = EQUALIZER_GAINS): LearnedCellDecode {
  let last: LearnedCellDecode | null = null;
  for (const gain of gains) {
    const got = tryGain(observed, patchId, gain);
    if (got.crcPassed) return got;
    last = got;
  }
  return last ?? { packet: null, llrs: new Float64Array(0), bits: new Uint8Array(0), erasure: true, crcPassed: false, reliability: 0 };
}

function mulberry(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function normal(rand: () => number): number {
  let u = 0;
  while (u < 1e-12) u = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
}

function blurLevels(grid: Float64Array, sigma: number): Float64Array {
  if (sigma < 0.05) return Float64Array.from(grid);
  const r = Math.max(1, Math.ceil(3 * sigma));
  const k: number[] = [];
  let sum = 0;
  for (let i = -r; i <= r; i++) {
    const w = Math.exp(-0.5 * (i / sigma) ** 2);
    k.push(w);
    sum += w;
  }
  for (let i = 0; i < k.length; i++) k[i] = (k[i] as number) / sum;
  const tmp = new Float64Array(grid.length);
  const out = new Float64Array(grid.length);
  for (let y = 0; y < SIDE; y++) {
    for (let x = 0; x < SIDE; x++) {
      let a = 0;
      for (let i = 0; i < k.length; i++) {
        const xx = Math.min(SIDE - 1, Math.max(0, x + i - r));
        a += (grid[y * SIDE + xx] as number) * (k[i] as number);
      }
      tmp[y * SIDE + x] = a;
    }
  }
  for (let y = 0; y < SIDE; y++) {
    for (let x = 0; x < SIDE; x++) {
      let a = 0;
      for (let i = 0; i < k.length; i++) {
        const yy = Math.min(SIDE - 1, Math.max(0, y + i - r));
        a += (tmp[yy * SIDE + x] as number) * (k[i] as number);
      }
      out[y * SIDE + x] = a;
    }
  }
  return out;
}

/** Cell-domain channel used for the predicted-rate comparison: Gaussian blur in cells, ambient, read and shot noise. */
export function applyCellChannel(levels01: Float64Array, sigma: number, seed: number): Float64Array {
  const rand = mulberry(seed);
  const blurred = blurLevels(levels01, sigma);
  const out = new Float64Array(blurred.length);
  for (let i = 0; i < out.length; i++) {
    let v = 0.96 * (blurred[i] as number) + 0.05;
    v += 0.015 * Math.sqrt(Math.max(v, 0)) * normal(rand) + (3 / 255) * normal(rand);
    out[i] = Math.max(0, Math.min(1.2, v));
  }
  return out;
}

function t4Packet(seed: number): { levels: Float64Array; payload: Uint8Array } {
  const rand = mulberry(seed ^ 0x74);
  const payload = new Uint8Array(48);
  for (let i = 0; i < payload.length; i++) payload[i] = Math.floor(rand() * 256);
  const header = new Uint8Array(PATCH_HEADER_BYTES);
  header[0] = 0x00;
  header[1] = 0;
  header[2] = 0;
  header[3] = 0;
  header[4] = 48;
  const crc = crc16CcittFalse(header, payload);
  const raw = new Uint8Array(PATCH_HEADER_BYTES + 48 + 2);
  raw.set(header, 0);
  raw.set(payload, PATCH_HEADER_BYTES);
  raw[PATCH_HEADER_BYTES + 48] = (crc >> 8) & 0xff;
  raw[PATCH_HEADER_BYTES + 48 + 1] = crc & 0xff;
  const levels = new Float64Array(SIDE * SIDE);
  let bit = 0;
  for (let i = 0; i < raw.length; i++) {
    const b = raw[i] as number;
    for (let s = 7; s >= 0; s--) {
      const ix = 1 + (bit % INTERIOR);
      const iy = 1 + Math.floor(bit / INTERIOR);
      levels[iy * SIDE + ix] = (b >> s) & 1;
      bit++;
    }
  }
  for (let x = 0; x < SIDE; x++) {
    levels[x] = x % 2 === 0 ? 1 : 0;
    levels[(SIDE - 1) * SIDE + x] = x % 2 === 1 ? 1 : 0;
  }
  return { levels, payload };
}

function t4Decodes(observed: Float64Array, payload: Uint8Array): boolean {
  let lo = 0;
  let hi = 0;
  let loN = 0;
  let hiN = 0;
  for (let x = 0; x < SIDE; x++) {
    const top = observed[x] as number;
    const bot = observed[(SIDE - 1) * SIDE + x] as number;
    if (x % 2 === 0) {
      hi += top;
      hiN++;
      lo += bot;
      loN++;
    } else {
      lo += top;
      loN++;
      hi += bot;
      hiN++;
    }
  }
  if (loN < 4 || hiN < 4) return false;
  const thr = (lo / loN + hi / hiN) / 2;
  const raw = new Uint8Array(PATCH_HEADER_BYTES + 48 + 2);
  let bit = 0;
  for (let i = 0; i < raw.length; i++) {
    let byte = 0;
    for (let s = 7; s >= 0; s--) {
      const ix = 1 + (bit % INTERIOR);
      const iy = 1 + Math.floor(bit / INTERIOR);
      if ((observed[iy * SIDE + ix] as number) > thr) byte |= 1 << s;
      bit++;
    }
    raw[i] = byte;
  }
  const header = raw.subarray(0, PATCH_HEADER_BYTES);
  const got = raw.subarray(PATCH_HEADER_BYTES, PATCH_HEADER_BYTES + 48);
  const receivedCrc = ((raw[PATCH_HEADER_BYTES + 48] as number) << 8) | (raw[PATCH_HEADER_BYTES + 49] as number);
  if (receivedCrc !== crc16CcittFalse(header, got)) return false;
  for (let i = 0; i < payload.length; i++) if (got[i] !== payload[i]) return false;
  return true;
}

/**
 * Recovered payload bytes of one patch after the cell-domain channel.
 * T4 is the 48-byte hard-threshold patch. T5 is the 4-level equalized patch.
 */
export function predictedRecoveredBytes(mode: "t4" | "t5", sigma: number, seed: number): number {
  if (mode === "t4") {
    const pkt = t4Packet(seed);
    const observed = applyCellChannel(pkt.levels, sigma, seed ^ 0x51);
    return t4Decodes(observed, pkt.payload) ? 48 : 0;
  }
  const rand = mulberry(seed ^ 0x75);
  const payload = new Uint8Array(LEARNED_PAYLOAD_BYTES);
  for (let i = 0; i < payload.length; i++) payload[i] = Math.floor(rand() * 256);
  const levels = encodeLearnedLevels({ epoch: 0, type: "data", patchId: 3, sbn: 1, esi: 2, payload });
  const linear = new Float64Array(levels.length);
  for (let i = 0; i < levels.length; i++) linear[i] = (levels[i] as number) / 3;
  const observed = applyCellChannel(linear, sigma, seed ^ 0x51);
  const got = decodeLearnedCell(observed, 3);
  return got.crcPassed && got.packet ? got.packet.payload.length : 0;
}
