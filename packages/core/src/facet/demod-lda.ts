/**
 * LDA colour demodulation (Phase 1b port of sealed-tauri `demod/lda.rs`).
 *
 * Tauri's LDA classifies COLOUR only (4/8-way); shape keeps the existing 16-template correlation
 * (here: VAMP's joint colour+shape denoiser, fed by LDA colour priors — or by LDA-corrected features).
 * Tauri "tile refs" ≡ sealed's anchor calibration: the per-frame class references are the fitted
 * palette centroids (`fitChannel` / `anchorCalibration`), scaled by the mean glyph fill to the
 * expected per-cell mean in the corrected (screen-excess) domain; the nominal palette excess is the
 * ideal those refs are normalised against.
 *
 * Pipeline, per frame (all in the corrected-feature domain — `correctFeatures` has already removed
 * the channel's affine colour cast, so this is a second, per-frame normalisation for drift):
 *   1. `correct`: per-channel affine mapping of observed cell means so the refs' span matches the
 *      ideal span (tauri `LdaDemod::correct`, adapted from code values to excess units);
 *   2. `equalise`: subtract a learned linear ISI term from the 8 neighbours (tauri `equalise`);
 *   3. classify: nearest class mean — Mahalanobis with the learned diagonal covariance once the
 *      demodulator is `ready`, Euclidean to the corrected refs before that (tauri `classify`).
 *
 * Learning is decision-directed only: `learn` runs on labels from RS-passing codewords (the receiver
 * calls it after a CRC-verified payload). There is no pilot tile and no transmitted prior — the
 * means/covariance/ISI start from the anchor calibration and adapt from decoded frames.
 */
import { meanFill } from "./glyphs";
import { paletteExcess } from "./palette";
import type { GridTier } from "./tiers";

/** Which cell classifier the receiver uses. `sealed` is the existing VAMP-only path. */
export type DemodKind = "sealed" | "lda";

export function parseDemodKind(v: unknown): DemodKind {
  return v === "lda" ? "lda" : "sealed";
}

/**
 * How LDA feeds the joint detector. `priors` biases VAMP's denoiser with per-cell LDA colour
 * log-priors (and EP's initial prior moments); `features` subtracts LDA's ISI residual from the
 * residual features before detection. A/B them on the bench corpus; `priors` is the default.
 */
export type LdaMode = "priors" | "features";

export function parseLdaMode(v: unknown): LdaMode {
  return v === "features" ? "features" : "priors";
}

const MAX_P = 8;
const NEIGH = 8;
/** Neighbour offsets (NW, N, NE, W, E, SW, S, SE), matching tauri's `TileSamples::from_centres`. */
const NEIGH_OFFS: readonly (readonly [number, number])[] = [
  [-1, -1],
  [-1, 0],
  [-1, 1],
  [0, -1],
  [0, 1],
  [1, -1],
  [1, 0],
  [1, 1],
];

/** Per-cell mean colour: the mean of the cell's 4 quadrant features (corrected domain). */
export function cellCentres(feat: Float32Array, n: number): Float32Array {
  const out = new Float32Array(n * n * 3);
  for (let c = 0; c < n * n; c++) {
    for (let ch = 0; ch < 3; ch++) {
      out[c * 3 + ch] =
        ((feat[c * 12 + ch] as number) + (feat[c * 12 + 3 + ch] as number) + (feat[c * 12 + 6 + ch] as number) + (feat[c * 12 + 9 + ch] as number)) / 4;
    }
  }
  return out;
}

/** The 8 grid neighbours of cell `c` (zeros where the neighbour is off-grid). */
export function cellNeighbours(centres: Float32Array, n: number, c: number): Float32Array {
  const out = new Float32Array(NEIGH * 3);
  const cx = c % n;
  const cy = (c - cx) / n;
  for (let k = 0; k < NEIGH; k++) {
    const [dr, dc] = NEIGH_OFFS[k] as readonly [number, number];
    const rr = cy + dr;
    const cc = cx + dc;
    if (rr < 0 || cc < 0 || rr >= n || cc >= n) continue;
    const nc = rr * n + cc;
    for (let ch = 0; ch < 3; ch++) out[k * 3 + ch] = centres[nc * 3 + ch] as number;
  }
  return out;
}

