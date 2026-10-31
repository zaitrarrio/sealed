/**
 * Research-proposal hypotheses for the T5 waveform, scored on the cell-domain channel
 * (Gaussian blur in cells, ambient, read and shot noise) and on the analytic identities in identifiability.ts.
 */
import { describe, expect, it } from "vitest";
import { BASIS_CODEBOOK } from "../../src/facet/learned-encoder";
import {
  LEARNED_PAYLOAD_BYTES,
  PREDICTED_BLUR_SIGMAS,
  decodeLearnedCell,
  encodeLearnedLevels,
  predictedRecoveredBytes,
} from "../../src/facet/learned-waveform";
import {
  calculateGmi,
  certificationSampleSize,
  evaluateRateLedger,
  exactLowerConfidenceBound,
  fanoMutualInformationBound,
  twoCellCodebookSeparations,
  twoCellSeparationSquared,
} from "../../src/facet/identifiability";

describe("T5 research hypotheses", () => {
  it("Appendix C: opposite neighbors become indistinguishable at blur mixing 1/2, and a restricted pair does not", () => {
    expect(twoCellSeparationSquared(0.5, 0.1)).toBe(0);
    const collapsed = twoCellCodebookSeparations(0.5, [
      [0, 0],
      [0, 1],
      [1, 0],
      [1, 1],
    ]);
    expect(collapsed.minDistance).toBe(0);
    const restricted = twoCellCodebookSeparations(0.5, [
      [0, 0],
      [1, 1],
    ]);
    expect(restricted.minDistance).toBeGreaterThan(1);
  });

  it("uses the low-frequency Walsh tiles from the codebook, not the checkerboard", () => {
    expect(Array.from(BASIS_CODEBOOK[0] as Uint8Array)).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(Array.from(BASIS_CODEBOOK[9] as Uint8Array)).toEqual([1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0]);
  });

  it("Eq 5: a clean 4-level packet produces LLRs whose GMI is near 1", () => {
    const payload = new Uint8Array(LEARNED_PAYLOAD_BYTES);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 17 + 3) & 0xff;
    const levels = encodeLearnedLevels({ epoch: 1, type: "data", patchId: 4, sbn: 0, esi: 9, payload });
    const observed = new Float64Array(levels.length);
    for (let i = 0; i < levels.length; i++) observed[i] = (levels[i] as number) / 3;
    const got = decodeLearnedCell(observed, 4, [0]);
    expect(got.crcPassed).toBe(true);
    expect(got.packet?.payload).toEqual(payload);
    const { gmi } = calculateGmi(got.bits, got.llrs);
    expect(gmi).toBeGreaterThan(0.95);
  });

  it("Eq 4 and Eq 12: Fano bound and the 59-trial certification identity", () => {
    expect(fanoMutualInformationBound(100, 0.01)).toBeGreaterThan(98);
    expect(certificationSampleSize(0.05, 0.95)).toBe(59);
    expect(exactLowerConfidenceBound(59, 59, 0.05)).toBeGreaterThan(0.95);
  });

  it("Eq 11: the 448×800 reference field still certifies 11.51 Mbps inside 120s", () => {
    const ledger = evaluateRateLedger({
      fEpoch: 60,
      nTile: 448,
      bTile: 800,
      rInner: 0.8,
      etaOuter: 0.95,
      etaUsable: 0.8 * 0.88,
      setupSeconds: 10,
      targetPayloadBytes: 134217728,
    });
    expect(ledger.netRateMbps).toBeCloseTo(11.51, 1);
    expect(ledger.deadlineMet).toBe(true);
  });

  it("predicted patch goodput on the Experiment A blur sweep exceeds T4 by at least 20%", () => {
    let t4 = 0;
    let t5 = 0;
    const trials = 4;
    for (const sigma of PREDICTED_BLUR_SIGMAS) {
      for (let trial = 0; trial < trials; trial++) {
        const seed = 1000 + trial * 17 + Math.round(sigma * 100);
        t4 += predictedRecoveredBytes("t4", sigma, seed);
        t5 += predictedRecoveredBytes("t5", sigma, seed);
      }
    }
    expect(t4).toBeGreaterThan(0);
    expect(t5 / t4).toBeGreaterThanOrEqual(1.2);
  });
});
