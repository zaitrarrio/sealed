import { ReedSolomon } from "./rs.js";

export const PAYLOAD = 80;
export const MAX_FILE = 128 * 1024 * 1024;
export const MAX_WIRE = MAX_FILE + 2 + 1024 + 12 + 16;
export const PROFILES = [
  [2, 1, 6], [4, 1, 12], [6, 1, 15], [6, 2, 15], [6, 3, 15],
  [8, 2, 20], [8, 3, 20], [10, 3, 20], [12, 3, 24], [16, 3, 30], [20, 3, 30], [24, 3, 30],
  [8, 1, 20], [10, 1, 20], [12, 1, 24], [16, 1, 30], [20, 1, 30], [24, 1, 30],
  [4, 1, 20], [8, 1, 30],
].map(([grid, bits, fps]) => ({
  grid, bits, fps, name: ["", "Mono", "Quad", "RGB"][bits] + " " + grid + "×" + grid,
}));

for (const [grid, fps] of [[4,12],[6,15],[8,20],[10,20],[12,24],[16,30]]) {
  PROFILES.push({bits:2, gray:true, grid, fps, name:"Gray " + grid + "×" + grid});
}

const rs = new ReedSolomon(112, 96);
const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
  for (let k = 0; k < 8; k++) i = (i >>> 1) ^ (i & 1 ? 0xedb88320 : 0);
  return i;
});
function crc(data) {
  let c = -1;
  for (let i = 0; i < 92; i++) c = (c >>> 8) ^ crcTable[(c ^ data[i]) & 255];
  return (c ^ -1) >>> 0;
}

// Eighty useful bytes survive any density change. Only optical packets carry
// transfer length, ciphertext and file metadata. All integers are big endian.
export function encode(run, id, totalLength, payload) {
  const data = new Uint8Array(96);
  const view = new DataView(data.buffer);
  view.setUint32(0, run);
  view.setUint32(4, id);
  view.setUint32(8, totalLength);
  data.set(payload, 12);
  view.setUint32(92, crc(data));
  return rs.encode(data);
}

function parse(data, run) {
  if (!data) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (view.getUint32(0) !== run || view.getUint32(92) !== crc(data)) return null;
  const id = view.getUint32(4), totalLength = view.getUint32(8);
  if (totalLength > MAX_WIRE || id * PAYLOAD >= totalLength) return null;
  return { id, totalLength, payload: data.subarray(12, 92) };
}
export function decode(tile, run) {
  if (!tile) return null;
  // Fast path skips 16 syndrome evaluations on a clean packet.
  return parse(tile.word, run) || parse(rs.decode(tile.word), run)
    || (tile.erasures?.length ? parse(rs.decode(tile.word, tile.erasures), run) : null);
}

export function probeBytes(run, id) {
  let x = (Math.imul(id + 1, 0x9e3779b1) ^ run) || 1;
  const bytes = new Uint8Array(PAYLOAD);
  for (let i = 0; i < PAYLOAD; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    bytes[i] = x;
  }
  return bytes;
}