/** Expected per-cell mean of colour k: fitted centroid × expected fill (mean glyph fill, or 1 for colour-only palette tiers). */
export function ldaRefs(centroids: Float32Array, fill?: number): Float32Array {
  const k = centroids.length / 3;
  const f = fill ?? meanFill(k);
  const out = new Float32Array(k * 3);
  for (let i = 0; i < k * 3; i++) out[i] = (centroids[i] as number) * f;
  return out;
}

export interface LdaClassification {
  /** Hard colour per grid cell (palette index). */
  readonly colour: Uint8Array;
  /** Margin-based reliability in [0, 1] per cell (tauri's margin / (best + margin)). */
  readonly reliability: Float32Array;
  /** Affine-corrected cell means. */
  readonly corrected: Float32Array;
  /** ISI-equalised corrected cell means. */
  readonly equalised: Float32Array;
  /** Per-cell ISI residual (centre − equalised): subtract from residual features in `features` mode. */
  readonly isiResidual: Float32Array;
}

export class LdaDemod {
  /** Running class means in corrected RGB, size p. */
  private readonly means: Float32Array = new Float32Array(MAX_P * 3);
  private readonly counts: Float32Array = new Float32Array(MAX_P);
  /** Shared covariance diagonal (xx, yy, zz); tauri stores the upper-tri 6 but only uses the diagonal. */
  private readonly cov: Float64Array = new Float64Array([1, 0, 0, 1, 0, 1]);
  private covN = 0;
  /** ISI weights: per channel, one weight per neighbour (applied to that neighbour's matching channel). */
  private readonly isi: Float32Array = new Float32Array(3 * NEIGH);
  private isiN = 0;
  private _ready = false;

  get ready(): boolean {
    return this._ready;
  }

  /** Snapshot of learned state (diagnostics / tests). */
  snapshot(): { means: Float32Array; counts: Float32Array; covDiag: [number, number, number]; isi: Float32Array; ready: boolean } {
    return {
      means: this.means.slice(),
      counts: this.counts.slice(),
      covDiag: [this.cov[0] as number, this.cov[3] as number, this.cov[5] as number],
      isi: this.isi.slice(),
      ready: this._ready,
    };
  }

  /**
   * Map observed RGB into a space where palette refs sit at ideal corners (tauri `correct`): per
   * channel, rescale so the refs' span matches the ideal span. In sealed the features are already
   * affine-corrected, so when the fit is good this is ~identity; it re-normalises per-frame drift.
   */
  static correct(rgb: readonly [number, number, number], refs: Float32Array, ideal: Float32Array): [number, number, number] {
    const p = refs.length / 3;
    const out: [number, number, number] = [0, 0, 0];
    for (let ch = 0; ch < 3; ch++) {
      let lo = Infinity;
      let hi = -Infinity;
      let ilo = Infinity;
      let ihi = -Infinity;
      for (let k = 0; k < p; k++) {
        lo = Math.min(lo, refs[k * 3 + ch] as number);
        hi = Math.max(hi, refs[k * 3 + ch] as number);
        ilo = Math.min(ilo, ideal[k * 3 + ch] as number);
        ihi = Math.max(ihi, ideal[k * 3 + ch] as number);
      }
      const span = Math.max(hi - lo, 1e-6);
      const ispan = Math.max(ihi - ilo, 1e-6);
      const v = ((rgb[ch] as number) - lo) / span * ispan + ilo;
      // Clamp to the ideal range extended by half a span (tauri clamps to the 0..255 code range).
      out[ch] = Math.min(ihi + 0.5 * ispan, Math.max(ilo - 0.5 * ispan, v));
    }
    return out;
  }

  private equalise(c: readonly [number, number, number], neigh: Float32Array): [number, number, number] {
    const out: [number, number, number] = [c[0], c[1], c[2]];
    for (let ch = 0; ch < 3; ch++) {
      let sub = 0;
      for (let k = 0; k < NEIGH; k++) sub += (this.isi[ch * NEIGH + k] as number) * (neigh[k * 3 + ch] as number);
      out[ch] = (c[ch] as number) - sub;
    }
    return out;
  }

