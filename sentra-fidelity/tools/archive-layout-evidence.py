"""Archive geometry/font evidence, without screenshots or proprietary font data."""
import hashlib
import json
import os
import shutil
from pathlib import Path

root = Path(__file__).resolve().parents[1]
results = root / 'windows-layout/results'
evidence = root / 'windows-layout/evidence'
evidence.mkdir(parents=True, exist_ok=True)
provenance = {'nativeWorkflow': os.environ.get('SENTRA_NATIVE_WORKFLOW', 'https://github.com/takoshonia/Breakpoint/actions/runs/46177229883'), 'baseRevision': 'eecffd07e0deaba72a7c76d47b1476ffb4723852', 'captureFiles': {}, 'note': 'Layout/text evidence only. Screenshots are intentionally not archived or scored. Full native artifact remains on the linked CI run.'}
for mode in ['native', 'stock', 'profile']:
    for suite in ['full', 'webfonts']:
        for repeat in range(2 if mode == 'native' else 1):
            relative = Path(mode) / suite / f'repeat-{repeat}'
            source = results / relative
            target = evidence / 'captures' / relative
            target.mkdir(parents=True, exist_ok=True)
            for name in ['run.json', 'fonts.json', 'identity-preflight.json']:
                path = source / name
                if path.exists():
                    shutil.copyfile(path, target / name)
                    provenance['captureFiles'][str(relative / name)] = hashlib.sha256(path.read_bytes()).hexdigest()
for name in ['measurements.json', 'report.md']:
    shutil.copyfile(results / name, evidence / name)
shutil.copyfile(root / 'tools/typo-metrics-evidence.json', evidence / 'typo-metrics.json')
shutil.copyfile(root / 'windows-layout/probes/metrics-manifest.json', evidence / 'metrics-manifest.json')
(evidence / 'provenance.json').write_text(json.dumps(provenance, indent=2) + '\n')
