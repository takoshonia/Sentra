# Final validation

Passed: https://github.com/takoshonia/Breakpoint/actions/runs/46178912890

Tested runtime source: `66264f543b0373d23be462b4c0b0aee8d5c5babb`. Later commits contain archived evidence/documentation only.

- Genuine x64 Windows: two fresh 74-probe captures and two fresh nine-web-font captures; zero capture errors. Exact Chrome 158.0.8127.88.
- Linux Docker: stock and windows-layout, each full 74-probe suite and eight OFL web fonts plus one typo-bit control; zero capture errors. Same exact Chrome and source commit.
- `python3 -m unittest discover -s tools/tests -v`: 5 tests passed; TTF, OTF/CFF, WOFF, WOFF2, idempotence, advances, matching tables, measured typo-bit preservation, family rename.
- `node --import tsx tools/test-font-routing.ts`: passed actual browser sanitizer, SHA256-cache replay, malformed-original fallback, missing-family marks and actual system-ui face assertion.
- `npx tsc -p tsconfig.windows-layout.json --noEmit`: passed.
- Final Docker URL command on example.com: HTTP success, 8/8 identity gate, results.json and fonts.json produced.
- `node --import tsx src/windows-layout-report.ts`: passed exact-version, suite-hash, capture-contract and custom-font evidence checks; generated passed/total counts and every remaining mismatch without pixel scoring.
- Archived capture SHA256s: 18/18 verified; replaying archived geometry exactly reproduces report.md and measurements.json.
- `git diff --check`: passed. Frozen original probes, split and thresholds/baselines unchanged.

The 56 remaining layout/text misses (43 tuning, 13 held-out) are all listed in report.md and measurements.json. Missing/substitute selected fonts and Linux native controls are recorded explanations; where no intervention isolated a root cause, it is explicitly a hypothesis. Those misses remain failures and are not removed from denominators.

Not run: full monorepo unit tests, native Linux bare-metal, headed mode, other browsers/versions, real-application quality benchmark, pixel comparison, or exhaustive causal interventions for every remaining miss. The final local rerun was interrupted by Docker shutdown and is not counted; final CI completed successfully. This is not a whole-OS or VMware-equivalence measurement.

Local shutdown details and the remaining unrelated editor preview are documented in ../OPERATIONS.md.