  private mahalanobis(x: readonly [number, number, number], mean: readonly [number, number, number]): number {
    const d0 = x[0] - mean[0];
    const d1 = x[1] - mean[1];
    const d2 = x[2] - mean[2];
    const vx = Math.max(this.cov[0] as number, 1e-6);
    const vy = Math.max(this.cov[3] as number, 1e-6);
    const vz = Math.max(this.cov[5] as number, 1e-6);
    return (d0 * d0) / vx + (d1 * d1) / vy + (d2 * d2) / vz;
  }

  /**
   * Classify every grid cell's colour. `centroids` are the fitted palette centroids (K × 3, corrected
   * domain); `ideal` are the nominal palette excesses × mean fill (same layout). Before learning,
   * class means are the corrected refs; after `ready`, the learned means + Mahalanobis metric.
   */
  classify(centres: Float32Array, n: number, centroids: Float32Array, ideal: Float32Array, fill?: number): LdaClassification {
    const p = centroids.length / 3;
    const refs = ldaRefs(centroids, fill);
    const classMeans: Float32Array = new Float32Array(p * 3);
    if (this._ready) {
      for (let i = 0; i < p * 3; i++) classMeans[i] = this.means[i] as number;
    } else {
      for (let k = 0; k < p; k++) {
        const c = LdaDemod.correct([refs[k * 3] as number, refs[k * 3 + 1] as number, refs[k * 3 + 2] as number], refs, ideal);
        classMeans[k * 3] = c[0];
        classMeans[k * 3 + 1] = c[1];
        classMeans[k * 3 + 2] = c[2];
      }
    }
    const colour = new Uint8Array(n * n);
    const reliability = new Float32Array(n * n);
    const corrected = new Float32Array(n * n * 3);
    const equalised = new Float32Array(n * n * 3);
    const isiResidual = new Float32Array(n * n * 3);
    for (let c = 0; c < n * n; c++) {
      const raw: [number, number, number] = [centres[c * 3] as number, centres[c * 3 + 1] as number, centres[c * 3 + 2] as number];
      const corr = LdaDemod.correct(raw, refs, ideal);
      corrected[c * 3] = corr[0];
      corrected[c * 3 + 1] = corr[1];
      corrected[c * 3 + 2] = corr[2];
      const neigh = cellNeighbours(centres, n, c);
      const eq = this.equalise(corr, neigh);
      equalised[c * 3] = eq[0];
      equalised[c * 3 + 1] = eq[1];
      equalised[c * 3 + 2] = eq[2];
      isiResidual[c * 3] = raw[0] - eq[0];
      isiResidual[c * 3 + 1] = raw[1] - eq[1];
      isiResidual[c * 3 + 2] = raw[2] - eq[2];
      let best = 0;
      let bestD = Infinity;
      let second = Infinity;
      for (let k = 0; k < p; k++) {
        const m: [number, number, number] = [classMeans[k * 3] as number, classMeans[k * 3 + 1] as number, classMeans[k * 3 + 2] as number];
        const d = this._ready
          ? this.mahalanobis(eq, m)
          : (eq[0] - m[0]) ** 2 + (eq[1] - m[1]) ** 2 + (eq[2] - m[2]) ** 2;
        if (d < bestD) {
          second = bestD;
          bestD = d;
          best = k;
        } else if (d < second) {
          second = d;
        }
      }
      const margin = Math.max(second - bestD, 0);
      colour[c] = best;
      reliability[c] = Math.min(1, Math.max(0, margin / (bestD + margin + 1e-3)));
    }
    return { colour, reliability, corrected, equalised, isiResidual };
  }

