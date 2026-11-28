import { installWindowsFonts } from '../../../src/windows-layout.js';
import { preflight,deepIdentity } from './identity.js';
import type { IdentityOverride } from './identity.js';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, readFile, readdir, writeFile, access } from 'node:fs/promises';
import { resolve, basename, join } from 'node:path';
import { release, arch } from 'node:os';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import type { Page, BrowserContext } from 'playwright';
import { root as projectRoot, hostOs, filesHash, loadRun, findBaseline, CAPTURE_CONTRACT } from '../../../src/common.js';
import type { Profile, Run, Json, Category, Observation } from '../../../src/types.js';
const root=resolve(import.meta.dirname,'..');
interface RunOptions { real?: boolean; profileName?: string; out?: string; baseline?: string; headed?: boolean; legacy?: boolean; experiment?: string; commands?: boolean; probeDirectory?: string }
function argument(name: string): string | undefined { const index=process.argv.indexOf(name); return index<0 ? undefined : process.argv[index+1]; }
export async function chromeExecutable(): Promise<string> {
 const candidates = process.env.CHROME_PATH ? [process.env.CHROME_PATH] : hostOs()==='macos' ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'] : hostOs()==='windows' ? [join(process.env.PROGRAMFILES??'C:\\Program Files','Google/Chrome/Application/chrome.exe'), join(process.env['PROGRAMFILES(X86)']??'C:\\Program Files (x86)','Google/Chrome/Application/chrome.exe'), join(process.env.LOCALAPPDATA??'', 'Google/Chrome/Application/chrome.exe')] : ['/usr/bin/google-chrome-stable','/usr/bin/google-chrome','/opt/google/chrome/chrome'];
 for(const candidate of candidates) { try { await access(candidate); return candidate; } catch { /* Try next stock Chrome installation. */ } }
 throw new Error('Stock Google Chrome not found. Install Chrome or set CHROME_PATH. Chromium is deliberately not substituted.');
}

interface EditingCommand { key:string; command:string }
async function editingCommand(page:Page,options:EditingCommand):Promise<void>{const {key,command}=options;const cdp=await page.context().newCDPSession(page);try{await cdp.send('Input.dispatchKeyEvent',{type:'keyDown',key,code:'Key'+key.toUpperCase(),modifiers:4,windowsVirtualKeyCode:key.toUpperCase().charCodeAt(0),commands:[command]});await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key,code:'Key'+key.toUpperCase(),modifiers:4});}finally{await cdp.detach();}}
async function readFontPreferences(context:BrowserContext):Promise<unknown>{
 const page=await context.newPage();try{await page.goto('chrome://settings/fonts');return await Promise.race([page.evaluate("new Promise(resolve=>{if(!globalThis.chrome?.settingsPrivate)return resolve({unsupported:true});const done=prefs=>resolve(prefs.filter(p=>/font/i.test(p.key)));const p=chrome.settingsPrivate.getAllPrefs(done);if(p?.then)p.then(done)})"),new Promise((_,reject)=>setTimeout(()=>reject(Error('Chrome font-settings read timeout')),4000))]);}catch(e){return {error:String(e)};}finally{await page.close();}
}
async function fontEvidence(page:Page):Promise<unknown>{
 const cdp=await page.context().newCDPSession(page);try{await cdp.send('DOM.enable');await cdp.send('CSS.enable');const doc=await cdp.send('DOM.getDocument');const ids=await cdp.send('DOM.querySelectorAll',{nodeId:doc.root.nodeId,selector:'[id]'});const values:unknown[]=[];for(const nodeId of ids.nodeIds){try{values.push({nodeId,...await cdp.send('CSS.getPlatformFontsForNode',{nodeId})});}catch{/* Non-text controls may have no platform font node. */}}return values;}finally{await cdp.detach();}
}

