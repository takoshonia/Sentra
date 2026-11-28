# sentra-fidelity

Measures selected observable Chrome profile fidelity against genuine OS captures. Node 22+, TypeScript, Playwright and the `pngjs` PNG decoder; no application/test/UI frameworks. No Chromium patches or proprietary font files.

## Clean-clone commands

```sh
cd sentra-fidelity
npm ci
# Install stock Chrome if absent; or set CHROME_PATH to a stock Chrome executable.
npx playwright install --with-deps chrome
npm run baseline
npm run profile -- windows
npm run score
```

The repository includes unchanged genuine Chrome-major-158 references, independent held-out repeats and frozen screenshot calibration, so these commands work without GitHub credentials when that Chrome major is installed. A different installed major is rejected: recapture all target OS baselines through CI and calibrate new controls rather than disguise a version mismatch.

`npm run baseline` captures stock Chrome with no platform/font/media overrides into `baselines/<os>/<full-version>/`. It refuses an existing directory; a repeat uses `npm run baseline -- --out runs/real-repeat-1`. `CHROME_PATH` selects an installed stock Chrome; Chromium is never silently substituted. Every run records full version, actual OS/build/architecture, profile settings, capture contract and source hashes. Each of 28 static offline HTML probes defines `window.__probe()`; output contains its JSON, every element box, visible text geometry and a screenshot. All app requests are restricted to the local probe server. Shared determinism controls are viewport 1280×900, DPR 1, disabled animation/caret, loaded fonts and fixed probe order.

`npm run profile -- windows` or `-- macos` applies the corresponding JSON profile, writes `runs/<profile>-<timestamp>/`, and records its target reference. `npm run score` uses the latest stock-host capture, latest profile and bundled target held-out repeat; it writes `report.json` and `report.html` under `reports/<profile-run>/`. Contexts and browser processes close on success/failure. A report's execution host is never inferred from its spoofed identity.

Explicit comparison:

```sh
npm run score -- --run RUN_DIR --baseline BASELINE_DIR --unprofiled STOCK_HOST_RUN --ceiling HELD_OUT_TARGET_REAL_RUN --calibration calibration.json --out reports/comparison
npm run baseline -- --out runs/real-repeat-1
npm run prove -- --repeat runs/real-repeat-1 --calibration calibration.json
npm run typecheck
npm run check
```

## Current measured results — Linux execution host

