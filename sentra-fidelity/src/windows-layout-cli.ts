import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { root, loadRun } from './common.js';
import { chromeExecutable } from './run.js';
import { deepIdentity, preflight } from '../analysis/font-and-capture-experiments/src/identity.js';
import type { IdentityOverride } from '../analysis/font-and-capture-experiments/src/identity.js';
import { installWindowsFonts } from './windows-layout.js';
import type { Json, Profile } from './types.js';

const argument = (name: string): string | undefined => { const at = process.argv.indexOf(name); return at < 0 ? undefined : process.argv[at + 1]; };
const url = argument('--url');
if (!url || !/^https?:\/\//.test(url)) throw new Error('Usage: --url https://example.com [--out /results] [--baseline directory]');
if (process.platform !== 'linux' || !process.env.SENTRA_IMAGE_ID) throw new Error('Run windows-layout inside its Linux Docker image');
const output = resolve(argument('--out') ?? 'results/windows-layout-' + Date.now());
await mkdir(output, { recursive: true });
if ((await readdir(output)).length) throw new Error('Output directory must be empty');
const profile = JSON.parse(await readFile(resolve(root, 'profiles/windows-layout.json'), 'utf8')) as Profile;
const owned = await chromium.launchServer({ executablePath: await chromeExecutable(), headless: true, ignoreDefaultArgs: ['--hide-scrollbars'], args: ['--system-font-family=Sentra Layout Sans', '--remote-debugging-port=0', '--disable-features=OverlayScrollbar,FluentOverlayScrollbar'] });
const browser = await chromium.connect(owned.wsEndpoint());
let control: Awaited<ReturnType<typeof deepIdentity>> | undefined;
let fonts: Awaited<ReturnType<typeof installWindowsFonts>> | undefined;
try {
  const version = browser.version();
  let expected: IdentityOverride;
  if (argument('--baseline')) {
    const reference = await loadRun(resolve(argument('--baseline')!));
    if (reference.hostOs !== 'windows' || reference.mode !== 'real' || reference.chromeVersion !== version) throw new Error('Reference must be genuine Windows with the exact pinned Chrome version');
    const value = (name: string): Record<string, Json> => reference.observations.find(observation => observation.probe === name)!.value as Record<string, Json>;
    expected = { userAgent: String(value('identity-user-agent').userAgent), platform: String(value('identity-platform').platform), userAgentMetadata: value('identity-client-hints') };
  } else {
    expected = { userAgent: profile.userAgent!.replaceAll('{{chromeVersion}}', version), platform: profile.platform!, userAgentMetadata: { ...profile.clientHints, wow64: false, brands: [{ brand: 'Google Chrome', version: version.split('.')[0] }, { brand: 'Chromium', version: version.split('.')[0] }], fullVersionList: [{ brand: 'Google Chrome', version }, { brand: 'Chromium', version }], formFactors: ['Desktop'] } };
  }
  control = await deepIdentity({ browser, override: expected, commandLine: owned.process().spawnargs, workerShim: true, resumeServiceWorker: true, workerHeaders: true, sharedFetch: true });
  const gate = await preflight({ browser, expected, deep: true, alreadyControlled: true, extended: true, awaitTargets: control.waitForIdle, awaitTarget: control.waitForTarget });
  await writeFile(resolve(output, 'identity-preflight.json'), JSON.stringify(gate, null, 2) + '\n');
  if (!(gate as { passed: boolean }).passed) throw new Error('All-surfaces preflight failed; target was not opened');
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: profile.viewport, deviceScaleFactor: profile.deviceScaleFactor });
  fonts = await installWindowsFonts({ context, cacheDirectory: resolve(root, '.cache/windows-layout') });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Page.setFontFamilies', { fontFamilies: profile.fonts });
  await page.emulateMedia(profile.media);
  const response = await page.goto(url, { waitUntil: 'load', timeout: 30000 });
  await page.evaluate(async () => { await document.fonts.ready; });
  await fonts.audit(page);
  const elements = await page.locator('*').evaluateAll(nodes => nodes.map((node, index) => { const box = node.getBoundingClientRect(); return { key: node.id ? '#' + node.id : `${index}:${node.tagName.toLowerCase()}`, text: node.textContent?.slice(0, 200), box: { x: box.x, y: box.y, width: box.width, height: box.height } }; }));
  await writeFile(resolve(output, 'results.json'), JSON.stringify({ profile: 'windows-layout', url: page.url(), httpStatus: response?.status(), chromeVersion: version, host: process.platform, image: process.env.SENTRA_IMAGE_ID, sourceRevision: process.env.SENTRA_SOURCE_REVISION ?? null, reference: argument('--baseline') ?? null, identityPreflight: gate, elements, limits: ['Layout measurements, not a Windows pass/fail verdict without a matching Windows capture', 'No pixel matching, native-control equivalence, macOS or licensed-font reconstruction', 'Existing detectable worker identity shim; worker startup identity before initialization is not guaranteed'] }, null, 2) + '\n');
  console.log(JSON.stringify({ output, results: resolve(output, 'results.json'), fonts: resolve(output, 'fonts.json') }));
} finally {
  await fonts?.write(output);
  await control?.close().catch(() => undefined);
  await browser.close();
  await owned.close();
}
