"""Generate separately scored OFL web-font probes and a synthetic typo-bit control."""
import hashlib
import importlib.util
import json
from pathlib import Path
from fontTools.ttLib import TTFont

root = Path(__file__).resolve().parents[1] / 'windows-layout/probes'
spec = importlib.util.spec_from_file_location('metrics', Path(__file__).with_name('patch-metrics.py'))
metrics = importlib.util.module_from_spec(spec)
spec.loader.exec_module(metrics)
manifest = json.loads((root / 'fonts-manifest.json').read_text())
records = []
for index, record in enumerate(manifest['fonts']):
    source = root / 'fonts' / record['file']
    if hashlib.sha256(source.read_bytes()).hexdigest() != record['sha256']:
        raise ValueError('OFL source checksum mismatch: ' + str(source))
    with TTFont(source) as font:
        hhea, os2 = font['hhea'], font['OS/2']
        record = {**record, 'hhea': [hhea.ascent, hhea.descent, hhea.lineGap], 'win': [os2.usWinAscent, -os2.usWinDescent], 'typo': [os2.sTypoAscender, os2.sTypoDescender, os2.sTypoLineGap], 'useTypoMetrics': bool(os2.fsSelection & 128), 'unitsPerEm': font['head'].unitsPerEm}
    records.append(record)
    name = f'text-webfont-{index + 1}'
    (root / (name + '.html')).write_text('''<!doctype html><meta charset="utf-8"><meta name="category" content="text"><style>
@font-face{font-family:Probe;src:url('fonts/FILE')}body{margin:20px}#sample{font:32px Probe;display:inline-block;width:220px}#following{font:16px Arial}
</style><div id="sample">AV To Wa ffi 0123456789 The quick brown fox jumps over the lazy dog.</div><div id="following">Following block</div><script>
window.__probe=async()=>{await document.fonts.load('32px Probe');await document.fonts.ready;if(!document.fonts.check('32px Probe'))throw Error('web font not loaded');const e=document.querySelector('#sample'),b=e.getBoundingClientRect(),r=document.createRange();r.selectNodeContents(e);return {width:b.width,height:b.height,lineCount:new Set([...r.getClientRects()].map(r=>r.top)).size};};
</script>'''.replace('FILE', record['file']))
if sum(record['hhea'][:2] != record['win'] for record in records) < 4:
    raise ValueError('Need at least four disagreeing OFL fonts')
# This derivative is generated, renamed, and distributed with the original OFL.
source = root / 'fonts' / manifest['fonts'][0]['file']
control = root / 'fonts/typo-control.ttf'
metrics.patch(source, control, 'Sentra Typo Control')
with TTFont(control, recalcTimestamp=False) as font:
    font['OS/2'].version = max(4, font['OS/2'].version)
    font['OS/2'].fsSelection |= 128
    font['hhea'].ascent, font['hhea'].descent, font['hhea'].lineGap = 1600, -400, 123
    font['OS/2'].usWinAscent, font['OS/2'].usWinDescent = 2200, 600
    font['OS/2'].sTypoAscender, font['OS/2'].sTypoDescender, font['OS/2'].sTypoLineGap = 1500, -500, 50
    font.save(control)
(root / 'text-typo-control.html').write_text((root / 'text-webfont-1.html').read_text().replace(manifest['fonts'][0]['file'], 'typo-control.ttf'))
(root / 'metrics-manifest.json').write_text(json.dumps({'fonts': records, 'typoControl': {'hhea': [1600, -400, 123], 'win': [2200, -600], 'typo': [1500, -500, 50], 'unitsPerEm': records[0]['unitsPerEm']}}, indent=2) + '\n')
