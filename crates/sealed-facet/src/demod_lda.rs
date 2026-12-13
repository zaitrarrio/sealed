//! LDA colour demodulation (Phase 1b port of sealed-tauri `demod/lda.rs`).
//!
//! Tauri's LDA classifies COLOUR only (4/8-way); shape keeps the existing 16-template
//! correlation (here: VAMP's joint colour+shape denoiser, fed by LDA colour priors — or by
//! LDA-corrected features). Tauri "tile refs" ≡ sealed's anchor calibration: the per-frame
//! class references are the fitted palette centroids, scaled by the mean glyph fill to the
//! expected per-cell mean in the corrected (screen-excess) domain; the nominal palette
//! excess is the ideal those refs are normalised against.
//!
//! Learning is decision-directed only: [`LdaDemod::learn`] runs on labels from RS-passing
//! codewords. No pilot tile, no transmitted prior.

use crate::glyphs::mean_fill;

pub const MAX_P: usize = 8;
pub const NEIGH: usize = 8;

/// Neighbour offsets (NW, N, NE, W, E, SW, S, SE), matching tauri's `TileSamples::from_centres`.
const NEIGH_OFFS: [(isize, isize); NEIGH] = [
    (-1, -1),
    (-1, 0),
    (-1, 1),
    (0, -1),
    (0, 1),
    (1, -1),
    (1, 0),
    (1, 1),
];

/// Per-cell mean colour: the mean of the cell's 4 quadrant features (corrected domain).
pub fn cell_centres(feat: &[f32], n: usize) -> Vec<[f32; 3]> {
    let mut out = vec![[0f32; 3]; n * n];
    for c in 0..n * n {
        for ch in 0..3 {
            out[c][ch] = (feat[c * 12 + ch] + feat[c * 12 + 3 + ch] + feat[c * 12 + 6 + ch] + feat[c * 12 + 9 + ch]) / 4.0;
        }
    }
    out
}

/// The 8 grid neighbours of cell `c` (zeros where the neighbour is off-grid).
pub fn cell_neighbours(centres: &[[f32; 3]], n: usize, c: usize) -> [[f32; 3]; NEIGH] {
    let mut out = [[0f32; 3]; NEIGH];
    let cx = (c % n) as isize;
    let cy = (c / n) as isize;
    for (k, (dr, dc)) in NEIGH_OFFS.iter().enumerate() {
        let rr = cy + dr;
        let cc = cx + dc;
        if rr < 0 || cc < 0 || rr >= n as isize || cc >= n as isize {
            continue;
        }
        out[k] = centres[(rr as usize) * n + cc as usize];
    }
    out
}

/// Expected per-cell mean of colour k: fitted centroid × mean glyph fill.
pub fn lda_refs(centroids: &[f32]) -> Vec<[f32; 3]> {
    lda_refs_fill(centroids, None)
}
pub fn lda_refs_fill(centroids: &[f32], fill: Option<f32>) -> Vec<[f32; 3]> {
    let k = centroids.len() / 3;
    let f = fill.unwrap_or_else(|| mean_fill(k) as f32);
    (0..k)
        .map(|i| {
            [
                centroids[i * 3] * f,
                centroids[i * 3 + 1] * f,
                centroids[i * 3 + 2] * f,
            ]
        })
        .collect()
}

/// Nominal per-cell means for a tier: palette excess × mean glyph fill (the LDA `ideal`).
pub fn lda_ideal(centroids_nominal: &[f32]) -> Vec<[f32; 3]> {
    lda_refs(centroids_nominal)
}
pub fn lda_ideal_fill(centroids_nominal: &[f32], fill: Option<f32>) -> Vec<[f32; 3]> {
    lda_refs_fill(centroids_nominal, fill)
}

/// Per-colour log prior for VAMP's denoiser from one LDA decision: the LDA colour gets
/// weight `a` (from reliability, capped at 0.85), the rest share `1 − a` uniformly.
pub fn lda_colour_log_prior(colour: usize, reliability: f32, k: usize) -> Vec<f32> {
    let a = reliability.clamp(0.0, 0.85);
    let other = (1.0 - a) / k as f32;
    (0..k)
        .map(|i| if i == colour { (a + other).ln() } else { other.ln() })
        .collect()
}