  /**
   * Online adaptation from known labels (tauri `learn`): running class means and diagonal covariance
   * from labelled equalised samples, plus a least-squares ISI residual fit (exponential blend α = 0.2).
   * `labels` is per grid cell, 255 = unknown. Call only with RS-passing codewords.
   */
  learn(centres: Float32Array, n: number, labels: Uint8Array, centroids: Float32Array, ideal: Float32Array, fill?: number): void {
    const p = centroids.length / 3;
    if (labels.length !== n * n) return;
    const refs = ldaRefs(centroids, fill);
    const isiNum = new Float64Array(3 * NEIGH);
    const isiDen = new Float64Array(3 * NEIGH).fill(1e-3);
    for (let c = 0; c < n * n; c++) {
      const lab = labels[c] as number;
      if (lab >= p) continue;
      const corr = LdaDemod.correct(
        [centres[c * 3] as number, centres[c * 3 + 1] as number, centres[c * 3 + 2] as number],
        refs,
        ideal,
      );
      const cnt = this.counts[lab] as number;
      for (let ch = 0; ch < 3; ch++) {
        const corrCh = corr[ch] as number;
        this.means[lab * 3 + ch] = ((this.means[lab * 3 + ch] as number) * cnt + corrCh) / (cnt + 1);
      }
      this.counts[lab] = cnt + 1;
      const d: [number, number, number] = [
        corr[0] - (this.means[lab * 3] as number),
        corr[1] - (this.means[lab * 3 + 1] as number),
        corr[2] - (this.means[lab * 3 + 2] as number),
      ];
      const cn = this.covN;
      this.cov[0] = ((this.cov[0] as number) * cn + d[0] * d[0]) / (cn + 1);
      this.cov[3] = ((this.cov[3] as number) * cn + d[1] * d[1]) / (cn + 1);
      this.cov[5] = ((this.cov[5] as number) * cn + d[2] * d[2]) / (cn + 1);
      this.covN = cn + 1;
      // Ideal centre after correction for this label.
      const target = LdaDemod.correct(
        [ideal[lab * 3] as number, ideal[lab * 3 + 1] as number, ideal[lab * 3 + 2] as number],
        refs,
        ideal,
      );
      const neigh = cellNeighbours(centres, n, c);
      for (let ch = 0; ch < 3; ch++) {
        const resid = (corr[ch] as number) - (target[ch] as number);
        for (let k = 0; k < NEIGH; k++) {
          const nk = neigh[k * 3 + ch] as number;
          const o = ch * NEIGH + k;
          isiNum[o] = (isiNum[o] as number) + resid * nk;
          isiDen[o] = (isiDen[o] as number) + nk * nk;
        }
      }
    }
    const alpha = 0.2;
    for (let ch = 0; ch < 3; ch++) {
      for (let k = 0; k < NEIGH; k++) {
        const o = ch * NEIGH + k;
        const est = (isiNum[o] as number) / (isiDen[o] as number);
        this.isi[o] = (this.isi[o] as number) * (1 - alpha) + est * alpha;
      }
    }
    this.isiN += 1;
    this._ready = Array.from(this.counts.slice(0, p)).every((c) => c >= 4);
  }
}

/**
 * Per-colour log prior for VAMP's denoiser from one LDA decision: the LDA colour gets weight
 * `a` (from reliability, capped at 0.85), the rest share `1 − a` uniformly. Added to the denoiser's
 * symbol costs as `−log p`, i.e. the posterior is multiplied by this prior.
 */
export function ldaColourLogPrior(colour: number, reliability: number, k: number): Float32Array {
  const a = Math.min(0.85, Math.max(0, reliability));
  const out = new Float32Array(k);
  const other = (1 - a) / k;
  for (let i = 0; i < k; i++) out[i] = Math.log(i === colour ? a + other : other);
  return out;
}

/** Nominal per-cell means for a tier: palette excess × expected fill (the LDA `ideal`); colour-only tiers fill the whole cell. */
export function ldaIdeal(tier: GridTier): Float32Array {
  const excess = paletteExcess(tier);
  const f = tier === 6 || tier === 7 || tier === 8 ? 1 : meanFill(excess.length / 3);
  const out = new Float32Array(excess.length);
  for (let i = 0; i < excess.length; i++) out[i] = (excess[i] as number) * f;
  return out;
}
