/**
 * Self-test benchmark loopback runner: runs the self-test matrix in Node with the WASM native decoder
 * (the same Rust crate the phone ships), so the engine is exercised end to end — record generated
 * frames, decode the recording natively, report — without a phone or a browser.
 *
 *   pnpm bench:selftest [--tiers 0,1,2,3,4,5] [--payload 262144] [--dual] [--apriltag] [--lda]
 *     [--cap-mb 120] [--decoder native|js] [--seed 7] [--json] [--out results.json]
 *
 * Clean recorded frames: a ceiling measurement, not a camera measurement (see selftest.ts).
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  DEFAULT_SELFTEST_CONFIG,
  RECORD_CAP_BYTES_WEB,
  formatSelfTestReport,
  loadNativeDecoder,
  runSelfTest,
  type SelfTestConfig,
  type Tier,
} from "../src/index";

const WASM_PATH = resolve("wasm/sealed_facet.wasm");

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? (process.argv[i + 1] as string) : fallback;
}
const hasFlag = (name: string): boolean => process.argv.includes(`--${name}`);

async function main(): Promise<void> {
  const config: SelfTestConfig = {
    ...DEFAULT_SELFTEST_CONFIG,
    tiers: arg("tiers", "0,1,2,3,4,5").split(",").map((s) => Number(s.trim()) as Tier),
    payloadBytes: Number(arg("payload", String(DEFAULT_SELFTEST_CONFIG.payloadBytes))),
    dual: hasFlag("dual"),
    apriltag: hasFlag("apriltag"),
    lda: hasFlag("lda"),
    seed: Number(arg("seed", "7")),
  };
  const capBytes = Math.round(Number(arg("cap-mb", "0")) * 1024 * 1024) || RECORD_CAP_BYTES_WEB;
  const decoderKind = arg("decoder", "native");

  let makeNative: (() => ReturnType<Awaited<ReturnType<typeof loadNativeDecoder>>["create"]> | null) | undefined;
  if (decoderKind === "native") {
    if (!existsSync(WASM_PATH)) {
      throw new Error(`native decoder requested but ${WASM_PATH} is missing — run "pnpm build" (tools/build-facet-wasm.sh) first`);
    }
    const factory = await loadNativeDecoder(readFileSync(WASM_PATH));
    makeNative = () => factory.create([1, 2, 3, 4]);
  }

  const report = await runSelfTest(config, {
    recordCapBytes: capBytes,
    ...(makeNative ? { makeNative } : {}),
    device: `node loopback (${decoderKind} decoder, ${(capBytes / (1024 * 1024)).toFixed(0)} MB cap)`,
    onProgress: (p) => {
      if (p.phase === "done" && p.result) {
        process.stderr.write(`[${p.testIndex + 1}/${p.totalTests}] ${p.test.label}: ${p.result.outcome}\n`);
      }
    },
  });

  if (hasFlag("json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatSelfTestReport(report));
  }
  const outFile = arg("out", "");
  if (outFile) {
    writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    process.stderr.write(`Results written to ${outFile}\n`);
  }
  if (report.summary.failed > 0) process.exitCode = 1;
}

void main();