#[derive(Clone, Debug)]
pub struct LdaClassification {
    /// Hard colour per grid cell (palette index).
    pub colour: Vec<u8>,
    /// Margin-based reliability in [0, 1] per cell.
    pub reliability: Vec<f32>,
    /// Affine-corrected cell means.
    pub corrected: Vec<[f32; 3]>,
    /// ISI-equalised corrected cell means.
    pub equalised: Vec<[f32; 3]>,
    /// Per-cell ISI residual (centre − equalised).
    pub isi_residual: Vec<[f32; 3]>,
}

#[derive(Clone, Debug)]
pub struct LdaDemod {
    /// Running class means in corrected RGB, size `p`.
    means: [[f32; 3]; MAX_P],
    counts: [f32; MAX_P],
    /// Shared covariance (upper-tri stored as 6 values: xx,xy,xz,yy,yz,zz); only the diagonal is used.
    cov: [f64; 6],
    cov_n: f64,
    /// ISI weights: for each of 3 channels, 8 neighbour channel weights.
    isi: [[f32; NEIGH]; 3],
    isi_n: f64,
    ready: bool,
}

impl Default for LdaDemod {
    fn default() -> Self {
        Self {
            means: [[0.0; 3]; MAX_P],
            counts: [0.0; MAX_P],
            cov: [1.0, 0.0, 0.0, 1.0, 0.0, 1.0],
            cov_n: 0.0,
            isi: [[0.0; NEIGH]; 3],
            isi_n: 0.0,
            ready: false,
        }
    }
}

impl LdaDemod {
    pub fn ready(&self) -> bool {
        self.ready
    }

    pub fn means(&self) -> &[[f32; 3]; MAX_P] {
        &self.means
    }

    pub fn counts(&self) -> &[f32; MAX_P] {
        &self.counts
    }

    pub fn cov_diag(&self) -> [f64; 3] {
        [self.cov[0], self.cov[3], self.cov[5]]
    }

    /// Map observed RGB into a space where palette refs sit at ideal corners (tauri `correct`):
    /// per channel, rescale so the refs' span matches the ideal span.
    pub fn correct(rgb: [f32; 3], refs: &[[f32; 3]], ideal: &[[f32; 3]]) -> [f32; 3] {
        let mut out = [0f32; 3];
        for ch in 0..3 {
            let mut lo = f32::INFINITY;
            let mut hi = f32::NEG_INFINITY;
            let mut ilo = f32::INFINITY;
            let mut ihi = f32::NEG_INFINITY;
            for r in refs {
                lo = lo.min(r[ch]);
                hi = hi.max(r[ch]);
            }
            for r in ideal {
                ilo = ilo.min(r[ch]);
                ihi = ihi.max(r[ch]);
            }
            let span = (hi - lo).max(1e-6);
            let ispan = (ihi - ilo).max(1e-6);
            let v = (rgb[ch] - lo) / span * ispan + ilo;
            out[ch] = v.clamp(ilo - 0.5 * ispan, ihi + 0.5 * ispan);
        }
        out
    }

    fn equalise(&self, c: [f32; 3], neigh: &[[f32; 3]; NEIGH]) -> [f32; 3] {
        let mut out = c;
        for ch in 0..3 {
            let mut sub = 0.0;
            for k in 0..NEIGH {
                sub += self.isi[ch][k] * neigh[k][ch];
            }
            out[ch] = c[ch] - sub;
        }
        out
    }

    fn mahalanobis(&self, x: [f32; 3], mean: [f32; 3]) -> f32 {
        let d = [x[0] - mean[0], x[1] - mean[1], x[2] - mean[2]];
        let vx = (self.cov[0] as f32).max(1e-6);
        let vy = (self.cov[3] as f32).max(1e-6);
        let vz = (self.cov[5] as f32).max(1e-6);
        d[0] * d[0] / vx + d[1] * d[1] / vy + d[2] * d[2] / vz
    }

