# How to improve Sealed’s screen-to-camera link

[Open the live lab](https://sealed-optics.maximalize.workers.dev/) · [Run the software](../apps/optical-lab/README.md) · [Research and engineering sources](optical-research.md)

## Objective

Maximize original file bytes successfully authenticated per wall-clock second. Start the clock on **Start transfer**. Stop it when the sender receives confirmation of successful authentication. Count zero useful bytes for failed files and charge their elapsed time. Report transfer-only speed separately to expose the price of calibration. Count each source byte at most once. Keep corruption, lost sessions and time to regain a signal visible alongside throughput.

A 128 MB file in 120 seconds requires 1,066,667 verified B/s including setup. With a 20-second setup the remaining 100 seconds require 1,280,000 B/s. At 80 useful bytes per tile and 30 new frames/s that consumes 534 successful tiles every frame. Even the 24×24 profile would need at least 92.6% of its slots, before other overhead. A 24×24 binary frame alone has 768 modules across the data area. A 1080-pixel square fully in camera view offers only 1.18 sensor pixels per module. Treat this target as unproven. Measure the projected square and useful exposures before attempting this file size.

## Starting from the channel

Resolve four questions independently. How much of the display can the sensor see? Which spatial frequencies and light levels survive the lens and image pipeline? How much of a single refresh is visible to the rolling shutter? How many distinct verified packets can the processor recover before the next exposure? Increasing nominal bits per cell helps only when it improves the last number.

| Candidate | Why test it | Current decision and evidence that would change it |
| --- | --- | --- |
| Direct black and white | One decision boundary, no hue dependency, maximum nominal contrast | Default for discovery, tracking, data and fallback. Use per-tile reference levels, bounded blur correction and independent integrity checks. |
| Four luminance levels | Same packet with 24 rather than 32 modules per side | Available under **Compare grayscale**. Four local calibration levels and a bounded search over blur corrections. Promote only if it wins verified paired file trials at several exposures. |
| Color | More data at a given optical pitch if independent channels survive capture | Optional comparator. Keep disabled for default acquisition and adaptation. Test the camera's actual processing, including chroma subsampling. |
| Strips aligned to readout | Limits damage from a clean horizontal exposure boundary | Keep square packets. Revisit strips if the dominant loss is a stable, aligned tear and they win after rotation and glare tests. |
| Orthogonal spatial carriers | Redistribute energy toward frequencies that survive blur | Retain a luminance DCT experiment. Test adaptive carrier loading if severe defocus dominates after better focus and local equalization. This test covers sign-coded coefficients, not an optimized OFDM modem. |
| Pulse timing or inter-frame differences | May reject slowly varying light | A display’s accessible update cadence, missing camera frames and the need for a clean reference can eliminate that gain. Test a matched two-frame differential code only after measuring frame continuity. Use static pilots as the control. |
| Existing Facet, QR and fountain modes | Interoperability and operation with no network | Keep the shipped offline path intact. Run the existing Lab’s benchmark as an external reference. A connected retry system and a one-way fountain stream have different overhead. No superiority claim follows from comparing nominal rates. |

## Automatic receiver controls

The stationary guide is available as soon as the camera is ready. Its geometry is processed locally and can be used to adjust zoom before Start. For fair comparisons, report the ready-to-Start interval (`alignmentMs`) alongside `overallMs`. Include both when assessing user time from camera readiness. Neither includes QR scanning.

The receiver checks [track capabilities](https://developer.mozilla.org/en-US/docs/Web/API/MediaStreamTrack/getCapabilities), requests automatic settings and [reads back actual values](https://developer.mozilla.org/en-US/docs/Web/API/MediaStreamTrack/getSettings). A browser may ignore a requested setting or require [additional permission for zoom](https://www.w3.org/TR/image-capture/). Version 4 records only an allowlist of settings in `cameraControls`. An availability mask indicates the features advertised with a usable mode or numeric range. Add the flags for zoom (1), focus mode (2), focus distance (4), exposure mode (8), exposure compensation (16) and exposure time (32). A flag alone does not prove that the camera accepted a change.

- Use continuous focus and exposure if supported. A one-shot camera can refocus after poor recovery. Native camera defaults remain the fallback.
- Estimate zoom from all four target corners projected relative to the center of the image. Require stable geometry before changing magnification. Target 82% of the available centered field and leave margin for motion. Limit to three small adjustments and reverse a crop after sustained misses. Do not chase motion by zooming in during file delivery.
- Use the median dark centers and white annuli of the reference rings. When fewer than 55% of the tiles decode over 12 frames, test bounded exposure compensation only for elevated black levels with bright whites, or very dim whites. Undo a trial without a four percentage point improvement in valid tile fraction in the same epoch. Maintain full-file authentication as the end-to-end check.
- For mild nonplanar distortion, a fallback requires all eight rings, at least a 750 px short edge and at most two pixels of reprojection error after stricter fitting fails. The live receiver also requires a validated packet to count this fallback as a lock.

## One closed loop

**Fast** is the v4 default. After framing with the 2×2 binary pattern, it moves directly to file data. The starting grid is limited by both display and camera resolution. With at least 610 px on the shortest edge, a display that can render the grid and at least 24 processed frames/s over the recent interval, the starting setting is 8×8 binary at 30 fps. Otherwise it can start at 20 fps or use a coarser grid. At 30 fps it can step down in cadence before reducing grid density. Its first upgrade is possible after two good measurement windows.

**Quick** starts with actual file data up to an 8×8 binary grid at 20 frames/s. No separate calibration runs. Two healthy measurement windows permit the first speed trial. The fallback ladder uses progressively larger tiles down to 2×2. All transmitted packets can advance the file.

**Auto** begins by showing a full-size target with a sparse binary 2×2 grid. This lets the camera move back after scanning the smaller QR. Two consecutive feedback intervals must each add unique, checked packets and lock on at least 40% of the newly observed frames. At least three frames must have locked and three distinct packets must have arrived. A 30-second deadline bounds each search. Once the camera is ready, the sender measures a fresh baseline with a new epoch.

Auto considers both display and camera resolution. It budgets at least 1.5 projected camera pixels per binary module on the shortest edge, retaining the 2×2 fallback. During calibration it tests both 20 and 30 fps at 8×8 and the slower cadence at other eligible grid sizes. Auto uses a 700 ms minimum initial probe and a 950 ms minimum confirmation window. It allows up to a 1,600 ms threshold for weak signals. A setting with good lock but no usable data ends the climb to finer grids. A lost lock restarts framing. On recovery, retest up to two previously reliable settings that still fit the target, plus the robust baseline. Earlier scores nominate candidates. Only fresh readings select the winner. A repeat loss during the final recovery allows a final baseline attempt. Explicit grayscale and color comparisons retain longer windows and a wider set of candidates.

**Scoring** follows acquisition. Each trial has a new epoch carried in both the command and the probe data. The receiver must recover the exact expected probe bytes. A missed window scores zero. Rank by unique checked bytes over elapsed time with at least three observations, three distinct packets and 40% frame lock. Repeat the leaders in reverse order and use the lower result. A winning probe still has to pass an independent file transfer.

During the file transfer, keep the 80-byte packet size fixed across mode changes. The screen moves packets between positions, tracks outstanding IDs and adjusts retry delay from unambiguous acknowledgments. A partially clipped tile can be lost while its neighbors survive. A drop in new-packet rate below half the measured reference prompts a lower-capacity mode after two poor windows, sooner on a locked blackout. After stability, a trial must deliver 10% more than the preceding rate to stay. Failed trials back off. The adaptive controller can only probe settings allowed by the selected mode family.

## Reproduce the decisions

From the [lab directory](../apps/optical-lab), follow its setup instructions, then run the following commands. Each experiment writes machine-readable results. The complete round writes source-module and evidence hashes in `dist/iteration/summary.json`. The **Optical lab** workflow also runs the full round on manual dispatch and saves the JSON with the Worker bundle.

```sh
node build.mjs
node --test test/*.test.js
node iterate.mjs --full
```

| Dimension | Paired experiment | Observed result from this revision |
| --- | --- | --- |
| Pose tracking | `node experiments/geometry.mjs --mono` | 88/88 visible frames locked, 8/8 blackouts rejected, first frame reacquisition after all 4 blackouts. Median geometry time fell from 3.63 to 0.36 ms. P95 remained 5.59 ms with reacquisition. |
| Binary blur | `node bench.mjs --node --mono --gain=0`, then repeat with `--gain=40` | 6,541 to 9,670 correct tiles across the same 720p exposures and settings. The 8×8, 20 fps tilt case rose from 96 to 275 of 320. The smallest 2×2 mixed case lost two tiles. These totals include deliberately oversampled modes and repeated densities. |
| Luminance | `node experiments/grayscale.mjs`, repeat with `--side=640` | With simulated blur, glare, gamma and 4:2:0, the 10×10 binary and gray modes recovered 55 and 435 of 600 at 560 px, then 475 and 460 at 640 px. Resolution changes the winner. |
| Modulation | `node experiments/color.mjs` | Compares exact recovery for binary, quad and RGB at matched tile count and 15 fps. The data regions occupy the same area, so module pitch changes. Geometry is supplied. |
| Packet shape | `node experiments/stripes.mjs --frames=17 --seed=292130` | Across 11 rolls, square packets recovered 1,875/2,992 under combined glare and scanning. Horizontal 128×8 strips recovered 1,266. Under an aligned tear alone the strips won. |
| Spatial transform | `node experiments/frequency.mjs` | At 2.5 px Gaussian sigma, equalized binary recovered 98.34% of held-out blocks, DCT 88.47%. At 4.5 px disk radius the rates were 20.72% and 35.80%. Ideal timing and geometry, matched peak and mean, different RMS amplitudes. |
| Retry scheduling | `node experiments/repair.mjs` and `--fixed-rto` | Shuffling verified 120/120 partially visible files vs 108/120 without shuffling. Both stalled on 12 completely blocked trials. Simulated 700 ms ACK lag gave 98.49 KiB/s with measured timeouts vs 53.35 with fixed timeouts. Assumes zero execution cost. |
| Controller | `node experiments/adaptation.mjs` | In 100 seeded 60-second replays of a color-degrading transition, median longest stalls fell from 4.25 to 1.75 seconds and recovery from 19 to 3.25 seconds. The replay freezes the first 12 profiles’ earlier observations for comparison. It does not characterize the new binary-only default. |

The software round rejects wrong packets, stale poses, missed reacquisition, incomplete recoverable repair trials and regressions specified in [iterate.mjs](../apps/optical-lab/iterate.mjs). It also checks aggregate binary yield and limits per-scene regressions to 5%. These engineering cutoffs are proposed criteria. All the above measurements are synthetic and use separate denominators. They are not physical transfer speeds.

[Initial iteration](optical-results/d28f98c.json) · [Deployed module rerun](optical-results/d8123a1.json) · [1080p synthetic results](optical-results/1080p-synthetic.csv)

The full round on commit `d28f98c` predates the browser scheduling change. A rerun on `d8123a1` matched the deployed Worker hash, passed all six checks and reproduced every row’s lock, washout and packet counts. Timing varies. At 1080p, the decoder locked on all 910 target exposures and rejected all 26 clutter controls. Across 26 settings and seven visible scenes, it accepted 62,137 correct packets and zero incorrect packets. Many packets were lost, especially when the target was too small for the grid. The CSV’s ceiling column uses target frame rate and decode time alone. It excludes display, sensor, control and repair overhead.

### Does color pay for itself?

The synthetic [modulation comparison](optical-results/modulation.csv) holds packet count, drawn area and pose constant. Each profile sends the same 80 useful bytes per tile and therefore the same nominal rate for a given grid. Packing more bits into each symbol lets color use fewer, wider modules. It also makes the result sensitive to how a particular camera processes color. Six 10×10 frames at a 560-pixel target produced the following exact packet counts.

| Impairment | Binary | Four colors | RGB |
| --- | ---: | ---: | ---: |
| Clear | 600 | 600 | 600 |
| Blur | 125 | 600 | 600 |
| 4:2:0 subsampling | 600 | 0 | 5 |
| Glare | 497 | 498 | 499 |
| Blur and 4:2:0 | 125 | 0 | 369 |
| Blur, 4:2:0 and glare | 89 | 0 | 283 |

Reducing the grid to 8×8 under the combined impairment gave 311, 312 and 312 respectively out of 384. A coarser binary grid beat every denser option in that scene. The odd improvement for RGB after blur plus 4:2:0 versus 4:2:0 alone warrants checking sampling phase and filtering on actual camera frames. This result supports testing a spread of pitches before spending complexity on extra channels. The four **colors** here differ from the four **gray levels** experiment, which includes gamma and uses different pilots.

## Reproduce a late camera lock

Run `node experiments/framing.mjs` to render [42 front-facing portrait test cases](optical-results/framing.json) with a half-pixel offset. The two largest squares extend beyond the image and all 14 such trials lose registration. At 760 pixels the 8×8 mode recovers all 64 packets while 24×24 recovers zero. These simplified exposures illustrate different failure types. The simulator cannot infer whether the operator moved or the lens refocused.

With the local Worker and browser dependencies ready, run `LATE=only EVIDENCE=aim node e2e.mjs`. Chrome feeds a blank 1080×1920 stream to the receiver for 14 seconds and then shows a 620-pixel rotated target with a white patch. The test checks that no higher setting or transfer starts before visibility, and verifies acquisition, measured geometry, monochrome settings, authenticated file download and camera shutdown. The browser suite runs this locally and on the deployed lab.

Version 3 of the report separates `framing` from scored `calibration`, prior `interrupted` sweeps and active transfer `observations`. The first lock and first packet times are measured at the feedback interval. `span` is the last frame’s shortest projected edge in camera pixels. Zero means no current fit. `rings` reports candidate count on a miss and is zero when a fit is available. Retain failed attempts. Charge all waiting time to the end-to-end measurement.

### Version 4 browser check

[Workflow 50393463306](https://github.com/zaitrarrio/sealed/actions/runs/50393463306) passed 61 unit tests, a geometry and recovery stress run, and browser checks against local and deployed Workers. Run `FAST=only EVIDENCE=fast node e2e.mjs` for the two Fast cases. The deployed run used a simulated 1080×1920 camera with a 900 px square rotated 90° and a white patch covering part of the data area. Times start at **Start transfer** and include waiting for a visible target.

| Fast test | Framing | File phase | Total | Outcome |
| --- | ---: | ---: | ---: | --- |
| 64 KiB with the guide visible | 0.392 s | 0.666 s | 1.171 s | Authenticated and byte-compared with the source |
| 1 MiB with four seconds of blank frames | 4.506 s | 7.587 s | 12.198 s | Authenticated after waiting for the target |

Both started delivery in 8×8 binary at 30 fps. The longer trial ended in 10×10 binary. The first camera supplied simulated controls and started in manual focus. The test checked that continuous autofocus engaged before readiness and that the report preserved focus, zoom and exposure settings without device identifiers. Separate unit tests exercise zoom rollback, exposure decisions and ignored constraints. These single browser runs test control logic. The physical effects of focus, exposure and magnification require a real camera.

### Version 3 browser check

[Workflow 50370257652](https://github.com/zaitrarrio/sealed/actions/runs/50370257652) passed on the local Worker and the live endpoint. The deployed version held the coarse probe across 403 blank frames in 14 seconds. The first reporting interval with frame lock and valid packets arrived at 14.120 s. Framing completed at 14.365 s, with a 620 px measured short edge. Auto selected a binary 10×10 grid. The 64 KiB file verified in 21.767 s overall including the deliberate delay, with 0.590 s in the file phase. With the target visible from the start, the separate landscape simulation finished in 6.793 s overall. These were single synthetic runs. Real camera performance requires a new measurement.

## Sender timing and browser controls

An earlier [Chrome trace](https://github.com/zaitrarrio/sealed/actions/runs/50237637502) showed 187 locked camera frames and only six sender updates in one fixed mode. A late animation callback now competes with a deadline timer. Each tick draws at most one fresh pattern and cancels the other callback. An actual background tab still stops.

In a [live endpoint check](https://github.com/zaitrarrio/sealed/actions/runs/50238544716) after that change, the 64 KiB Auto file took 611 ms after tuning and 18,178 ms overall. Fixed 6×6 binary needed 1,977 ms overall. This prompted the Quick policy. The two browser windows used a synthetic 1280×720 camera, a 620-pixel square rotated 90° and a stationary 120×120-pixel white patch. The simulated sensor reads the sender canvas directly. Browser draw calls do not measure physical panel refreshes.

### Historical browser comparison before the framing change

The [paired workflow](https://github.com/zaitrarrio/sealed/actions/runs/50238935261) used Chrome 158, the simulated camera above and the live Maximal endpoint. The [individual timings](optical-results/browser-round.json) cover local and deployed runs. Below are **deployed** measurements from Start transfer to authenticated confirmation. The clock excludes opening the pages, scanning the invitation and granting camera permission.

| Policy | File | Verified | Median elapsed | Verified KiB/s across trials |
| --- | ---: | ---: | ---: | ---: |
| Fixed binary 6×6, 15 fps | 64 KiB | 5/5 | 1.974 s | 32.4 |
| Quick binary | 64 KiB | 5/5 | 0.913 s | 70.1 |
| Auto binary | 64 KiB | 1/1 | 18.269 s | 3.5 |
| Quick binary | 1 MiB | 1/1 | 8.816 s | 116.2 |

The five pairs alternated order. Quick delivered 2.17 times the aggregate verified bytes per second of the conservative reference, with an observed worst time of 0.988 s versus 1.989 s. It passed this screening comparison. For the short files, Quick's denser initial grid and faster cadence explain the difference. The files finished before the first speed trial. This test cannot attribute the gain to adaptation itself. In the longer transfer the controller changed from 8×8 at 20 fps to 8×8 at 30 fps after about two seconds. A fixed 8×8 control at each cadence is the next way to isolate the controller's contribution.

The Auto run selected binary 10×10 and spent 0.586 seconds transferring after setup. The additional sweep cost made it much slower overall here. These measurements predate the shorter v3 sweep. Version 4 defaults to Fast and retains Quick and Auto for comparison. Keep the evidence for a single long transfer distinct from the five short pairs.

## Repeat on commodity devices

1. Choose one sender, one receiver and a fixed location. Record device models, browser, display brightness and refresh rate, measured camera dimensions, approximate distance, orientation, lighting and revision. Use the generated file sizes to avoid transferring private data.
2. Run 64 KiB initially. Then compare 1 MiB, and 10 MiB once stable. First compare fixed **Mono 8×8 · 30 fps** with **Fast · black & white**. Compare **Quick · black & white** separately under the same conditions. Compare the winner with **Auto · black & white**, then compare the winning binary policy with **Compare grayscale**. Keep colors optional. Hold file size, hardware, camera setting and lighting fixed within each group.
3. Alternate A/B and B/A to reduce warm-up bias. Save the JSON from every trial, including failures. Pair filenames across folders. For an interruption before a report exists, record the failure and elapsed time separately and do not advance that batch. Run at least five pairs per condition. Repeat front-facing, 37° roll, 90° roll, tilted, stationary glare, moving glare and brief complete blockage. Require a clean stop without false completion under sustained blockage.
4. Run `node compare.mjs reference-folder candidate-folder`. A candidate moves to replication if it verifies every file, gains at least 10% verified bytes over total elapsed time, and keeps the observed p95 elapsed time within 10% of the reference. Five pairs are a screening run. Repeat at least 20 pairs on a second day and a second camera before selecting a general default. Record worst failures and uncertainty alongside medians.
5. Change one mechanism and rerun both the synthetic control and the losing physical condition. Revert a regression even if it raises the best-case peak. If lock is low, improve registration or framing. If lock is high but CRC yield is low, change pitch, contrast, equalization or hold time. If packets repeat, inspect presentation cadence and ACK latency. If decode plus readback approaches the frame budget, compare a cropped luma path, SIMD WebAssembly and WebGPU using identical frames. Count copies, queue drops and verification time. Keep the worker CPU path until an accelerator wins the end-to-end comparison.

The hardware experiment requires an actual display and camera. A browser fixture that copies the canvas into a simulated camera can validate a complete protocol round trip, but it bypasses lens, sensor, lighting and true display timing.
