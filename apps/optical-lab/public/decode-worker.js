import { createTracker, ringLevels } from "./mono-geometry.js";
import { read } from "./tiles.js";
import { decode, PROFILES, probeBytes, MAX_WIRE } from "./protocol.js";

const locate = createTracker();
let canvas, ctx;
self.onmessage = ({data}) => {
  const { bitmap, pixels, width, height, run, epoch, profile, phase } = data;
  const start = performance.now();
  try {
    let rgba = pixels;
    if (bitmap) {
      if (!canvas || canvas.width !== width || canvas.height !== height) {
        canvas = new OffscreenCanvas(width, height);
        ctx = canvas.getContext("2d", {alpha:false, willReadFrequently:true});
      }
      ctx.drawImage(bitmap, 0, 0, width, height);
      rgba = ctx.getImageData(0, 0, width, height).data;
    }
    const diagnostic = {};
    const H = locate(rgba, width, height, diagnostic);
    const packets = [];
    let washed = 0;
    if (H && phase !== "align") {
      // The probe epoch is also in the light. A stale display update must
      // not inflate a new setting's score, even with identical geometry.
      const tag = phase === "probe" ? (run ^ epoch) >>> 0 : run;
      for (const tile of read(rgba, width, height, H, PROFILES[profile])) {
        if (!tile) { washed++; continue; }
        const packet = decode(tile, tag);
        if (!packet) continue;
        if (phase === "probe") {
          if (packet.totalLength !== MAX_WIRE) continue;
          const reference = probeBytes(tag, packet.id);
          if (!packet.payload.every((v,i) => v === reference[i])) continue;
          packets.push({ id: packet.id });
        } else packets.push(packet);
      }
    }
    const levels = H && data.meter ? ringLevels(H,rgba,width,height) : null;
    postMessage({ run, epoch, levels, H:diagnostic.relaxed && !packets.length ? null : H, rings:diagnostic.rings, width, height, washed, packets, us: Math.round((performance.now() - start)*1000) });
  } catch {
    postMessage({ error: true, bitmap: !!bitmap });
  } finally {
    bitmap?.close();
  }
};
