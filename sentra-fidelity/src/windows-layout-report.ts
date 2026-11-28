import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { root } from './common.js';
import type { Run, Json } from './types.js';

interface Counts { passed: number; total: number }
interface Miss { category: 'layout' | 'text'; probe: string; field: string; expected: unknown; actual: unknown; cause: string; causeStatus: 'observed' | 'hypothesis' | 'unknown' }
interface Pair { layout: Counts; text: Counts; misses: Miss[] }
interface Split { tuning: string[]; heldOut: string[] }
interface PairOptions { reference: Run; actual: Run; names: Set<string>; fonts?: FontReport }
interface FontReport { missingFamilies: string[]; elements: { frame: string; families: string[] }[] }
const base = resolve(process.argv[2] ?? 'windows-layout/results');
const load = async (path: string): Promise<Run> => JSON.parse(await readFile(resolve(path, 'run.json'), 'utf8')) as Run;
function flatten(value: Json, prefix = ''): Map<string, Json> {
  const result = new Map<string, Json>();
  if (value !== null && typeof value === 'object') for (const [key, child] of Object.entries(value)) for (const [field, leaf] of flatten(child, prefix ? prefix + '.' + key : key)) result.set(field, leaf);
  else result.set(prefix, value);
  return result;
}
function compare({ reference, actual, names, fonts }: PairOptions): Pair {
  if (reference.chromeVersion !== actual.chromeVersion || reference.suiteHash !== actual.suiteHash || reference.captureContract !== actual.captureContract) throw new Error('Incompatible captures: Chrome version, suite hash or capture contract');
  const result: Pair = { layout: { passed: 0, total: 0 }, text: { passed: 0, total: 0 }, misses: [] };
  function cause(probe: string): Pick<Miss, 'cause' | 'causeStatus'> {
    if (probe === 'text-monospace' || probe === 'text-system-ui') return { cause: 'Frozen probe quotes the generic name, making it a named-family request. Windows falls back to Times New Roman; Linux fontconfig resolves that name through the requested alias. Probe unchanged.', causeStatus: 'observed' };
    function used(run: Run): string[] {
      const record = run as Run & { fontProof?: { probe: string; fonts: { fonts: { familyName: string }[] }[] }[] };
      return [...new Set(record.fontProof?.find(proof => proof.probe === probe)?.fonts.flatMap(node => node.fonts.map(font => font.familyName)) ?? [])].sort();
    }
    const wanted = used(reference), selected = used(actual);
    if (wanted.length && selected.length && JSON.stringify(wanted) !== JSON.stringify(selected)) return { cause: 'Measured font selection differs: Windows [' + wanted.join(', ') + '] versus candidate [' + selected.join(', ') + ']. Substitute/missing-glyph metrics are not equivalent; contribution to each box not isolated.', causeStatus: 'hypothesis' };
    const missing = fonts?.elements.filter(element => new URL(element.frame).pathname.endsWith('/' + probe + '.html')).flatMap(element => element.families) ?? [];
    if (missing.length) return { cause: 'Requested font unavailable: ' + [...new Set(missing)].join(', ') + '; fallback is observed, contribution to this mismatch not isolated', causeStatus: 'hypothesis' };
    if (/input|select|button|textarea|date|control/.test(probe)) return { cause: 'Native control geometry remains Linux; causal contribution has not been isolated', causeStatus: 'hypothesis' };
    if (/segoe|system-ui/.test(probe)) return { cause: 'Sentra Layout Sans substitutes for Segoe UI; metrics patch does not make outlines/advances equivalent', causeStatus: 'hypothesis' };
    return { cause: 'Unresolved: recorded geometry differs; font metrics, shaping or fallback requires an isolated follow-up', causeStatus: 'unknown' };
  }
  function count(category: 'layout' | 'text', pass: boolean, probe: string, field: string, expected: unknown, value: unknown): void {
    result[category].total++;
    if (pass) result[category].passed++;
    else result.misses.push({ category, probe, field, expected, actual: value, ...cause(probe) });
  }
  for (const expected of reference.observations.filter(observation => names.has(observation.probe + '.html'))) {
    const observed = actual.observations.find(observation => observation.probe === expected.probe);
    if (!observed || observed.error || expected.error) throw new Error('Capture failure, cannot score: ' + expected.probe + ': ' + (observed?.error ?? expected.error ?? 'missing'));
    const boxes = new Map(observed.boxes.map(box => [box.key, box]));
    for (const box of expected.boxes) {
      const value = boxes.get(box.key); boxes.delete(box.key);
      if (box.box.width * box.box.height === 0 && (!value || value.box.width * value.box.height === 0)) continue;
      count('layout', Boolean(value && (['x', 'y', 'width', 'height'] as const).every(key => Math.abs(box.box[key] - value.box[key]) <= 1)), expected.probe, box.key, box.box, value?.box ?? null);
    }
    for (const box of boxes.values()) if (box.box.width && box.box.height) count('layout', false, expected.probe, 'extra:' + box.key, null, box.box);
    if (expected.category === 'text') {
      const left = flatten(expected.value), right = flatten(observed.value);
      for (const key of new Set([...left.keys(), ...right.keys()])) {
        const value = left.get(key), measured = right.get(key);
        // Existing v2 text score: numeric leaves only, exact line count, <=1px other metrics.
        if (typeof value !== 'number' || typeof measured !== 'number') continue;
        count('text', key.toLowerCase().includes('linecount') ? value === measured : Math.abs(value - measured) <= 1, expected.probe, key, value, measured);
      }
    }
  }
  return result;
}
const splitBytes = await readFile(resolve(root, 'analysis/font-and-capture-experiments/split.json'));
if (createHash('sha256').update(splitBytes).digest('hex') !== (await readFile(resolve(root, 'analysis/font-and-capture-experiments/split.json.sha256'), 'utf8')).trim()) throw new Error('Frozen split changed');
const split = JSON.parse(splitBytes.toString()) as Split;
const sections: Record<string, Record<string, Pair>> = {};
for (const suite of ['full', 'webfonts']) {
  const reference = await load(resolve(base, 'native', suite, 'repeat-0'));
  const ceiling = await load(resolve(base, 'native', suite, 'repeat-1'));
  const stock = await load(resolve(base, 'stock', suite, 'repeat-0'));
  const profile = await load(resolve(base, 'profile', suite, 'repeat-0'));
  if (reference.hostOs !== 'windows' || ceiling.hostOs !== 'windows' || profile.hostOs !== 'linux' || stock.hostOs !== 'linux') throw new Error('Wrong host provenance');
  const fonts = JSON.parse(await readFile(resolve(base, 'profile', suite, 'repeat-0/fonts.json'), 'utf8')) as FontReport;
  for (const set of suite === 'full' ? ['tuning', 'heldOut'] as const : ['webfonts', 'typoControl'] as const) {
    const names = new Set(set === 'tuning' || set === 'heldOut' ? split[set] : reference.observations.filter(observation => set === 'webfonts' ? observation.probe.startsWith('text-webfont-') : observation.probe === 'text-typo-control').map(observation => observation.probe + '.html'));
    sections[set] = { stock: compare({ reference, actual: stock, names }), windowsLayout: compare({ reference, actual: profile, names, fonts }), realVsReal: compare({ reference, actual: ceiling, names }) };
    if (suite === 'webfonts') {
      for (const capture of [reference, stock, profile, ceiling]) {
        const evidence = capture as Run & { fontProof: { probe: string; fonts: { fonts: { isCustomFont: boolean }[] }[] }[] };
        for (const observation of capture.observations) if (!evidence.fontProof.find(proof => proof.probe === observation.probe)?.fonts.some(node => node.fonts.some(font => font.isCustomFont))) throw new Error('Web font fallback invalidates proof: ' + observation.probe);
      }
    }
  }
}
const lines = ['# Windows-layout measured results', '', 'Same pinned Chrome version; frozen v2 split and one CSS-pixel thresholds. Counts overlap: no overall fidelity score. No pixel comparison.', '', '| Set | Stock layout | Layer layout | Ceiling layout | Stock text | Layer text | Ceiling text |', '|---|---:|---:|---:|---:|---:|---:|'];
const ratio = (counts: Counts): string => `${counts.passed}/${counts.total}`;
for (const [set, results] of Object.entries(sections)) lines.push(`| ${set} | ${ratio(results.stock!.layout)} | ${ratio(results.windowsLayout!.layout)} | ${ratio(results.realVsReal!.layout)} | ${ratio(results.stock!.text)} | ${ratio(results.windowsLayout!.text)} | ${ratio(results.realVsReal!.text)} |`);
lines.push('', '## Every remaining layer miss', '', 'Causes marked hypothesis/unknown are not experimentally established root causes. Exact reference/actual geometry is in measurements.json.', '');
for (const [set, results] of Object.entries(sections)) for (const miss of results.windowsLayout!.misses) lines.push(`- ${set}: ${miss.category} / ${miss.probe} / ${miss.field}: ${miss.causeStatus}: ${miss.cause}`);
await mkdir(resolve(base, '..'), { recursive: true });
await writeFile(resolve(base, 'measurements.json'), JSON.stringify({ thresholds: { boxCssPx: 1, textCssPx: 1, lineCount: 'exact' }, sections }, null, 2) + '\n');
await writeFile(resolve(base, 'report.md'), lines.join('\n') + '\n');
console.log(lines.slice(0, 11).join('\n'));