function parseProfile(value: unknown): Profile {
 if(!value || typeof value!=='object') throw new Error('Invalid profile');
 const p=value as Partial<Profile>;
 if(typeof p.name!=='string' || !['windows','macos','linux'].includes(p.targetOs??'') || !p.viewport || !Number.isInteger(p.viewport.width) || !Number.isInteger(p.viewport.height) || p.viewport.width<1 || p.viewport.height<1 || typeof p.touch!=='boolean' || !Number.isFinite(p.deviceScaleFactor) || (p.deviceScaleFactor??0)<=0 || !['Control','Meta'].includes(p.modifierKey??'') || !['native','overlay','classic'].includes(p.scrollbarStyle??'') || !p.media || !p.fonts) throw new Error('Profile does not match the required schema');
 return p as Profile;
}
async function driveInput(options: { page: Page; name: string; modifier: string; touch: boolean }): Promise<void> {
 const {page,name,modifier,touch}=options;
 if(name.startsWith('input-select-all-')) { await page.locator('#editor').focus(); await page.locator('#editor').evaluate((e: HTMLInputElement)=>e.setSelectionRange(e.value.length,e.value.length)); await page.keyboard.press(`${name.endsWith('control')?'Control':'Meta'}+a`); }
 if(name==='input-copy-control' || name==='input-copy-meta') {
  await page.evaluate(()=>{ const w=window as unknown as {events:string[]};w.events=[];for(const t of ['copy','paste'])document.addEventListener(t,()=>w.events.push(t)); });
  await page.locator('#source').focus(); await page.locator('#source').evaluate((e: HTMLInputElement)=>e.select()); await page.keyboard.press(`${name.endsWith('control')?'Control':'Meta'}+c`); await page.locator('#destination').focus(); await page.keyboard.press(`${name.endsWith('control')?'Control':'Meta'}+v`);
 }
 if(name==='input-profile-modifier') { await page.locator('#editor').focus(); await page.locator('#editor').evaluate((e:HTMLInputElement)=>e.setSelectionRange(e.value.length,e.value.length)); await page.keyboard.press(`${modifier}+a`); }
 if(name==='input-pointer-events') { if(touch) await page.locator('#target').tap(); else await page.locator('#target').click(); }
}
async function webFontSuiteHash(directory:string):Promise<string>{
 const hash=createHash('sha256');
 async function visit(path:string):Promise<void>{for(const entry of (await readdir(path,{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name))){hash.update(entry.name);if(entry.isDirectory())await visit(resolve(path,entry.name));else {const bytes=await readFile(resolve(path,entry.name));hash.update(entry.name.endsWith('.ttf')?bytes:bytes.toString('utf8').replaceAll('\r\n','\n'));}}}
 await visit(directory);return hash.digest('hex');
}
export async function run(options: RunOptions): Promise<string> {
 const probeRoot=options.probeDirectory??resolve(root,'probes');
 const splitBytes=await readFile(resolve(root,'split.json'));if(createHash('sha256').update(splitBytes).digest('hex')!==(await readFile(resolve(root,'split.json.sha256'),'utf8')).trim())throw Error('Split checksum changed');
 const split=JSON.parse(splitBytes.toString()) as {files:Record<string,string>};for(const [file,expected] of Object.entries(split.files))if(createHash('sha256').update(await readFile(resolve(root,'probes',file))).digest('hex')!==expected)throw Error('Frozen probe changed '+file);
 if(options.profileName && hostOs()!=='linux')throw new Error('All profile captures require Linux inside the pinned Docker image');
 if(options.profileName && !process.env.SENTRA_IMAGE_ID)throw new Error('Profile capture requires pinned SENTRA_IMAGE_ID');
 if(Boolean(options.real)===Boolean(options.profileName)) throw new Error('Choose exactly one of --real or --profile NAME');
 let profile: Profile|null=null;
 if(options.profileName) { if(!/^[a-z0-9-]+$/.test(options.profileName)) throw new Error('Invalid profile name'); profile=parseProfile(JSON.parse(await readFile(resolve(projectRoot,'profiles',options.profileName+'.json'),'utf8')) as unknown);if(process.env.SENTRA_FONT_FAMILIES)profile={...profile,fonts:JSON.parse(process.env.SENTRA_FONT_FAMILIES) as Record<string,string>}; }
 const executable=await chromeExecutable();
 const flags: string[]=[];
 if(profile?.name==='windows-layout')flags.push('--system-font-family=Sentra Layout Sans');
 if(profile?.scrollbarStyle==='overlay') flags.push('--enable-features=OverlayScrollbar,FluentOverlayScrollbar');
 if(profile?.scrollbarStyle==='classic') flags.push('--disable-features=OverlayScrollbar,FluentOverlayScrollbar');
 if(options.experiment==='E5'||options.experiment==='E6'||options.experiment?.startsWith('E7')||(options.experiment?.startsWith('E8')&&profile?.targetOs==='macos')){const i=flags.findIndex(f=>f.startsWith('--enable-features='));if(i>=0)flags.splice(i,1);flags.push('--enable-features=OverlayScrollbar');}
 if(options.experiment?.startsWith('E8')||profile?.name==='windows-layout')flags.push('--remote-debugging-port=0');
 const forced='--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4';
 const ownedServer=await chromium.launchServer({executablePath:executable,headless:!options.headed,args:flags,ignoreDefaultArgs:options.legacy?undefined:['--hide-scrollbars',forced]});
 const browser=await chromium.connect(ownedServer.wsEndpoint());const commandLine={arguments:ownedServer.process().spawnargs};
 let server: ReturnType<typeof createServer>|undefined;
 let output: string|undefined;let deepControl:Awaited<ReturnType<typeof deepIdentity>>|null=null;
 try {
  const chromeVersion=browser.version(); const chromeMajor=Number(chromeVersion.split('.')[0]);
  let baselineSource: string|null=null; let reference: Run|undefined;
  if(profile) { baselineSource=options.baseline ? resolve(options.baseline) : await findBaseline({os:profile.targetOs,major:chromeMajor}).catch(()=>null); if(baselineSource) { reference=await loadRun(baselineSource); if(reference.mode!=='real'||reference.hostOs!==profile.targetOs||reference.chromeMajor!==chromeMajor) throw new Error('Profile reference must be a genuine target OS baseline of the same Chrome major'); } }
  if(profile?.name==='windows-layout'&&!reference)throw Error('Suite profile capture requires a genuine Windows baseline; pass --baseline. The URL CLI can run without a reference, but does not claim fidelity.');
  const suiteHash=options.probeDirectory?await webFontSuiteHash(probeRoot):await filesHash(probeRoot); const harnessHash=await filesHash(resolve(root,'src'));
  output=options.out ? resolve(options.out) : options.real ? resolve(root,'baselines',hostOs(),chromeVersion) : resolve(root,'runs',`${profile!.name}-${Date.now()}`);
  // mkdir without recursive on the final directory prevents accidental baseline overwrite.
  await mkdir(resolve(output,'..'),{recursive:true}); await mkdir(output); await mkdir(resolve(output,'screenshots'));
  const names=(await readdir(probeRoot)).filter(n=>n.endsWith('.html')).sort();
  server=createServer((request,response)=>{ const name=(request.url??'').split('?')[0]!.slice(1); if(options.probeDirectory && /^fonts\/[a-zA-Z0-9_.-]+$/.test(name)){void readFile(resolve(probeRoot,name)).then(bytes=>{response.writeHead(200,{'Content-Type':'font/ttf'});response.end(bytes);}).catch(()=>{response.writeHead(404);response.end();});return;} if(!names.includes(name)) {response.writeHead(404);response.end();return;} void readFile(resolve(probeRoot,name)).then(data=>{response.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','Content-Security-Policy':"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src 'self'; img-src 'none'"});response.end(data);}).catch(()=>{response.writeHead(500);response.end();}); });
  await new Promise<void>(done=>server!.listen(0,'127.0.0.1',done));
  const address=server.address(); if(!address || typeof address==='string') throw new Error('No probe server port');
  const origin=`http://127.0.0.1:${address.port}`;
  const viewport=profile?.viewport??{width:1280,height:900}; const deviceScaleFactor=profile?.deviceScaleFactor??1;
  let expectedIdentity:IdentityOverride|null=null;
  if(profile&&reference){const ua=reference.observations.find(o=>o.probe==='identity-user-agent')!.value as Record<string,Json>;const platform=reference.observations.find(o=>o.probe==='identity-platform')!.value as Record<string,Json>;const hints=reference.observations.find(o=>o.probe==='identity-client-hints')!.value as Record<string,Json>;expectedIdentity={userAgent:String(ua.userAgent),platform:String(platform.platform),userAgentMetadata:hints as Record<string,unknown>};}
  const isDeep=profile?.name==='windows-layout'||(options.experiment?.startsWith('E8')??false);if(isDeep&&expectedIdentity)deepControl=await deepIdentity({browser,override:expectedIdentity,commandLine:commandLine.arguments,workerShim:process.env.SENTRA_WORKER_IDENTITY_SHIM==='1',resumeServiceWorker:process.env.SENTRA_SW_RESUME_EARLY==='1',workerHeaders:process.env.SENTRA_WORKER_HEADERS==='1',sharedFetch:process.env.SENTRA_SHARED_FETCH==='1',browserFetch:process.env.SENTRA_BROWSER_FETCH==='1'});
  let headerReference:Record<string,{userAgent:string;platform:string}>|undefined;if(process.env.SENTRA_HEADER_REFERENCE){const r=JSON.parse(await readFile(process.env.SENTRA_HEADER_REFERENCE,'utf8')) as {gate:{checks:{surface:string;actual:{network:{userAgent:string;platform:string}}}[]}};headerReference=Object.fromEntries(r.gate.checks.map(c=>[c.surface,c.actual.network]));}
  const identityPreflight=await preflight({browser,expected:expectedIdentity,deep:isDeep,alreadyControlled:Boolean(deepControl),awaitTarget:deepControl?.waitForTarget,headerReference,extended:process.env.SENTRA_WORKER_IDENTITY_SHIM==='1',awaitTargets:process.env.SENTRA_SW_RESUME_EARLY==='1'?deepControl?.waitForIdle:undefined}).catch(e=>({passed:false,passedCount:0,total:8,checks:[],errors:[String(e)]}));
  await writeFile(resolve(output,'identity-preflight.json'),JSON.stringify({...identityPreflight as Record<string,unknown>,attachedTargets:deepControl?.records??[]},null,2)+'\n');
  if(isDeep&&!(identityPreflight as {passed:boolean}).passed)throw Error('Identity preflight failed; no E8 profile observations were captured');
  const context=await browser.newContext({viewport,deviceScaleFactor,hasTouch:profile?.touch??false,...(profile?.name==='windows-layout'?{serviceWorkers:'block' as const}:{})});
  await context.route('**/*',route=>new URL(route.request().url()).origin===origin ? route.continue() : route.abort('blockedbyclient'));
  const fontLayer=profile?.name==='windows-layout'?await installWindowsFonts({context,cacheDirectory:resolve(projectRoot,'.cache/windows-layout')}):null;
  const applied: string[]=flags.map(flag=>'launch: '+flag); const limitations: string[]=[];
  if(profile) { limitations.push('Platform identity is not OS equivalence; native OS keyboard bindings, system font rendering and native controls may remain host-specific.'); if(!reference)limitations.push('No same-major genuine target baseline available: this run cannot establish target fidelity.'); }
  const fontPreferences=await readFontPreferences(context);const fontProof:unknown[]=[];
 const observations: Observation[]=[];
  for(const filename of names) {
   const name=basename(filename,'.html'); const page=await context.newPage();
   try {
    if(profile) {
     await page.emulateMedia(profile.media);
     const cdp=await context.newCDPSession(page);
     const refIdentity=reference?.observations.find(o=>o.probe==='identity-user-agent')?.value;
     const refHints=reference?.observations.find(o=>o.probe==='identity-client-hints')?.value;
     const refPlatform=reference?.observations.find(o=>o.probe==='identity-platform')?.value;
     const ua=profile.useReferenceIdentity && refIdentity && typeof refIdentity==='object' && !Array.isArray(refIdentity) ? String(refIdentity.userAgent) : profile.userAgent?.replaceAll('{{chromeVersion}}',chromeVersion);
     const platform=profile.useReferenceIdentity && refPlatform && typeof refPlatform==='object' && !Array.isArray(refPlatform) ? String(refPlatform.platform) : profile.platform;
     const hints=profile.useReferenceIdentity && reference && refHints && typeof refHints==='object' && !Array.isArray(refHints) ? refHints : undefined;
     function brands(key:string):{brand:string;version:string}[] { const value=hints?.[key]; return Array.isArray(value)?value.flatMap(v=>v&&typeof v==='object'&&!Array.isArray(v)&&typeof v.brand==='string'&&typeof v.version==='string'?[{brand:v.brand,version:v.version}]:[]):[]; }
     const metadata=hints ? {platform:String(hints.platform),platformVersion:String(hints.platformVersion),architecture:String(hints.architecture),bitness:String(hints.bitness),model:String(hints.model),mobile:Boolean(hints.mobile),wow64:Boolean(hints.wow64),brands:brands('brands'),fullVersionList:brands('fullVersionList'),...(Array.isArray(hints.formFactors)?{formFactors:hints.formFactors.filter((v):v is string=>typeof v==='string')}:{})} : profile.clientHints ? {...profile.clientHints, brands:[{brand:'Google Chrome',version:String(chromeMajor)},{brand:'Chromium',version:String(chromeMajor)}],fullVersionList:[{brand:'Google Chrome',version:chromeVersion},{brand:'Chromium',version:chromeVersion}]} : undefined;
     if(ua && ua!=='reference') { await cdp.send('Emulation.setUserAgentOverride',{userAgent:ua,platform:platform==='reference'?undefined:platform,userAgentMetadata:metadata}); applied.push(name+': identity via CDP'); }
     if(Object.keys(profile.fonts).length) { await cdp.send('Page.setFontFamilies',{fontFamilies:profile.fonts}); applied.push(name+': generic font families via CDP (no font files installed)'); }
    }
    await page.goto(origin+'/'+filename,{waitUntil:'load'});
    await page.addStyleTag({content:'*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}'});
    await page.evaluate(async()=>{await document.fonts.ready;await new Promise<void>(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r())));});
    if(options.commands && (name==='input-select-all-meta'||name==='input-profile-modifier')){await page.locator('#editor').focus();await editingCommand(page,{key:'a',command:'selectAll'});}
    else if(options.commands && (name==='input-copy-meta')){await page.evaluate(()=>{const w=window as unknown as {events:string[]};w.events=[];for(const t of ['copy','paste'])document.addEventListener(t,()=>w.events.push(t));});await page.locator('#source').focus();await page.locator('#source').evaluate((e:HTMLInputElement)=>e.select());await editingCommand(page,{key:'c',command:'copy'});await page.locator('#destination').focus();await editingCommand(page,{key:'v',command:'paste'});}
    else await driveInput({page,name,modifier:profile?.modifierKey??(hostOs()==='macos'?'Meta':'Control'),touch:profile?.touch??false});
    await page.locator('body').evaluate(e=>{e.style.cursor='none';});
    await fontLayer?.audit(page);
    fontProof.push({probe:name,fonts:await fontEvidence(page)});
    const category=await page.locator('meta[name="category"]').getAttribute('content') as Category;
    const value=await page.evaluate(async()=>{const w=window as unknown as {__probe:()=>Promise<Json>}; return await w.__probe();});
    const boxes=await page.evaluate(()=>Array.from(document.querySelectorAll('*')).map((e,index)=>{
     const b=e.getBoundingClientRect(),style=getComputedStyle(e);
     let textGeometry=null;
     if(b.width>0&&b.height>0&&e instanceof HTMLElement) {
      const text=e instanceof HTMLInputElement?(['text','search','url','tel','email','number'].includes(e.type)?e.value:''):e instanceof HTMLSelectElement?e.selectedOptions[0]?.textContent??'':e.innerText;
      if(text?.trim()) {
       const canvas=document.createElement('canvas'),ctx=canvas.getContext('2d');
       if(ctx) {ctx.font=`${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;const m=ctx.measureText(text);textGeometry={text,width:m.width,height:m.actualBoundingBoxAscent+m.actualBoundingBoxDescent,font:ctx.font};}
      }
     }
     return {key:e.id?'#'+e.id:`${index}:${e.tagName.toLowerCase()}`,tag:e.tagName.toLowerCase(),box:{x:b.x,y:b.y,width:b.width,height:b.height},textGeometry};
    }));
    const screenshot=`screenshots/${name}.png`;await page.screenshot({path:resolve(output,screenshot),animations:'disabled',caret:'hide',scale:'device'});
    observations.push({probe:name,category,value,boxes,screenshot});
   } catch(error) { observations.push({probe:name,category:name.split('-')[0] as Category,value:null,boxes:[],screenshot:'',error:String(error)}); }
   finally { await page.close(); }
  }
  let suiteRevision=process.env.SENTRA_SOURCE_REVISION??'unknown';try {if(suiteRevision==='unknown')suiteRevision=execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim();}catch {/* Source archive without git metadata. */}
  const result={schema:1,captureContract:'fidelity-v2-font-capture',commandLine,experimentalSettings:{workerShim:process.env.SENTRA_WORKER_IDENTITY_SHIM==='1',experiment:options.experiment,commands:options.commands,legacy:options.legacy,imageId:process.env.SENTRA_IMAGE_ID??null,fontconfig:process.env.FONTCONFIG_FILE??null},fontPreferences,fontProof,identityPreflight,identityTargets:deepControl?.records??[],id:basename(output),capturedAt:new Date().toISOString(),mode:profile?'profile':'real',hostOs:hostOs(),osRelease:release(),architecture:arch(),chromeVersion,chromeMajor,executable,headless:!options.headed,viewport,deviceScaleFactor,suiteHash,harnessHash,suiteRevision,profile,baselineSource,applied,limitations,observations};
  await writeFile(resolve(output,'run.json'),JSON.stringify(result,null,2)+'\n');
  await fontLayer?.write(output);
  // V1 latest pointers are deliberately untouched.
  console.log(JSON.stringify({output,chromeVersion,hostOs:hostOs(),probes:observations.length,errors:observations.filter(o=>o.error).length}));
  if(observations.some(o=>o.error)) throw new Error(`Probe failures saved in ${output}/run.json`);
  return output;
 } finally {await deepControl?.close().catch(()=>undefined);await browser.close();await ownedServer.close();if(server)await new Promise<void>((done,reject)=>server!.close(e=>e?reject(e):done()));}
}
if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) run({real:process.argv.includes('--real'),profileName:argument('--profile'),out:argument('--out'),baseline:argument('--baseline'),headed:process.argv.includes('--headed'),legacy:process.argv.includes('--legacy'),experiment:argument('--experiment'),commands:process.argv.includes('--commands')}).catch(error=>{console.error(String(error));process.exitCode=1;});
