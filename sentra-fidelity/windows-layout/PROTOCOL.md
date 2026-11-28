# Windows-layout measurement registration

Registered before reading new genuine Windows results. No tuning on held-out.

- Linux Docker amd64 only. Base Node image digest and Chrome 158.0.8127.88 package checksum pinned in Dockerfile. Native CI uses the same Chrome version on genuine windows-latest. Record OS, architecture, actual Chrome version, launch arguments, image ID and source revision in captures.
- Full frozen v2 suite, split.json and probe files unchanged. Score tuning and heldOut separately using the existing one CSS-pixel box/text tolerance and exact line counts. No pixels scored and no calibrated pixel thresholds changed.
- Eight original OFL fonts are a separate webfonts set, never pooled with existing denominators. At least four hhea/win disagreements required before capture. A ninth, renamed OFL derivative with distinct hhea, win, and typo metrics tests USE_TYPO_METRICS; report separately.
- Stock is the original pinned v2 Linux image with its ordinary default fonts. Candidate is windows-layout with Microsoft core fonts, renamed Selawik and HTTP font patching. This compares the whole proposed layer, not metric-only causal attribution.
- Two fresh genuine Windows repetitions: repeat-0 reference, repeat-1 real-vs-real ceiling. These are new reference artifacts; existing baselines and thresholds remain untouched.
- No assumptions about USE_TYPO_METRICS. Initial implementation is explicit unsupported/byte no-op. Only implement a rule after Windows CI measurements of the distinct-metrics control; record the result and justification.
- Save every layout/text mismatch with reference and actual values. Missing requested fonts and native controls are known limitations. A cause is a hypothesis unless isolated by intervention or a specifically measured metric difference; report unknowns rather than inventing explanations.
- Web-font capture must prove the font actually loaded using CSS.getPlatformFontsForNode; a font load error is infrastructure failure, not layout pass.

## Implementation correction before final measurement

The initial candidate had a working fontconfig system-ui alias but Chrome bypassed it and selected DejaVu Sans for CSS system-ui. Font proof, not scores, exposed this implementation failure. Added Chromium's existing documented `--system-font-family=Sentra Layout Sans` switch; a CDP assertion now requires the actual face on the system-ui node. This is a required-mechanism correction after viewing provisional held-out output, not a choice between tuned profiles. The earlier provisional candidate is retained separately and excluded from final results. Full suite is rerun after the correction; no further parameter selection follows.

## Identity gate correction

A subsequent candidate stopped before capture with a shared-worker identity mismatch (7/8). The existing auto-attach controller could finish initialization after the preflight had already read the worker. Added explicit per-target initialized records and a barrier before dedicated/shared/service-worker reads. Three subsequent independent URL runs passed 8/8. Gate scope is post-initialization consistency; worker startup identity is not guaranteed. This changes synchronization, not expected identity values or layout/text thresholds. The failed run is retained locally and excluded from score denominators.

## Resource and shutdown constraint

After the user requested thermal restraint, remaining jobs are sequential and capped at one Docker CPU and 3 GiB. The final report records shutdown of the development servers and Docker Desktop. Thermal checks use macOS pmset warning state, not a measured hardware temperature.

## Final validation moved to CI

The user quit Docker during the final local rerun. Docker was not restarted. The interrupted local attempt is excluded. The existing baseline workflow now also builds stock and candidate Linux images on ubuntu-latest, runs both suites sequentially, the explicit font unit tests, routing integration, typecheck and final URL CLI, then archives geometry/font evidence. New genuine Windows captures and the Linux runs share the same source revision and pinned Chrome version. No new profile tuning is allowed.
