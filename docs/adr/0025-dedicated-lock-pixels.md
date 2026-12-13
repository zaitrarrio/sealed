# ADR-0025: Dedicated lock pixels — mid-edge anchors in the Facet grid frame

**Status:** Accepted · **Date:** 2026-11-30 · **Pairs with:** ADR-0008, ADR-0021, ADR-0023, spec §7.2, §7.6, test suite `test/facet/lock-pixels.test.ts`

## Context

Facet grid frames carry 8 × 8 corner anchors (256 cells) plus a 2-cell quiet zone. The detector finds the anchors per frame from scratch, infers the grid size N from anchor spacing, and extrapolates the outer edge from the anchor centers. The receiver's only "lock" is a streamId latch plus camera focus/exposure lock; there is no temporal tracking and the on-screen reticle is a fixed box, never drawn from detected corners.

That fails in two ways users hit in practice:

1. A frame whose corners are degraded or occluded (glare, a thumb, a torn capture) cannot be bounded at all — there is nothing else to measure.
2. Even on a clean frame the boundary is an extrapolation: the homography is fitted to four points and the edges are assumed, so perspective and lens error at the edges are never measured.

## Decision

Codec v2 of the grid tiers adds **one 6 × 6 mid-edge lock anchor on each edge**, centred on the edge midpoint just inside the header strips (top rows 2–7, bottom rows N−8…N−3, left cols 2–7, right cols N−8…N−3). All four share bands `[1, 0, 1]`, so a line through the centre reads L D1 L2 D1 L — interior runs `[1, 2, 1]`. The detector measures all four edge positions directly and fits the homography to eight points (least squares) instead of four; when no complete corner set exists but all four mids are found, the frame is bounded from the mids alone (corners derived, all four rotations tried, header CRC disambiguates).

### Capacity: the grid grows by 8

The lock pixels do **not** fit at the current grid sizes. Measured spares (`dataOrder.length − cellsUsed`):

| Tier | v1 grid | v1 spare | v2 grid | v2 spare |
|------|---------|----------|---------|----------|
| T1 | 112 | 16 | 120 | 1,692 |
| T2 | 112 | 254 | 120 | 1,934 |
| T3 | 144 | 158 | 152 | 2,350 |

A full 1-cell perimeter ring (~440–604 cells) or four extra 8 × 8 anchors (256 cells) does not fit at v1 sizes, so N grows by 8 (112→120, 144→152) at unchanged symbol sizes, codewords, and bits per cell. The four mid anchors cost 144 cells; the growth adds 1,680–2,192 data cells. `cellsUsed <= dataOrder.length` is asserted for every tier and version in code and in `lock-pixels.test.ts` — a layout that silently overflows is a failure.

### Versioning and incompatibility

Header byte 0's low nibble is the codec version (`CODEC_VERSION`: 1→2 for grid tiers; T0 QR frames stay at 1 and their layout never changed). `parseFrameHeader` accepts 1 and 2. The grid size alone identifies the version (v1: 112/144; v2: 120/152), and the receiver derives the version from the detected size for every attempt, threading it through refine/decode/calibrate so a v1 frame is never sampled with the v2 layout or vice versa. Candidates whose header version disagrees with the grid size are skipped.

**This is a breaking change, by design:** a v1 receiver cannot decode v2 frames (120/152 are not in its grid sizes) and a v2 receiver decodes v1 frames (the v1 layouts are kept alongside, `gridLayout(tier, 1)`). A v1 receiver never *silently misdecodes* a v2 frame: its header strips are misaligned with the v2 layout, so no CRC-valid payload can come out of the data region under the v1 layout (proven in `lock-pixels.test.ts`). Migration is sender-first: senders move to v2; receivers already accept both; v1 senders keep working against v2 receivers.

### Detection: classification is by fitted unit, not by fit residual

The mid interior `[1, 2, 1]` is an exact (unit, erosion) fit of the TL `[1, 4, 1]` template (at 0.6× the true unit) and of the BR `[2, 2, 2]` template (0.75×), and a corner fits the mid template at 1.67×. Under blur, where the fitted erosion is large, **no per-row score can separate a corner from a mid** — an erosion-penalised score was tried first and misclassified blurred corners as mids, breaking detection outright (0 sets on blurred captures that the v1 detector handled). So:

