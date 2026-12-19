import { describe, it, expect } from "vitest";
import { hash, newDevice } from "../../src/enterprise/crypto";
import {
  compareTrials, evaluateReadiness, evaluateRelease, evidenceDigest, gates, signGate, type Approval, type Authorities, type Scope, type Trial,
} from "../../src/enterprise/readiness";

const sample: Trial = {
  pair: "A", method: "baseline", success: true, elapsedMs: 1000,
  retries: 0, interventions: 0, copies: 1, staffMinutes: 1, supportMinutes: 0,
};

describe("paired transfer comparison", () => {
  it("charges failed attempts and keeps them in latency and labor metrics", () => {
    const report = compareTrials([
      sample,
      { ...sample, method: "sealed" },
      { ...sample, pair: "B" },
      { ...sample, method: "sealed", pair: "B", success: false, elapsedMs: 3000,
        retries: 2, supportMinutes: 1, copies: 0, interventions: 1 },
    ], 60, 120);
    expect(report.paired).toBe(true);
    expect(report.pairs).toBe(2);
    expect(report.sealed).toEqual({
      attempts: 2, completed: 1, medianMs: 2000, slowestMs: 3000,
      totalCost: 4, costPerSuccess: 4, retries: 2, interventions: 1, copies: 1,
      staffMinutes: 2, supportMinutes: 1,
    });
    expect(report.baseline.costPerSuccess).toBe(1);
  });

  it("retains unmatched attempts and reports no cost per success when none passed", () => {
    const report = compareTrials([{ ...sample, success: false }], 50, 20);
    expect(report.baseline.costPerSuccess).toBeNull();
    expect(report.sealed.medianMs).toBeNull();
    expect(report.unmatched).toBe(1);
    expect(report.paired).toBe(false);
    expect(compareTrials([], 0, 0).paired).toBe(false);
  });

  it("rejects repeated pairs and invalid measurements instead of dropping them", () => {
    expect(() => compareTrials([sample, sample], 1, 1)).toThrow();
    expect(() => compareTrials([sample], -1, 1)).toThrow();
    expect(() => compareTrials([{ ...sample, retries: 0.1 }], 0, 0)).toThrow();
    expect(() => compareTrials([{ ...sample, elapsedMs: NaN }], 1, 1)).toThrow();
  });
});

describe("deployment review", () => {
  const scope: Scope = {
    build: "candidate-1", policy: "test", boundary: "lab", sites: "site-4", dataClass: "synthetic",
    configuration: "cfg-2", support: "plan-1", exceptions: "none", monitoring: "events-1", ordering: "order-1",
    reviewBy: 5000,
  };
  const authorities: Authorities = {};
  const report = (id: string, name: string) => new TextEncoder().encode("synthetic fixture " + id + "/" + name);
  const approvals: Approval[] = gates.map(g => {
    const authority = newDevice();
    authorities[g.role] = authority.public;
    return signGate(authority, g.id, scope, evidenceDigest(g.id, report), 4000, 1000);
  });
  it("requires every trusted approval, including sponsor and individual partners", () => {
    expect(evaluateReadiness(scope, authorities, approvals, 2000).ready).toBe(true);
    expect(evaluateReadiness(scope, {}, approvals, 2000).ready).toBe(false);
    for (const id of ["partner2", "prime", "partner1", "authorization", "assurance"]) {
      const denied = evaluateReadiness(scope, authorities, approvals.filter(a => a.record.gate !== id), 2000);
      expect(denied.ready).toBe(false);
      expect(denied.missing).toEqual([id]);
    }
  });
  it("checks the actual evidence files for omissions, substitutions and empty content", () => {
    expect(evaluateRelease(scope, authorities, approvals, report, 2000).ready).toBe(true);
    const denied = evaluateRelease(scope, authorities, approvals, (id, name) => {
      if (name === "credentials" && id === "partner1") throw new Error("Missing");
      if (name === "signed-manifest") return new Uint8Array();
      if (name === "test-vectors") return report(id, "other");
      return report(id, name);
    }, 2000);
    expect(denied.ready).toBe(false);
    expect(denied.missing).toEqual(["release", "assurance", "partner1"]);
  });
  it("fails closed when the scope, release, review time, evidence or key changes", () => {
    for (const now of [0, 999, 4000, 5000]) expect(evaluateReadiness(scope, authorities, approvals, now).ready).toBe(false);
    for (const changed of [{ sites: "elsewhere" }, { dataClass: "new" }, { policy: "different" }, { build: "candidate-2" }]) {
      expect(evaluateReadiness({ ...scope, ...changed }, authorities, approvals, 2000).ready).toBe(false);
    }
    const altered = JSON.parse(JSON.stringify(approvals));
    altered[0].record.evidenceDigest = hash("another report");
    expect(evaluateReadiness(scope, authorities, altered, 2000).ready).toBe(false);
    expect(evaluateReadiness(scope, { ...authorities, sponsor: authorities.prime }, approvals, 2000).ready).toBe(false);
    expect(evaluateReadiness(scope, authorities, [...approvals, approvals[0]!], 2000).ready).toBe(false);
    expect(() => signGate(newDevice(), "authorization", scope, hash("test"), 5001, 1000)).toThrow();
  });
});