// Selective repeat. A packet becomes eligible for repair after a measured delay,
// regardless of the current grid size. Keep a bounded queue even with no ACKs.
export class Sender {
  constructor(run, bytes) {
    this.run = run;
    this.bytes = bytes;
    this.count = Math.ceil(bytes.length / PAYLOAD);
    this.frame = this.next = this.delivered = 0;
    this.flight = new Map();
    this.retryMs = 1100;
  }
  acknowledge(ids, now = performance.now()) {
    // Only sample the oldest unambiguous RTT in each ACK batch. A reply to
    // a retransmission cannot identify which display update the camera saw.
    let delay = 0;
    for (const id of ids) {
      const p = this.flight.get(id);
      if (p && !p.retry) delay = Math.max(delay, now - p.ts);
      if (this.flight.delete(id))
        this.delivered += Math.min(PAYLOAD, this.bytes.length - PAYLOAD * id);
    }
    if (delay > 0) {
      this.rtt = this.rtt === undefined ? delay : 0.875 * this.rtt + 0.125 * delay;
      this.retryMs = Math.min(2500, Math.max(300, 1.4 * this.rtt + 80));
    }
  }
  words(profile, now = performance.now()) {
    if (this.delivered === this.bytes.length) return null;
    const slots = profile.grid ** 2;
    const words = new Array(slots);
    // Shuffle repeated positions over both axes, including at the tail.
    // A simple frame modulo aliases retry periods that divide the grid.
    const offset = Math.floor((Math.imul(++this.frame, 0x9e3779b1) >>> 0) * slots / 4294967296);
    // Keep an iterator per frame, not per packet. Map insertion order is
    // transmission order, including rescheduled repairs.
    const pending = this.flight.entries();
    let head = pending.next().value;
    for (let i = 0; i < slots; i++) {
      let packet;
      if (this.next < this.count && this.flight.size < 24576 &&
          (!head || now - head[1].ts < this.retryMs)) {
        const id = this.next++;
        const bytes = this.bytes.subarray(id * PAYLOAD, (id + 1) * PAYLOAD);
        packet = { id, word: encode(this.run, id, this.bytes.length, bytes) };
      } else {
        if (!head) head = this.flight.entries().next().value;
        packet = head[1];
        packet.retry = true;
        this.flight.delete(packet.id);
        head = pending.next().value;
      }
      packet.ts = now;
      this.flight.set(packet.id, packet);
      words[(i + offset) % slots] = packet.word;
    }
    return words;
  }
}

export class Receiver {
  constructor() {
    this.unique = 0;
  }
  add({ id, totalLength, payload }) {
    if (totalLength < 30 || totalLength > MAX_WIRE || id * PAYLOAD >= totalLength) return false;
    if (!this.bytes) {
      this.bytes = new Uint8Array(totalLength);
      this.seen = new Uint8Array(Math.ceil(totalLength / PAYLOAD));
    }
    if (totalLength !== this.bytes.length || this.seen[id]) return false;
    this.seen[id] = 1;
    const offset = id * PAYLOAD;
    this.bytes.set(payload.subarray(0, Math.min(PAYLOAD, totalLength - offset)), offset);
    this.unique++;
    return true;
  }
  get complete() { return !!this.seen && this.unique === this.seen.length; }
}

const encoder = new TextEncoder();
const algorithm = (iv, run) => ({
  name: "AES-GCM", iv, additionalData: encoder.encode("sealed-optical-lab/v1/" + run),
});

export async function seal(key, run, file) {
  const name = encoder.encode(file.name);
  if (name.length > 1024 || file.size > MAX_FILE) throw Error("Choose a file up to 128 MiB with a shorter name.");
  const plain = new Uint8Array(2 + name.length + file.size);
  new DataView(plain.buffer).setUint16(0, name.length);
  plain.set(name, 2);
  plain.set(new Uint8Array(await file.arrayBuffer()), 2 + name.length);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(algorithm(iv, run), key, plain);
  const wire = new Uint8Array(12 + encrypted.byteLength);
  wire.set(iv);
  wire.set(new Uint8Array(encrypted), 12);
  return wire;
}

export async function openFile(key, run, bytes) {
  const plain = await crypto.subtle.decrypt(algorithm(bytes.subarray(0, 12), run), key, bytes.subarray(12));
  const n = new DataView(plain).getUint16(0);
  if (n > 1024 || n + 2 > plain.byteLength) throw Error("Invalid name");
  const name = new TextDecoder().decode(new Uint8Array(plain, 2, n))
    .replace(/[\u0000-\u001f\\/\u202a-\u202e\u2066-\u2069]/g, "_");
  return new File([new Uint8Array(plain, n + 2)], name || "received.bin", {type:"application/octet-stream"});
}