    /// Classify every grid cell's colour. `centroids` are the fitted palette centroids (K × 3,
    /// corrected domain); `ideal` are the nominal palette excesses × mean fill (same layout).
    pub fn classify(&self, centres: &[[f32; 3]], n: usize, centroids: &[f32], ideal: &[[f32; 3]]) -> LdaClassification { self.classify_fill(centres, n, centroids, ideal, None) }
    pub fn classify_fill(&self, centres: &[[f32; 3]], n: usize, centroids: &[f32], ideal: &[[f32; 3]], fill: Option<f32>) -> LdaClassification {
        let p = centroids.len() / 3;
        let refs = lda_refs_fill(centroids, fill);
        let class_means: Vec<[f32; 3]> = if self.ready {
            (0..p).map(|k| self.means[k]).collect()
        } else {
            (0..p).map(|k| Self::correct(refs[k], &refs, ideal)).collect()
        };
        let mut colour = vec![0u8; n * n];
        let mut reliability = vec![0f32; n * n];
        let mut corrected = vec![[0f32; 3]; n * n];
        let mut equalised = vec![[0f32; 3]; n * n];
        let mut isi_residual = vec![[0f32; 3]; n * n];
        for c in 0..n * n {
            let raw = centres[c];
            let corr = Self::correct(raw, &refs, ideal);
            corrected[c] = corr;
            let neigh = cell_neighbours(centres, n, c);
            let eq = self.equalise(corr, &neigh);
            equalised[c] = eq;
            isi_residual[c] = [raw[0] - eq[0], raw[1] - eq[1], raw[2] - eq[2]];
            let mut best = 0usize;
            let mut best_d = f32::MAX;
            let mut second = f32::MAX;
            for (k, m) in class_means.iter().enumerate() {
                let d = if self.ready {
                    self.mahalanobis(eq, *m)
                } else {
                    (eq[0] - m[0]).powi(2) + (eq[1] - m[1]).powi(2) + (eq[2] - m[2]).powi(2)
                };
                if d < best_d {
                    second = best_d;
                    best_d = d;
                    best = k;
                } else if d < second {
                    second = d;
                }
            }
            let margin = (second - best_d).max(0.0);
            colour[c] = best as u8;
            reliability[c] = (margin / (best_d + margin + 1e-3)).clamp(0.0, 1.0);
        }
        LdaClassification {
            colour,
            reliability,
            corrected,
            equalised,
            isi_residual,
        }
    }