- The row scan emits corner matches (best corner template by residual — exactly the v1 behaviour) and mid matches (the `[1, 2, 1]` template) **independently**; a window can yield both. Both go through the same four-direction cross-checks and clustering.
- Mids are attached to a corner set only when they sit at the predicted edge midpoint (projected through the four-corner homography, not corner-averaged — under perspective the image of an edge midpoint is not the midpoint of the edge's image, off by 1–1.5 cells) **and** their fitted unit agrees with the corner set's unit within 1.4×. The 0.6×/1.67× misfits are rejected there.
- Mid matches use a looser flanking-run cap (4u vs 2.6u): an edge mid's outward flank legitimately extends into the header strip and quiet zone, and the tight cap rejected its diagonal cross-checks whenever the adjacent header/data cells were light (the bottom mid attached only 16/20 frames before this; 20/20 after).
- The mid-only fallback groups mid clusters by fitted unit before the square check: corner rows misread as mids form clusters at corner positions with 1.67× unit, and those fail the grid-size snap (a corner square snaps to no valid N at that unit) while the true-mid group snaps exactly. Derived corners are rescaled by (N−8)/(N−10) so `gridSizesFor` works exactly.

### Refinement and calibration

- `refinePoints` samples the mid-anchor regions (anchor ± quiet margin) as well as the corners, so the Gauss–Newton refinement also sees the directly measured edge positions. `anchorPoints` cache keys include the layout version.
- Calibration frames use the versioned calibration layout; the ramp patches (rows ~0.27N/0.7N) never overlap the mids (rows 2–7 / N−8…N−3) and the layout constructor throws on any overlap.
- Mid anchors are `CellKind.Anchor`, so `observe`/`decode` sample them out of the data path automatically; `levels()` already covers them via `anchorLight`.

### Rust parity: native declines v2

`crates/sealed-facet` stays v1-only in this change. Its grid sizes are 112/144, so a v2 frame yields no corner set and no frames; the web worker's existing fallback (`frames.length > 0 ? native : JS`) routes v2 frames to the JavaScript decoder. This is proven by a test in `native.test.ts` (render a v2 frame, assert native returns 0 frames, assert the JS receiver decodes the same captures). Mobile native facet modules use the same Rust code and inherit the same decline.

> **Addendum 2026-12-01 — Rust v2 port (phone v2 work, local, unpushed):** the port is done and the section above is
> superseded. `crates/sealed-facet` now implements codec v2 (versioned layouts 120/120/152, header version byte,
> 8-point least-squares homography, mid classification + unit gating, mid-only fallback), decodes v1 and v2
> natively, and `native.test.ts`'s decline test is rewritten as an accept test. The patch modem stays v1-only
> (separate Tier 4 modem, fixed 112×112 grid, its own header — no codec version field). The v1 parity vectors
> stay v1-pinned as the interop anchor; new `layout/refine/calibration-v2-t{1,2,3}.json` vectors cover v2, and
> `detect-e2e.json`'s sizes are now all four `[112, 120, 144, 152]` (its RGBA capture is unchanged). The phone
> also gained a JS fallback in `OpticalCapture` for frames native declines, mirroring the web worker. Still open:
> real-phone capture check, and an EAS rebuild to ship the new binary.

The committed Rust parity vectors (`crates/sealed-facet/tests/vectors/*.json`) stay v1: the generators pin `gridLayout(tier, 1)` / `calibrationLayout(tier, 1)` / `encodeFrameHeader(…, 1)` explicitly, and every generator's output was verified byte-identical to the committed JSON. Three generator bugs surfaced while doing that, all fixed in this change:

- `bench/vectors/header.ts`: the TS parser is lenient (accepts tiers 4/5 and version 2) while the Rust parser accepts only version 1, tiers 0–3 — so a tier-4 "bad header" parsed in TS but not in Rust, and `parsed` gained a `version` field the Rust struct doesn't carry. The generator now emits the v1/Rust contract (version stripped from `parsed`, bad-header verdicts under the Rust rule).
- `bench/vectors/detect-e2e.ts`: the v1 re-render referenced `frame.streamId/sbn/esi/payload`, which don't exist on `FacetFrame` — the generator crashed, and bench files aren't in tsconfig so tsc never caught it. Worse, the old generator rendered a `FacetSender` frame whose sealed envelope used random transferId/cek/streamId, so its output was a one-shot snapshot no re-run could reproduce (verified: two runs differ in corner points and homographies). It now builds the first data frame deterministically (fixed envelope bytes, fixed streamId) and `detect-e2e.json` + `detect-e2e.rgba` were regenerated together from it; the sizes list is pinned to the v1 sizes `[112, 144]` because Rust's `grid_sizes_for` returns only those.
- `bench/grid-fixtures.ts`: the parity fixtures feed the v1-only native decoder, so they must be v1 frames — the generator now re-renders each sender frame from its header fields + payload with the v1 layout instead of `sender.render` (which emits v2). Fixtures are git-ignored and regenerated by `pnpm fixtures:grid`.
- `test/facet/native.test.ts`: the fixture directory was one `..` short (`packages/crates/…`, nonexistent), so the whole native grid describe — including the v2-decline test — had been silently skipping. Fixed to `../../../../crates/…`; the tests now run.

## Alternatives considered

- **Temporal tracking, no format change.** Track anchors across frames (predict + verify). Helps torn captures but cannot bound a frame whose corners are occluded on the *first* frame, and adds state the receiver deliberately avoids. Deferred, not rejected — it composes with lock pixels later.
- **Reuse header-strip or anchor-adjacent cells as lock pixels.** No spare reserved cells exist with a usable run-ratio signature; the header strips are already fully used by the header RS code.
- **Shrink payload per frame instead of growing N.** Keeps N (and v1 receivers) working, but cuts goodput on every tier and still needs a version flag; growing N keeps symbol sizes and costs nothing in goodput.
- **Erosion-penalised template scoring.** Tried, failed under blur (see above); the affine equivalence makes per-row scoring unfixable.
- **Port v2 to Rust in the same change.** Disproportionate: the JS fallback already routes v2 frames correctly, and the v1 Rust decoder is the parity anchor for the committed vectors. Deferred; the decline is explicit and tested.

## Consequences

- Senders emit v2 grid frames; receivers accept v1 and v2. Old receivers show no frames (not garbage) for v2 streams — a clean, diagnosable failure.
- The detector's scan does roughly twice the cross-check work on rows that match both templates; the optical bench measures the cost (see Verification).
- Grid tiers render 120/152 cells instead of 112/144 at the same display size, so cells are ~7% smaller; marginal captures that barely worked on v1 (small sensor + heavy blur) have less headroom. The synthetic round trips still pass at realistic capture sizes.
- The overlay reticle is still a fixed box; drawing the tracked boundary from the eight fitted points is a follow-up, not part of this change.

## Verification

- `test/facet/lock-pixels.test.ts` (6 tests): capacity per tier/version with exact spares; mid detection on a rendered v2 frame (all four mids within 1 cell of the projected true centres); mid-only bounding + full decode with an occluded corner; v1 frame decodes on the v2 receiver; v2 frame yields no CRC-valid payload under the v1 layout.
- `test/facet/native.test.ts` (5 tests, all run): native wasm returns 0 frames for v2 captures; the JS receiver decodes the same captures; T1/T3 fixture captures decode via wasm to the frames the sender emitted.
- Full suites: `pnpm --filter @sealed/core test` (29 files, 209 passed, 0 skipped — the 4 previously-skipping native tests now run), `pnpm --filter @sealed/web test` (7 files, 41 passed), `cargo test -p sealed-core -p sealed-facet --release` (67 tests, 0 failed; Rust untouched except a comment; vectors still v1, fixtures pinned v1).
- Bench: `pnpm --filter @sealed/core bench` (quick mode, 64 KB payload) — T0 detector 84/84 verified; T0 camera 82/94 valid, verified; T1 camera completes end to end (grid receiver: 15 frames decoded, 10/10 symbols). Note the bench table's T1 row shows the T5 learned receiver's report (0 valid, verified null) because `BenchmarkMeter.report()` prioritises a learned lock — the T5 receiver locks onto the anchor pattern of *any* grid frame (v1 too, verified directly), while the grid receiver underneath completed the stream. That is a pre-existing bench reporting quirk, not a v2 regression; decode is ~973 ms/frame in Node on 1000 px captures, in line with the round trips (848–1470 ms/capture).
- **Not verified:** a real phone check (on-device capture, glare/occlusion, lock stability while moving). Required before this ships.
