# Windows-layout measured results

Same pinned Chrome version; frozen v2 split and one CSS-pixel thresholds. Counts overlap: no overall fidelity score. No pixel comparison.

| Set | Stock layout | Layer layout | Ceiling layout | Stock text | Layer text | Ceiling text |
|---|---:|---:|---:|---:|---:|---:|
| tuning | 140/185 | 156/185 | 185/185 | 71/93 | 79/93 | 93/93 |
| heldOut | 36/51 | 44/51 | 51/51 | 38/48 | 42/48 | 48/48 |
| webfonts | 28/32 | 32/32 | 32/32 | 23/24 | 24/24 | 24/24 |
| typoControl | 4/4 | 4/4 | 4/4 | 3/3 | 3/3 | 3/3 |

## Every remaining layer miss

Causes marked hypothesis/unknown are not experimentally established root causes. Exact reference/actual geometry is in measurements.json.

- tuning: layout / input-copy-control / #source: hypothesis: Native control geometry remains Linux; causal contribution has not been isolated
- tuning: layout / input-copy-control / #destination: hypothesis: Native control geometry remains Linux; causal contribution has not been isolated
- tuning: layout / input-copy-meta / #source: hypothesis: Native control geometry remains Linux; causal contribution has not been isolated
- tuning: layout / input-copy-meta / #destination: hypothesis: Native control geometry remains Linux; causal contribution has not been isolated
- tuning: layout / input-profile-modifier / #editor: hypothesis: Native control geometry remains Linux; causal contribution has not been isolated
- tuning: layout / input-select-all-control / #editor: hypothesis: Native control geometry remains Linux; causal contribution has not been isolated
- tuning: layout / input-select-all-meta / #editor: hypothesis: Native control geometry remains Linux; causal contribution has not been isolated
- tuning: layout / layout-date / #control: hypothesis: Native control geometry remains Linux; causal contribution has not been isolated
- tuning: layout / layout-text-input / #control: hypothesis: Native control geometry remains Linux; causal contribution has not been isolated
- tuning: layout / layout-v2-button / 0:html: hypothesis: Measured font selection differs: Windows [Arial, Sylfaen] versus candidate [Arial, DejaVu Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- tuning: layout / layout-v2-button / 6:body: hypothesis: Measured font selection differs: Windows [Arial, Sylfaen] versus candidate [Arial, DejaVu Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- tuning: layout / layout-v2-button / #sample: hypothesis: Measured font selection differs: Windows [Arial, Sylfaen] versus candidate [Arial, DejaVu Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- tuning: layout / layout-v2-input / #sample: hypothesis: Measured font selection differs: Windows [Arial, Sylfaen] versus candidate [Arial, DejaVu Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- tuning: layout / text-emoji / #sample: hypothesis: Measured font selection differs: Windows [Segoe UI, Segoe UI Emoji] versus candidate [DejaVu Sans, Sentra Layout Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- tuning: text / text-emoji / width: hypothesis: Measured font selection differs: Windows [Segoe UI, Segoe UI Emoji] versus candidate [DejaVu Sans, Sentra Layout Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- tuning: layout / text-monospace / #sample: observed: Frozen probe quotes the generic name, making it a named-family request. Windows falls back to Times New Roman; Linux fontconfig resolves that name through the requested alias. Probe unchanged.
- tuning: text / text-monospace / width: observed: Frozen probe quotes the generic name, making it a named-family request. Windows falls back to Times New Roman; Linux fontconfig resolves that name through the requested alias. Probe unchanged.
- tuning: layout / text-v2-default-sans-serif / 0:html: hypothesis: Measured font selection differs: Windows [Arial, Sylfaen] versus candidate [Arial, DejaVu Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- tuning: layout / text-v2-default-sans-serif / 6:body: hypothesis: Measured font selection differs: Windows [Arial, Sylfaen] versus candidate [Arial, DejaVu Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- tuning: layout / text-v2-default-sans-serif / #sample: hypothesis: Measured font selection differs: Windows [Arial, Sylfaen] versus candidate [Arial, DejaVu Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- tuning: text / text-v2-default-sans-serif / width: hypothesis: Measured font selection differs: Windows [Arial, Sylfaen] versus candidate [Arial, DejaVu Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- tuning: text / text-v2-default-sans-serif / height: hypothesis: Measured font selection differs: Windows [Arial, Sylfaen] versus candidate [Arial, DejaVu Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- tuning: layout / text-v2-default-serif / 0:html: hypothesis: Measured font selection differs: Windows [Sylfaen, Times New Roman] versus candidate [DejaVu Sans, Times New Roman]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- tuning: layout / text-v2-default-serif / 6:body: hypothesis: Measured font selection differs: Windows [Sylfaen, Times New Roman] versus candidate [DejaVu Sans, Times New Roman]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- tuning: layout / text-v2-default-serif / #sample: hypothesis: Measured font selection differs: Windows [Sylfaen, Times New Roman] versus candidate [DejaVu Sans, Times New Roman]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- tuning: text / text-v2-default-serif / width: hypothesis: Measured font selection differs: Windows [Sylfaen, Times New Roman] versus candidate [DejaVu Sans, Times New Roman]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- tuning: text / text-v2-default-serif / height: hypothesis: Measured font selection differs: Windows [Sylfaen, Times New Roman] versus candidate [DejaVu Sans, Times New Roman]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- tuning: layout / text-v2-segoe-ui-12-400 / #sample: hypothesis: Measured font selection differs: Windows [Segoe UI] versus candidate [Sentra Layout Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- tuning: text / text-v2-segoe-ui-12-400 / width: hypothesis: Measured font selection differs: Windows [Segoe UI] versus candidate [Sentra Layout Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- tuning: layout / text-v2-segoe-ui-12-700 / #sample: hypothesis: Measured font selection differs: Windows [Segoe UI] versus candidate [Sentra Layout Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- tuning: text / text-v2-segoe-ui-12-700 / width: hypothesis: Measured font selection differs: Windows [Segoe UI] versus candidate [Sentra Layout Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- tuning: layout / text-v2-segoe-ui-16-400 / #sample: hypothesis: Measured font selection differs: Windows [Segoe UI] versus candidate [Sentra Layout Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- tuning: text / text-v2-segoe-ui-16-400 / width: hypothesis: Measured font selection differs: Windows [Segoe UI] versus candidate [Sentra Layout Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- tuning: layout / text-v2-segoe-ui-24-400 / #sample: hypothesis: Measured font selection differs: Windows [Segoe UI] versus candidate [Sentra Layout Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- tuning: text / text-v2-segoe-ui-24-400 / width: hypothesis: Measured font selection differs: Windows [Segoe UI] versus candidate [Sentra Layout Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- tuning: layout / text-v2-segoe-ui-24-700 / #sample: hypothesis: Measured font selection differs: Windows [Segoe UI] versus candidate [Sentra Layout Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- tuning: text / text-v2-segoe-ui-24-700 / width: hypothesis: Measured font selection differs: Windows [Segoe UI] versus candidate [Sentra Layout Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- tuning: layout / text-v2-system-ui-12-400 / #sample: hypothesis: Measured font selection differs: Windows [Segoe UI] versus candidate [Sentra Layout Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- tuning: text / text-v2-system-ui-12-400 / width: hypothesis: Measured font selection differs: Windows [Segoe UI] versus candidate [Sentra Layout Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- tuning: layout / text-v2-system-ui-12-700 / #sample: hypothesis: Measured font selection differs: Windows [Segoe UI] versus candidate [Sentra Layout Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- tuning: text / text-v2-system-ui-12-700 / width: hypothesis: Measured font selection differs: Windows [Segoe UI] versus candidate [Sentra Layout Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- tuning: layout / text-v2-system-ui-16-700 / #sample: hypothesis: Measured font selection differs: Windows [Segoe UI] versus candidate [Sentra Layout Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- tuning: text / text-v2-system-ui-16-700 / width: hypothesis: Measured font selection differs: Windows [Segoe UI] versus candidate [Sentra Layout Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- heldOut: layout / layout-v2-select / #sample: hypothesis: Measured font selection differs: Windows [Arial, Sylfaen] versus candidate [Arial, DejaVu Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- heldOut: layout / text-v2-default-cursive / #sample: hypothesis: Measured font selection differs: Windows [Comic Sans MS, Sylfaen] versus candidate [Comic Sans MS, DejaVu Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- heldOut: text / text-v2-default-cursive / width: hypothesis: Measured font selection differs: Windows [Comic Sans MS, Sylfaen] versus candidate [Comic Sans MS, DejaVu Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- heldOut: layout / text-v2-default-monospace / #sample: hypothesis: Measured font selection differs: Windows [Consolas, Sylfaen] versus candidate [Courier New, DejaVu Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- heldOut: text / text-v2-default-monospace / width: hypothesis: Measured font selection differs: Windows [Consolas, Sylfaen] versus candidate [Courier New, DejaVu Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- heldOut: layout / text-v2-segoe-ui-16-700 / #sample: hypothesis: Measured font selection differs: Windows [Segoe UI] versus candidate [Sentra Layout Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- heldOut: text / text-v2-segoe-ui-16-700 / width: hypothesis: Measured font selection differs: Windows [Segoe UI] versus candidate [Sentra Layout Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- heldOut: layout / text-v2-system-ui-16-400 / #sample: hypothesis: Measured font selection differs: Windows [Segoe UI] versus candidate [Sentra Layout Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- heldOut: text / text-v2-system-ui-16-400 / width: hypothesis: Measured font selection differs: Windows [Segoe UI] versus candidate [Sentra Layout Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- heldOut: layout / text-v2-system-ui-24-400 / #sample: hypothesis: Measured font selection differs: Windows [Segoe UI] versus candidate [Sentra Layout Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- heldOut: text / text-v2-system-ui-24-400 / width: hypothesis: Measured font selection differs: Windows [Segoe UI] versus candidate [Sentra Layout Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- heldOut: layout / text-v2-system-ui-24-700 / #sample: hypothesis: Measured font selection differs: Windows [Segoe UI] versus candidate [Sentra Layout Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
- heldOut: text / text-v2-system-ui-24-700 / width: hypothesis: Measured font selection differs: Windows [Segoe UI] versus candidate [Sentra Layout Sans]. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.
