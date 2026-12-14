/**
 * Send-protocol matrix, calibration ranking, and a rehearsal of that ranking.
 *
 * The rehearsal films every matrix configuration under several lights and phone poses, ranks
 * them, then sends a payload through an erasure channel with the same condition. The protocol
 * the calibration picked should finish, and it should beat the fastest-on-paper encoding when
 * that encoding does not survive the room.
 */
import { describe, expect, it } from "vitest";
import {
  CALIBRATION_CONDITIONS,
  CALIBRATION_DURATION_MS,
  TIERS,
  applyReceiverFeedback,
  calibrationSchedule,
  cycleSendProtocol,
  defaultSendProtocol,
  observeCalibration,
  rankFromObservations,
  resolveSendProtocol,
  sendProtocolById,
  sendProtocolMatrix,
  simulateTransfer,
  type CalibrationCondition,
  type SendProtocol,
} from "../../src/index";

const PAYLOAD = 256 * 1024;

function condition(id: string): CalibrationCondition {
  const found = CALIBRATION_CONDITIONS.find((c) => c.id === id);
  if (!found) throw new Error(`missing condition ${id}`);
  return found;
}

function topProtocol(id: string): SendProtocol {
  const { ranking, usable } = rankFromObservations(observeCalibration(condition(id)), 1);
  expect(usable, id).toBe(true);
  const protocol = sendProtocolById(ranking.order[0]?.id ?? "");
  if (!protocol) throw new Error(`${id} ranked an unknown protocol`);
  return protocol;
}

describe("send protocol matrix", () => {
  it("has one row per tier and three FEC rows for every grid and palette tier", () => {
    const rows = sendProtocolMatrix();
    const ids = new Set(rows.map((r) => r.id));
    expect(ids.size).toBe(rows.length);
    expect(rows.filter((r) => r.tier === 0 || r.tier === 4 || r.tier === 5)).toHaveLength(3);
    for (const tier of [1, 2, 3, 6, 7, 8] as const) {
      const fecs = rows.filter((r) => r.tier === tier).map((r) => r.fecLevel).sort();
      expect(fecs, `tier ${tier}`).toEqual([0, 1, 2]);
    }
    expect(defaultSendProtocol().id).toBe("t1-fec1");
    expect(defaultSendProtocol().nominalBps).toBe(TIERS[1].symbolSize * TIERS[1].dataFps);
  });

  it("splits a 20-second calibration across every protocol once", () => {
    const slots = calibrationSchedule();
    expect(slots.map((s) => s.protocol.id)).toEqual(sendProtocolMatrix().map((p) => p.id));
    expect(slots[0]?.startMs).toBe(0);
    expect(slots[slots.length - 1]?.endMs).toBe(CALIBRATION_DURATION_MS);
    for (let i = 1; i < slots.length; i++) expect(slots[i]?.startMs).toBe(slots[i - 1]?.endMs);
    expect(slots.every((s) => s.frames >= 1 && s.endMs > s.startMs)).toBe(true);
  });
});

