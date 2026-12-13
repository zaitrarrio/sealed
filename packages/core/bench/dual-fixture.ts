/**
 * Dual-code parity fixtures for the native grid decoder (Phase 2): a calibration pair and a data pair of
 * T1 frames, composed side by side exactly as a dual-code sender shows them, so the Rust test can prove both
 * codes decode in a single push.
 *
 *   pnpm fixtures:dual [outDir]      default crates/sealed-facet/fixtures (git-ignored)
 *
 * Writes dual-t1-cal.json/.rgba and dual-t1-data.json/.rgba. Each .json names its capture file and carries the
 * truth headers (base64) of the two frames in the pair, in left/right order, plus the stream id. The data pair
 * is the first data pair after the preamble, so its two frames carry disjoint (SBN, ESI) of one stream.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { FacetSender, composeDual, type Tier } from "../src/index";
import { Rng } from "../test/facet/channel";

const outDir = process.argv[2] ?? resolve(process.cwd(), "../../crates/sealed-facet/fixtures");
mkdirSync(outDir, { recursive: true });

const b64 = (a: Uint8Array) => Buffer.from(a).toString("base64");
const tier = 1 as Tier;
const rng = new Rng(31);
const envelope = rng.bytes(64 * 1024);
const sender = new FacetSender({ envelope, tier, descriptor: { cek: rng.bytes(32) } });

type InternalFrame = { header: Uint8Array; payload: Uint8Array; sbn: number; esi: number; streamId: Uint8Array };
const internals = (seq: number): InternalFrame => {
  const frames = (sender as unknown as { frames: Map<number, InternalFrame> }).frames;
  const f = frames.get(seq);
  if (!f) throw new Error(`no internal frame for sequence ${seq}`);
  return f;
};

function writePair(name: string, pair: readonly [{ sequence: number }, { sequence: number }]): void {
  const [a, b] = pair;
  const ia = internals(a.sequence);
  const ib = internals(b.sequence);
  // 500 px per code: the size the JS path sees after its 1024 px capture cap. Full 1000 px renders hit a
  // pre-existing detector scale limit (clean renders >= ~1400 px return 0 sets even for a single code).
  const img = composeDual(sender.render(a, 500), sender.render(b, 500), "x");
  const rgba = Buffer.from(img.data.buffer, img.data.byteOffset, img.data.byteLength);
  writeFileSync(join(outDir, `${name}.rgba`), rgba);
  writeFileSync(
    join(outDir, `${name}.json`),
    JSON.stringify(
      {
        capture: { width: img.width, height: img.height, file: `${name}.rgba` },
        truth: {
          headers: [b64(ia.header), b64(ib.header)],
          streamId: b64(ia.streamId),
          sbnEsi: [
            [ia.sbn, ia.esi],
            [ib.sbn, ib.esi],
          ],
        },
      },
      null,
      2,
    ),
  );
  console.log(`${name}: ${img.width}x${img.height}, headers ${ia.sbn}/${ia.esi} + ${ib.sbn}/${ib.esi}`);
}

const cal = sender.nextDual();
writePair("dual-t1-cal", cal);
for (let i = 0; i < 5; i++) sender.nextDual(); // past the rest of the preamble (descriptor frames)
const data = sender.nextDual();
writePair("dual-t1-data", data);
