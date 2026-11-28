import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, writeFile, mkdtemp, rm, rename } from 'node:fs/promises';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import type { BrowserContext, Page } from 'playwright';
import { root } from './common.js';

const execute = promisify(execFile);
interface FontRecord { url: string; sha256?: string; status: 'patched' | 'unchanged' | 'failed'; reason: string; outputSha256?: string }
interface UnreliableElement { frame: string; selector: string; families: string[]; reliability: 'layout not reliable' }
interface FontAudit { schema: 1; patched: FontRecord[]; unchanged: FontRecord[]; failures: FontRecord[]; missingFamilies: string[]; elements: UnreliableElement[]; limits: string[] }
interface PatchResult { status: 'patched' | 'unchanged'; reason: string; outputSha256: string }
interface InstallOptions { context: BrowserContext; cacheDirectory: string }
interface FontLayer { audit: (page: Page) => Promise<void>; write: (directory: string) => Promise<void> }
const genericFamilies = ['serif', 'sans-serif', 'monospace', 'system-ui', 'cursive', 'fantasy', 'ui-serif', 'ui-sans-serif', 'ui-monospace', 'ui-rounded', 'math', 'fangsong'];

export async function installWindowsFonts({ context, cacheDirectory }: InstallOptions): Promise<FontLayer> {
  if (process.platform !== 'linux' || !process.env.SENTRA_IMAGE_ID) throw new Error('windows-layout requires the Linux Docker image');
  const inventory = await execute('fc-list', ['--format', '%{family}\n']);
  const installed = new Set(inventory.stdout.split(/[\n,]/).map(value => value.trim().toLowerCase()));
  for (const family of genericFamilies) installed.add(family);
  // Segoe UI resolves to the explicitly labelled OFL substitute, not the licensed font.
  installed.add('segoe ui');
  const report: FontAudit = { schema: 1, patched: [], unchanged: [], failures: [], missingFamilies: [], elements: [], limits: ['data: font URLs are not intercepted', 'Target context blocks service workers so HTTP fonts cannot bypass response interception', 'Segoe UI/system-ui use Sentra Layout Sans (modified Selawik), not Segoe UI', 'Missing fonts mark requested-family elements conservatively; this is not glyph coverage proof', 'Audits cover frame DOM elements, not closed shadow trees, canvas text or pseudo-element-only font requests'] };
  await mkdir(cacheDirectory, { recursive: true });
  const inFlight = new Map<string, Promise<Buffer>>();
  await context.route('**/*', async route => {
    if (route.request().resourceType() !== 'font') { await route.fallback(); return; }
    let response: Awaited<ReturnType<typeof route.fetch>> | undefined;
    let original: Buffer | undefined;
    const url = route.request().url();
    try {
      response = await route.fetch({ timeout: 30000 });
      original = await response.body();
      if (!response.ok()) { report.unchanged.push({ url, status: 'unchanged', reason: 'HTTP ' + response.status() + ': not patched' }); await route.fulfill({ response, body: original }); return; }
      if (original.length > 32 * 1024 * 1024) throw new Error('Font exceeds 32 MiB patch limit');
      const sha256 = createHash('sha256').update(original).digest('hex');
      const key = sha256;
      // Cache namespace is invalidated whenever patcher bytes change.
      const patcherHash = createHash('sha256').update(await readFile(resolve(root, 'tools/patch-metrics.py'))).digest('hex');
      const directory = resolve(cacheDirectory, patcherHash);
      await mkdir(directory, { recursive: true });
      const dataPath = resolve(directory, key + '.font');
      const metadataPath = resolve(directory, key + '.json');
      let pending = inFlight.get(key);
      if (!pending) {
        const input = original;
        pending = (async () => {
          try { const bytes = await readFile(dataPath); const metadata = JSON.parse(await readFile(metadataPath, 'utf8')) as PatchResult; if (createHash('sha256').update(bytes).digest('hex') === metadata.outputSha256) return bytes; } catch { /* Miss or incomplete atomic cache entry. */ }
          const scratch = await mkdtemp(resolve(tmpdir(), 'sentra-font-'));
          try {
            const source = resolve(scratch, 'source.font'), destination = resolve(scratch, 'output.font');
            await writeFile(source, input);
            const result = await execute('python3', [resolve(root, 'tools/patch-metrics.py'), source, destination], { timeout: 15000, maxBuffer: 1024 * 1024 });
            const metadata = JSON.parse(result.stdout) as PatchResult;
            const bytes = await readFile(destination);
            const cacheScratch = await mkdtemp(resolve(directory, 'pending-'));
            try {
              await writeFile(resolve(cacheScratch, 'font'), bytes);
              await writeFile(resolve(cacheScratch, 'metadata'), JSON.stringify(metadata));
              await rename(resolve(cacheScratch, 'font'), dataPath);
              await rename(resolve(cacheScratch, 'metadata'), metadataPath);
            } finally { await rm(cacheScratch, { recursive: true, force: true }); }
            return bytes;
          } finally { await rm(scratch, { recursive: true, force: true }); }
        })();
        inFlight.set(key, pending);
      }
      const bytes = await pending;
      const metadata = JSON.parse(await readFile(metadataPath, 'utf8')) as PatchResult;
      const record: FontRecord = { url, sha256, ...metadata };
      report[metadata.status].push(record);
      const headers = { ...response.headers() };
      for (const name of ['content-length', 'content-encoding', 'etag', 'content-md5']) delete headers[name];
      headers['cache-control'] = 'no-store';
      await route.fulfill({ response, body: bytes, headers });
    } catch (error) {
      const failure: FontRecord = { url, status: 'failed', reason: String(error) };
      report.failures.push(failure);
      console.error(JSON.stringify({ event: 'font-patch-failed-original-served', ...failure }));
      if (response && original) await route.fulfill({ response, body: original });
      else await route.continue();
    } finally { await response?.dispose(); }
  });
  return {
    audit: async page => {
      for (const frame of page.frames()) {
        const requests = await frame.evaluate(() => {
          const webFamilies = new Set(Array.from(document.fonts).filter(font => font.status === 'loaded').map(font => font.family.replace(/^["']|["']$/g, '').toLowerCase()));
          return Array.from(document.querySelectorAll('*')).flatMap((element, index) => element.textContent?.trim() || (element instanceof HTMLInputElement && element.value.trim()) ? [{ selector: element.id ? '#' + element.id : `${index}:${element.tagName.toLowerCase()}`, families: getComputedStyle(element).fontFamily.split(',').map(family => family.trim().replace(/^["']|["']$/g, '')).filter(family => !webFamilies.has(family.toLowerCase())) }] : []);
        });
        for (const request of requests) {
          const missing = request.families.filter(family => !installed.has(family.toLowerCase()));
          if (!missing.length) continue;
          for (const family of missing) if (!report.missingFamilies.includes(family)) report.missingFamilies.push(family);
          report.elements.push({ frame: frame.url(), selector: request.selector, families: missing, reliability: 'layout not reliable' });
        }
        // Results identify elements without injecting layout-affecting styles.
      }
    },
    write: async directory => { await writeFile(resolve(directory, 'fonts.json'), JSON.stringify(report, null, 2) + '\n'); }
  };
}