describe("calibration ranking", () => {
  it("uses a pinned protocol, then the calibrated best, then the default", () => {
    const { ranking } = rankFromObservations(observeCalibration(condition("glare-straight")), 5);
    const open = ranking.order.map((row) => sendProtocolById(row.id)).find((protocol) => protocol && protocol.tier !== 4 && protocol.tier !== 5);
    expect(resolveSendProtocol(undefined).id).toBe("t1-fec1");
    expect(resolveSendProtocol({ protocolRanking: ranking }).id).toBe(open?.id);
    expect(resolveSendProtocol({ sendProtocolId: "t0-fec1", protocolRanking: ranking }).id).toBe("t0-fec1");
    expect(resolveSendProtocol({ sendProtocolId: "nope", protocolRanking: ranking }).id).toBe(open?.id);
    expect(resolveSendProtocol({ protocolRanking: { at: 1, durationMs: 20_000, order: [{ id: "t4-fec1", decodeRate: 1, reliableBps: 1 }, { id: "t0-fec1", decodeRate: 1, reliableBps: 1 }] } }).id).toBe("t0-fec1");
    expect(resolveSendProtocol({ protocolRanking: { at: 1, order: [] } }).id).toBe("t1-fec1");
  });

  it("rejects a video that decoded nothing", () => {
    const { usable } = rankFromObservations(sendProtocolMatrix().map((p) => ({ id: p.id, shown: 8, decoded: 0 })));
    expect(usable).toBe(false);
  });

  it("puts a protocol the receiver could read at the front, and drops one it could not", () => {
    const { ranking } = rankFromObservations(observeCalibration(condition("indoor-straight")), 9);
    const worked = applyReceiverFeedback(ranking, "t0-fec1", "working", 10);
    expect(worked.order[0]?.id).toBe("t0-fec1");
    const failed = applyReceiverFeedback(worked, "t0-fec1", "failing", 11);
    expect(failed.order[0]?.id).not.toBe("t0-fec1");
    expect(failed.order.find((r) => r.id === "t0-fec1")?.decodeRate).toBeLessThanOrEqual(0.2);
  });

  it("cycles the ranking and wraps", () => {
    const { ranking } = rankFromObservations(observeCalibration(condition("indoor-straight")), 3);
    const first = ranking.order[0]?.id ?? "";
    const second = cycleSendProtocol(first, ranking);
    expect(second.id).toBe(ranking.order[1]?.id);
    const last = ranking.order[ranking.order.length - 1]?.id ?? "";
    expect(cycleSendProtocol(last, ranking).id).toBe(first);
    expect(cycleSendProtocol(undefined, undefined).nominalBps).toBeGreaterThan(0);
  });
});

describe("calibration rehearsal", () => {
  it("picks a fast grid up close, a 30 fps grid indoors, a low-colour code in glare, and QR when dim and far", () => {
    expect(topProtocol("bright-close").tier).toBe(3);
    expect(topProtocol("indoor-straight").tier).toBe(1);
    expect(topProtocol("bright-straight").tier).toBe(1);
    expect([0, 4, 6]).toContain(topProtocol("glare-straight").tier);
    expect([0, 4, 6]).toContain(topProtocol("glare-tilted").tier);
    expect(topProtocol("dim-far").tier).toBe(0);
    expect(topProtocol("indoor-far").tier).toBe(0);
  });

  it("does not reuse one winner for every light and every pose", () => {
    const lights = ["bright-close", "indoor-straight", "dim-straight", "glare-straight", "backlit-straight"].map((id) => topProtocol(id).id);
    const poses = ["indoor-straight", "indoor-tilted", "indoor-sideways", "indoor-far"].map((id) => topProtocol(id).id);
    expect(new Set(lights).size).toBeGreaterThanOrEqual(3);
    expect(new Set(poses).size).toBeGreaterThanOrEqual(2);
  });

  it("sends with the calibrated protocol faster than the paper-fastest encoding when that encoding does not survive", () => {
    for (const filming of CALIBRATION_CONDITIONS) {
      const { ranking, usable } = rankFromObservations(observeCalibration(filming), 1);
      expect(usable, filming.id).toBe(true);
      const chosen = sendProtocolById(ranking.order[0]?.id ?? "");
      if (!chosen) throw new Error(filming.id);
      const chosenSim = simulateTransfer(chosen, filming, PAYLOAD, 11);
      expect(chosenSim.completed, `${filming.id} ${chosen.id}`).toBe(true);
      const paper = sendProtocolMatrix().reduce((best, row) => (row.nominalBps > best.nominalBps ? row : best));
      if (paper.id === chosen.id) continue;
      const paperSim = simulateTransfer(paper, filming, PAYLOAD, 11);
      expect(chosenSim.goodputBps, `${filming.id}: ${chosen.id} vs ${paper.id}`).toBeGreaterThan(paperSim.goodputBps);
    }
  });

  it("only sends a protocol that decoded at least half its calibration frames", () => {
    for (const filming of CALIBRATION_CONDITIONS) {
      const { ranking } = rankFromObservations(observeCalibration(filming), 1);
      const chosen = ranking.order[0];
      if (!chosen) throw new Error(filming.id);
      const usable = ranking.order.filter((row) => row.decodeRate >= 0.5);
      expect(usable.length, filming.id).toBeGreaterThan(0);
      expect(chosen.decodeRate, filming.id).toBeGreaterThanOrEqual(0.5);
      for (const row of usable) expect(chosen.reliableBps, filming.id).toBeGreaterThanOrEqual(row.reliableBps);
    }
  });
});