    /// Online adaptation from known labels (tauri `learn`): running class means and diagonal
    /// covariance from labelled equalised samples, plus a least-squares ISI residual fit
    /// (exponential blend α = 0.2). `labels` is per grid cell, 255 = unknown. Call only with
    /// RS-passing codewords.
    pub fn learn(&mut self, centres: &[[f32; 3]], n: usize, labels: &[u8], centroids: &[f32], ideal: &[[f32; 3]]) { self.learn_fill(centres, n, labels, centroids, ideal, None) }
    pub fn learn_fill(&mut self, centres: &[[f32; 3]], n: usize, labels: &[u8], centroids: &[f32], ideal: &[[f32; 3]], fill: Option<f32>) {
        let p = centroids.len() / 3;
        if labels.len() != n * n {
            return;
        }
        let refs = lda_refs_fill(centroids, fill);
        let mut isi_num = [[0f64; NEIGH]; 3];
        let mut isi_den = [[1e-3f64; NEIGH]; 3];
        for c in 0..n * n {
            let lab = labels[c] as usize;
            if lab >= p {
                continue;
            }
            let corr = Self::correct(centres[c], &refs, ideal);
            let cnt = self.counts[lab];
            for ch in 0..3 {
                self.means[lab][ch] = (self.means[lab][ch] * cnt + corr[ch]) / (cnt + 1.0);
            }
            self.counts[lab] = cnt + 1.0;
            let d = [
                corr[0] - self.means[lab][0],
                corr[1] - self.means[lab][1],
                corr[2] - self.means[lab][2],
            ];
            let cn = self.cov_n;
            self.cov[0] = (self.cov[0] * cn + (d[0] as f64) * (d[0] as f64)) / (cn + 1.0);
            self.cov[3] = (self.cov[3] * cn + (d[1] as f64) * (d[1] as f64)) / (cn + 1.0);
            self.cov[5] = (self.cov[5] * cn + (d[2] as f64) * (d[2] as f64)) / (cn + 1.0);
            self.cov_n = cn + 1.0;
            let target = Self::correct(ideal[lab], &refs, ideal);
            let neigh = cell_neighbours(centres, n, c);
            for ch in 0..3 {
                let resid = (corr[ch] - target[ch]) as f64;
                for k in 0..NEIGH {
                    let nk = neigh[k][ch] as f64;
                    isi_num[ch][k] += resid * nk;
                    isi_den[ch][k] += nk * nk;
                }
            }
        }
        let alpha = 0.2f64;
        for ch in 0..3 {
            for k in 0..NEIGH {
                let est = (isi_num[ch][k] / isi_den[ch][k]) as f32;
                self.isi[ch][k] = self.isi[ch][k] * (1.0 - alpha as f32) + est * alpha as f32;
            }
        }
        self.isi_n += 1.0;
        self.ready = self.counts.iter().take(p).all(|&c| c >= 4.0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Synthetic 4-class problem: class means are the T1 palette excesses × mean fill, with
    /// small Gaussian-ish deterministic jitter on the samples.
    fn setup() -> (Vec<[f32; 3]>, Vec<[f32; 3]>, Vec<u8>) {
        // Well-separated means in corrected-excess units (mirrors paletteExcess(T1) × meanFill).
        let means: Vec<[f32; 3]> = vec![
            [0.05, 0.45, 0.50],
            [0.45, 0.02, 0.30],
            [0.45, 0.42, 0.02],
            [0.42, 0.42, 0.42],
        ];
        let ideal = means.clone();
        let n = 8;
        let mut centres = vec![[0f32; 3]; n * n];
        let mut labels = vec![255u8; n * n];
        for c in 0..n * n {
            let k = (c * 7 + 3) % 4;
            labels[c] = k as u8;
            // Deterministic pseudo-noise: ±0.02 per channel, far smaller than the class gaps.
            let j = |ch: usize| (((c * 13 + ch * 29 + 5) % 11) as f32 - 5.0) * 0.004;
            centres[c] = [
                means[k][0] + j(0),
                means[k][1] + j(1),
                means[k][2] + j(2),
            ];
        }
        (means, ideal, labels)
    }

    fn centroids_of(means: &[[f32; 3]]) -> Vec<f32> {
        // lda_refs multiplies by meanFill; invert it here so refs == means.
        let f = mean_fill(means.len()) as f32;
        let mut out = Vec::with_capacity(means.len() * 3);
        for m in means {
            out.push(m[0] / f);
            out.push(m[1] / f);
            out.push(m[2] / f);
        }
        out
    }

    #[test]
    fn classifies_before_learning() {
        let (means, ideal, labels) = setup();
        let centroids = centroids_of(&means);
        let n = 8;
        let mut centres = vec![[0f32; 3]; n * n];
        for c in 0..n * n {
            centres[c] = means[labels[c] as usize];
        }
        let lda = LdaDemod::default();
        assert!(!lda.ready());
        let cls = lda.classify(&centres, n, &centroids, &ideal);
        let ok = cls.colour.iter().zip(labels.iter()).filter(|(a, b)| a == b).count();
        assert_eq!(ok, n * n, "clean samples must classify exactly");
    }

    #[test]
    fn learns_and_becomes_ready() {
        let (means, ideal, labels) = setup();
        let centroids = centroids_of(&means);
        let n = 8;
        let mut centres = vec![[0f32; 3]; n * n];
        for c in 0..n * n {
            centres[c] = means[labels[c] as usize];
        }
        let mut lda = LdaDemod::default();
        lda.learn(&centres, n, &labels, &centroids, &ideal);
        assert!(lda.ready(), "4+ samples per class after one 8x8 tile");
        assert!(lda.counts().iter().take(4).all(|&c| c >= 4.0));
        // Learned means stay near the true means and still classify after learning.
        let cls = lda.classify(&centres, n, &centroids, &ideal);
        let ok = cls.colour.iter().zip(labels.iter()).filter(|(a, b)| a == b).count();
        assert_eq!(ok, n * n);
        assert!(lda.cov_diag().iter().all(|&v| v.is_finite() && v >= 0.0));
    }

    #[test]
    fn learn_ignores_unknown_labels() {
        let (means, ideal, _labels) = setup();
        let centroids = centroids_of(&means);
        let n = 8;
        let centres = vec![means[0]; n * n];
        let labels = vec![255u8; n * n];
        let mut lda = LdaDemod::default();
        lda.learn(&centres, n, &labels, &centroids, &ideal);
        assert!(!lda.ready());
        assert!(lda.counts().iter().all(|&c| c == 0.0));
    }

    #[test]
    fn log_prior_favours_the_lda_colour() {
        let lp = lda_colour_log_prior(2, 0.9, 4);
        assert_eq!(lp.len(), 4);
        assert!(lp[2] > lp[0] && lp[2] > lp[1] && lp[2] > lp[3]);
        // A zero-reliability decision is uniform.
        let flat = lda_colour_log_prior(1, 0.0, 4);
        assert!((flat[0] - flat[1]).abs() < 1e-6);
    }
}
