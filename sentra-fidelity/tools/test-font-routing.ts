import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { installWindowsFonts } from '../src/windows-layout.js';
import { chromeExecutable } from '../src/run.js';

const output = resolve('windows-layout/results/routing-test-' + Date.now());
await mkdir(output, { recursive: true });
const font = await readFile('windows-layout/probes/fonts/ArchivoBlack-Regular.ttf');
const server = createServer((request, response) => {
  if (request.url?.endsWith('.ttf')) { response.setHeader('content-type', 'font/ttf'); response.end(request.url.includes('broken') ? Buffer.from('not a font') : font); return; }
  response.setHeader('content-type', 'text/html');
  response.end(`<style>@font-face{font-family:Good;src:url('/good.ttf')}@font-face{font-family:Broken;src:url('/broken.ttf')}#good{font:24px Good}#bad{font:24px Broken}#missing{font:24px Consolas,Sylfaen,monospace}#system{font:16px system-ui}</style><p id=good>test</p><p id=bad>test</p><p id=missing>test</p><p id=system>test</p>`);
});
await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
const address = server.address(); if (!address || typeof address === 'string') throw new Error('port');
const browser = await chromium.launch({ executablePath: await chromeExecutable(), headless: true, ignoreDefaultArgs: ['--hide-scrollbars'], args: ['--system-font-family=Sentra Layout Sans'] });
try {
  for (const iteration of [0, 1]) {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const layer = await installWindowsFonts({ context, cacheDirectory: resolve(output, 'cache') });
    const page = await context.newPage();
    const failures: string[] = [];
    page.on('requestfailed', request => failures.push(request.url()));
    await page.goto('http://127.0.0.1:' + address.port);
    await page.evaluate(async () => { await document.fonts.ready; });
    const cdp = await context.newCDPSession(page);
    await cdp.send('DOM.enable'); await cdp.send('CSS.enable');
    const tree = await cdp.send('DOM.getDocument');
    const node = await cdp.send('DOM.querySelector', { nodeId: tree.root.nodeId, selector: '#system' });
    const used = await cdp.send('CSS.getPlatformFontsForNode', { nodeId: node.nodeId });
    assert(used.fonts.some(font => font.familyName === 'Sentra Layout Sans'), 'system-ui must really use patched Selawik');
    await cdp.detach();
    await layer.audit(page);
    const directory = resolve(output, String(iteration)); await mkdir(directory); await layer.write(directory);
    const result = JSON.parse(await readFile(resolve(directory, 'fonts.json'), 'utf8')) as { patched: unknown[]; failures: unknown[]; missingFamilies: string[]; elements: {selector:string;reliability:string}[] };
    assert.equal(result.patched.length, 1);
    assert.equal(result.failures.length, 1);
    assert(result.missingFamilies.includes('Consolas'));
    assert(result.missingFamilies.includes('Sylfaen'));
    assert(result.elements.some(element => element.selector === '#missing' && element.reliability === 'layout not reliable'));
    assert.equal(failures.length, 0, 'Malformed original is delivered as HTTP success, not an aborted route');
    assert(await page.evaluate(() => document.fonts.check('24px Good')), 'Patched font passes browser sanitizer');
    await context.close();
  }
  console.log(JSON.stringify({ passed: true, output, checks: 'font patch; cache replay; malformed original fallback; missing-font marks; browser font sanitizer' }));
} finally { await browser.close(); await new Promise<void>(done => server.close(() => done())); }