[Source CI run](https://github.com/takoshonia/Breakpoint/actions/runs/46160514893), capture/scoring source `f8376103a380cd05a746fb64211b2884c55fe4b5`. These are Linux-hosted observations, not the earlier Mac-host prototype numbers. No overall score is computed. Counts are observations across 28 fixtures, not independent real-world samples. Identity is reference-fitted; it is not independent validation of the OS or rendering.

### Linux → windows profile

Exact baseline/actual Chrome versions: `158.0.8127.89` / `158.0.8127.88`. [Full report and mismatch evidence](evidence/linux-profile-windows/report.html) · [JSON](evidence/linux-profile-windows/report.json).

| Category | Stock Linux → target | Profiled Linux → target | Held-out target real → real | Profile gain |
|---|---:|---:|---:|---:|
| layout | 80.61% (79/98) | 80.61% (79/98) | 100.00% (98/98) | +0.00 pp |
| text | 41.67% (5/12) | 41.67% (5/12) | 100.00% (12/12) | +0.00 pp |
| pixels | 7.14% (2/28) | 7.14% (2/28) | 100.00% (28/28) | +0.00 pp |
| identity | 75.00% (18/24) | 100.00% (24/24) | 100.00% (24/24) | +25.00 pp |
| input | 100.00% (40/40) | 100.00% (40/40) | 100.00% (40/40) | +0.00 pp |

Layout/text overlap: **19** rendered-box failures. **10** occur directly in text probes. Of all layout failures, **10** co-occur with different measured text geometry, **7** persist with matched text, and **2** have no comparable visible text measurement. Among matched-text boxes, layout passes **16/23**. This is conditioning/correlation, not proof that fonts caused the failures. Do not add layout and text failures together as independent defects.

Named mismatches (all fields; expected/actual values and images are in the linked report):

- `identity-client-hints` — pixels: `screenshot`.
- `identity-platform` — pixels: `screenshot`.
- `identity-touch` — pixels: `screenshot`.
- `identity-user-agent` — pixels: `screenshot`.
- `input-copy-control` — layout: `box.#source`, `box.#destination`.
- `input-copy-control` — pixels: `screenshot`.
- `input-copy-meta` — layout: `box.#source`, `box.#destination`.
- `input-copy-meta` — pixels: `screenshot`.
- `input-media-pointer` — pixels: `screenshot`.
- `input-media-preferences` — pixels: `screenshot`.
- `input-pointer-events` — pixels: `screenshot`.
- `input-profile-modifier` — layout: `box.#editor`.
- `input-profile-modifier` — pixels: `screenshot`.
- `input-select-all-control` — layout: `box.#editor`.
- `input-select-all-control` — pixels: `screenshot`.
- `input-select-all-meta` — layout: `box.#editor`.
- `input-select-all-meta` — pixels: `screenshot`.
- `layout-button` — layout: `width`.
- `layout-button` — pixels: `screenshot`.
- `layout-date` — layout: `box.#control`, `width`.
- `layout-date` — pixels: `screenshot`.
- `layout-default-spacing` — pixels: `screenshot`.
- `layout-line-height` — pixels: `screenshot`.
- `layout-root-scrollbar` — pixels: `screenshot`.
- `layout-scrollbar` — pixels: `screenshot`.
- `layout-select` — pixels: `screenshot`.
- `layout-text-input` — layout: `box.#control`, `width`.
- `layout-text-input` — pixels: `screenshot`.
- `text-arial` — pixels: `screenshot`.
- `text-emoji` — layout: `box.0:html`, `box.7:body`, `box.#sample`.
- `text-emoji` — pixels: `screenshot`.
- `text-emoji` — text: `width`, `height`.
- `text-helvetica` — pixels: `screenshot`.
- `text-monospace` — layout: `box.#sample`.
- `text-monospace` — pixels: `screenshot`.
- `text-monospace` — text: `width`.
- `text-segoe-ui` — layout: `box.0:html`, `box.7:body`, `box.#sample`.
- `text-segoe-ui` — pixels: `screenshot`.
- `text-segoe-ui` — text: `width`, `height`.
- `text-system-ui` — layout: `box.0:html`, `box.7:body`, `box.#sample`.
- `text-system-ui` — pixels: `screenshot`.
- `text-system-ui` — text: `width`, `height`.

Tuning: 6 candidates; scrollbar native/classic/overlay, plus declared/native generic font families where applicable. Pareto candidates: `candidate-windows-native-declared`, `candidate-windows-native-native`, `candidate-windows-classic-declared`, `candidate-windows-classic-native`, `candidate-windows-overlay-declared`, `candidate-windows-overlay-native`. [All category counts/configurations](evidence/tuning-linux-windows.json). This finite search does not establish a global optimum; profiles are fitted on these fixtures, not held-out apps.

### Linux → macos profile

Exact baseline/actual Chrome versions: `158.0.8127.89` / `158.0.8127.88`. [Full report and mismatch evidence](evidence/linux-profile-macos/report.html) · [JSON](evidence/linux-profile-macos/report.json).

| Category | Stock Linux → target | Profiled Linux → target | Held-out target real → real | Profile gain |
|---|---:|---:|---:|---:|
| layout | 84.69% (83/98) | 84.69% (83/98) | 100.00% (98/98) | +0.00 pp |
| text | 50.00% (6/12) | 50.00% (6/12) | 100.00% (12/12) | +0.00 pp |
| pixels | 3.57% (1/28) | 3.57% (1/28) | 100.00% (28/28) | +0.00 pp |
| identity | 70.83% (17/24) | 100.00% (24/24) | 100.00% (24/24) | +29.17 pp |
| input | 72.09% (31/43) | 67.44% (29/43) | 100.00% (40/40) | -4.65 pp |

Layout/text overlap: **15** rendered-box failures. **7** occur directly in text probes. Of all layout failures, **7** co-occur with different measured text geometry, **6** persist with matched text, and **2** have no comparable visible text measurement. Among matched-text boxes, layout passes **15/21**. This is conditioning/correlation, not proof that fonts caused the failures. Do not add layout and text failures together as independent defects.

Named mismatches (all fields; expected/actual values and images are in the linked report):

- `identity-client-hints` — pixels: `screenshot`.
- `identity-platform` — pixels: `screenshot`.
- `identity-touch` — pixels: `screenshot`.
- `identity-user-agent` — pixels: `screenshot`.
- `input-copy-control` — input: `pasted`, `events`, `events.0`, `events.1`.
- `input-copy-control` — layout: `box.#source`, `box.#destination`.
- `input-copy-control` — pixels: `screenshot`.
- `input-copy-meta` — input: `pasted`, `events.0`, `events.1`, `events`.
- `input-copy-meta` — layout: `box.#source`, `box.#destination`.
- `input-copy-meta` — pixels: `screenshot`.
- `input-media-pointer` — pixels: `screenshot`.
- `input-media-preferences` — pixels: `screenshot`.
- `input-pointer-events` — pixels: `screenshot`.
- `input-profile-modifier` — input: `start`, `selected`.
- `input-profile-modifier` — layout: `box.#editor`.
- `input-profile-modifier` — pixels: `screenshot`.
- `input-select-all-control` — input: `end`, `selected`.
- `input-select-all-control` — layout: `box.#editor`.
- `input-select-all-control` — pixels: `screenshot`.
- `input-select-all-meta` — input: `start`, `selected`.
- `input-select-all-meta` — layout: `box.#editor`.
- `input-select-all-meta` — pixels: `screenshot`.
- `layout-button` — layout: `width`.
- `layout-button` — pixels: `screenshot`.
- `layout-checkbox` — pixels: `screenshot`.
- `layout-date` — layout: `width`.
- `layout-date` — pixels: `screenshot`.
- `layout-default-spacing` — layout: `heading.font`, `paragraph.font`, `list.font`.
- `layout-default-spacing` — pixels: `screenshot`.
- `layout-line-height` — layout: `normal.font`, `paragraph.font`.
- `layout-line-height` — pixels: `screenshot`.
- `layout-root-scrollbar` — pixels: `screenshot`.
- `layout-scrollbar` — pixels: `screenshot`.
- `layout-select` — pixels: `screenshot`.
- `layout-text-input` — layout: `box.#control`, `width`.
- `layout-text-input` — pixels: `screenshot`.
- `text-arial` — pixels: `screenshot`.
- `text-emoji` — layout: `box.0:html`, `box.7:body`, `box.#sample`.
- `text-emoji` — pixels: `screenshot`.
- `text-emoji` — text: `width`, `height`.
- `text-helvetica` — layout: `box.#sample`.
- `text-helvetica` — pixels: `screenshot`.
- `text-helvetica` — text: `width`.
- `text-monospace` — layout: `box.#sample`.
- `text-monospace` — pixels: `screenshot`.
- `text-monospace` — text: `width`.
- `text-segoe-ui` — layout: `box.#sample`.
- `text-segoe-ui` — pixels: `screenshot`.
- `text-segoe-ui` — text: `width`.
- `text-system-ui` — layout: `box.#sample`.
- `text-system-ui` — pixels: `screenshot`.
- `text-system-ui` — text: `width`.

Tuning: 3 candidates; scrollbar native/classic/overlay, plus declared/native generic font families where applicable. Pareto candidates: `candidate-macos-native-native`, `candidate-macos-classic-native`, `candidate-macos-overlay-native`. [All category counts/configurations](evidence/tuning-linux-macos.json). This finite search does not establish a global optimum; profiles are fitted on these fixtures, not held-out apps.

## Controls, calibration and scoring

- Genuine Linux real-vs-real control: {"layout": {"passed": 98, "total": 98, "score": 100}, "text": {"passed": 12, "total": 12, "score": 100}, "pixels": {"passed": 28, "total": 28, "score": 100}, "identity": {"passed": 24, "total": 24, "score": 100}, "input": {"passed": 40, "total": 40, "score": 100}}. Negative control: **29** named layout/text/input mismatches against genuine Windows; identity alone cannot pass the negative control.
- **Layout:** positive-area rendered boxes in either run. x/y/width/height must each be within 1 CSS pixel. Missing/extra rendered boxes fail. Zero-area elements remain in the raw dump but do not pad the denominator. Layout-probe JSON is named diagnostic evidence, not extra scored boxes.
- **Text:** width/height only, 1 CSS pixel tolerance: 12 numeric observations across six text probes. Fixed sample strings and requested font names are diagnostics, not free scored passes.
- **Identity/input:** exact JSON leaf values. Missing/extra fields fail. Control/Meta select-all and copy/paste have separate fixed probes with distinct sentinels; another probe exercises the profile-selected modifier. Touch uses real Playwright browser input events, not a navigator JavaScript shim.
- **Pixels:** fixed per-pixel YIQ color-distance threshold 0.1. Per-probe pass cutoff is the largest changed-pixel count across three genuine repeats per OS, plus one physical pixel. **9 control pairs / 252 screenshot comparisons** calibrate cutoffs; repeat 4 on each target is held out for the ceiling. Calibration runs before any profiled capture in this CI run and reads no profile results. The old fixed-1%-viewport metric is retired.
- Observed largest control noise: **0 pixels**. Frozen calibration SHA-256: `83592e1580e2d81f131e0a1f514ecc0d1b735784f973a2980b5a1c362dd4495e`. [Calibration data](evidence/calibration.json), including reference hashes and per-probe cutoffs; code verifies the sidecar hash before scoring. This small calibration estimates fixture noise, not all production rendering variability.
- Overlap analysis conditions box layout on identical visible text and canvas width/ink-height agreement within 1 CSS pixel. Hidden element content and non-text input values (checkbox/range/date) are not presented as rendered text measurements. Each report contains the per-element conditioning list. No causality claim or combined score.

All profile reports show actual Linux host plus stock/profiled/held-out-real columns with counts. HTML includes expected/actual/diff PNGs, including nonzero differences below cutoff. Residual differences are listed as `notSimulable`: not reproduced by the declared flags/CDP search, not a universal impossibility claim. Probe/capture errors are measurement errors, never app defects.

## CI and immutable references

`.github/workflows/baseline.yml` uses Windows/macOS/Ubuntu hosted OSes and stock Chrome. Each captures a baseline and four independent repeats. The Linux comparison job calibrates on repeats 1–3, checks a fresh real Linux run, scores the negative control, then captures/scores/tunes both profiles. Repeat 4 supplies the independent target ceiling. Exact versions, capture contract and probe hashes must match the declared comparison rules; different Chrome majors or suites stop scoring.

`reference-baselines/` and `reference-ceilings/` contain unmodified copies of genuine CI artifacts. Their provenance and SHA256SUMS are included. Local captures take precedence only when they match the active contract/suite/major. Earlier development captures are not rewritten. No baseline is edited to improve a profile score; a changed measurement contract requires fresh captures. Source text hashes normalize CRLF/LF to prevent Windows checkout from falsely looking like a different probe suite.

```sh
# From repository root: inspect/re-run the workflow already registered by the branch push.
gh run list --branch feat/sentra-fidelity-20261128
gh run rerun 46160514893
gh run watch RUN_ID --exit-status
gh run download RUN_ID --name fidelity-linux --dir /tmp/fidelity-linux
gh run download RUN_ID --name fidelity-windows --dir /tmp/fidelity-windows
gh run download RUN_ID --name fidelity-macos --dir /tmp/fidelity-macos
gh run download RUN_ID --name fidelity-comparisons --dir /tmp/fidelity-comparisons
```

For new analysis, keep artifacts separated and run `npx tsx src/calibrate.ts REFERENCES_DIR NEW_CALIBRATION.json` before profile captures; references must contain `fidelity-<os>/baselines/...` and `runs/repeat-real-1..4/`. Existing calibration files cannot be overwritten. `npx tsx src/import-baselines.ts ARTIFACT_BASELINES_DIR` refuses to overwrite local baseline folders. Once the workflow is on the default branch, `gh workflow run baseline.yml --ref BRANCH` is also available. No push to main or merge is needed for this feature branch's push-triggered workflow.

## Limits

Static offline development fixtures, not arbitrary apps or a whole-OS fidelity percentage. No Windows/macOS kernel/API compatibility, native dialogs, GPU equivalence, browser extensions, real touch hardware, Safari/WebKit, Firefox, Android or iOS. Headless results do not establish headed desktop fidelity. No proprietary fonts are redistributed; missing Segoe UI/Helvetica/system/emoji fonts and native rasterization can remain host-specific. Generic font-family and scrollbar controls may produce no improvement. Identity is deliberately fitted from a reference and can reach 100% without matching fonts/input.

Scores apply to this **(Linux host, profile, Chrome versions, OS reference, fixture suite, calibration)** tuple. Browser patch versions and OS/font updates can still change results within a Chrome major. These are small dependent fixture counts, not a statistical population estimate. Profile tuning on the same fixtures can overfit; no held-out application validation or performance/financial savings are claimed. A separate local Mac smoke run verifies portability but is not the Linux fidelity claim.


## Windows-layout: Linux Docker font layout layer

Run `./tools/windows-layout https://example.com ./windows-layout/results/example` from this directory. It builds pinned Chrome/Linux, checks all eight identity surfaces, opens the URL, and returns `results.json` plus `fonts.json`. HTTP fonts are patched by SHA256 cache; patch failures preserve original responses. Missing requested fonts mark affected elements `layout not reliable`.

This layer reproduces selected Windows vertical font metrics and family choices. It does not reproduce pixels, Windows native controls, missing licensed fonts, macOS, or an entire Windows OS. Segoe UI/system-ui use renamed, patched Selawik; this remains a substitute. Microsoft core fonts download at build time and are not committed. Inlined `data:` fonts are not intercepted; target service workers are blocked to prevent fonts bypassing interception.

[Usage, implementation, evidence and limits](windows-layout/README.md). [Genuine Windows CI](https://github.com/takoshonia/Breakpoint/actions/runs/46178912890). Frozen existing baselines, probes and thresholds are unchanged.

| Set | Stock layout | windows-layout | Windows ceiling | Stock text | windows-layout text | Windows ceiling text |
|---|---:|---:|---:|---:|---:|---:|
| Tuning | 140/185 | 156/185 | 185/185 | 71/93 | 79/93 | 93/93 |
| Held-out | 36/51 | 44/51 | 51/51 | 38/48 | 42/48 | 48/48 |
| Eight web fonts | 28/32 | 32/32 | 32/32 | 23/24 | 24/24 | 24/24 |
| Typo-bit control | 4/4 | 4/4 | 4/4 | 3/3 | 3/3 | 3/3 |

Counts are observations, not independent bugs or whole-OS fidelity. No overall percentage is claimed. Every remaining layout/text miss is listed in [the report](windows-layout/evidence/report.md); unisolated causal explanations are labelled hypotheses.
