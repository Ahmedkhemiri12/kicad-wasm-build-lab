import assert from 'node:assert/strict';
import { createHash, X509Certificate } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, firefox, type Frame } from 'playwright';
import { sha256, withProjectLock, type Principal, type Project, type ProjectService, type Snapshot } from '../../src/control/index.js';
import { parseSexpr } from '../../src/worker/geometry.js';
import { importBrowser, login, matchingResponse, nativeEditorFrame, type Client } from '../shell/browser-harness.js';
// @ts-expect-error Linux process-tree observer from the previous browser qualification.
import { browserRss } from '../browser/editor.mjs';
import { boardName, field, many, property } from './native.js';

const sensorSheet = 'sensors_safety.kicad_sch';
const fixtureBoard = 'worker-fixture.kicad_pcb';
const fixtureId = 'c1111111-1111-4111-8111-111111111121';

interface NativeModule {
  kicadCollabSnapshotItems(): string | Promise<string>;
  kicadPluginEditItems(edit: string): string | Promise<string>;
  kicadPluginEditStatus(id: number): string | Promise<string>;
}
type Driver = { name: string; token: string; principal: Principal };
type Engine = 'chromium' | 'firefox';
type Target = {kind: 'footprint' | 'symbol'; file: string; uuid: string; tool: 'PCB' | 'Schematic'};
export type Measurement = { engine: Engine; scenario: 'small' | 'benchmark'; version: string; coldMs: number;
  warmMs: number; peakRssKiB: number; samples: {ms:number;rssKiB:number;processes:number}[];
  coldWasmTransfer: number; warmWasmTransfer: number };

function partId(native: Buffer, kind: Target['kind'], reference: string) {
  const root = parseSexpr(native.toString('utf8'), kind === 'symbol' ? 'kicad_sch' : 'kicad_pcb');
  const matches = many(root, kind).filter(item => property(item,'Reference') === reference);
  assert.equal(matches.length, 1, 'Expected one ' + kind + ' for ' + reference);
  const id = field(matches[0], 'uuid') || field(matches[0], 'tstamp');
  assert.match(id, /^[a-f0-9-]{36}$/);
  return id;
}

function button(client: Client, name: string) {
  return client.page.getByRole('button', {name,exact:true});
}
async function send<T>(client: Client, label: string, route: string, expected = 200) {
  const [response] = await Promise.all([matchingResponse(client.page, 'POST', route), button(client, label).click()]);
  assert.equal(response.status(),expected, label + ': ' + (await response.text()).slice(0,800));
  return response.json() as Promise<T>;
}
async function checkDrive(client: Client, canDrive: boolean) {
  await client.page.waitForFunction(value => {
    const node = Array.from(document.querySelectorAll('button')).find(node => node.textContent?.trim() === 'Save Revision');
    return node && node.disabled === !value;
  }, canDrive);
}

function collectBrowser(client: Client) {
  const {page: _page, context: _context, ...details} = client;
  return details;
}

export async function makeBenchmarkBrowser() {
  const certificate = new X509Certificate(await readFile(join(process.env.E2_TLS_DIR!, 'cert.pem')));
  const loopbackPin = createHash('sha256').update(certificate.publicKey.export({type:'spki',format:'der'})).digest('base64');
  const network = {
    denied: [] as {owner:string;kind:string;url:string}[],
    csp: [] as {owner:string;directive:string;blocked:string}[],
    proxy: [] as {method:string;host:string}[],
  };
  const proxy = createServer((req,res) => {
    network.proxy.push({method:req.method || 'HTTP',host:req.headers.host ?? ''});
    res.writeHead(403);
    res.end();
  });
  proxy.on('connect', (req,socket) => {
    network.proxy.push({method:'CONNECT',host:req.url ?? ''});
    // A browser can close a refused tunnel before reading its denial response.
    socket.on('error', () => socket.destroy());
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
  });
  await new Promise<void>((ok, fail) => {
    proxy.once('error', fail);
    proxy.listen(0, '127.0.0.1', ok);
  });
  const address = proxy.address();
  assert(address && typeof address !== 'string');
  const engines = {chromium,firefox};
  return {
    network,
    async launch(engine: Engine, driver: Driver, profile?: string) {
      const pinnedChromium = engine === 'chromium' && !!profile;
      const browserOptions = {headless:false,
        env: {...process.env,LIBGL_ALWAYS_SOFTWARE:'1'},
        proxy: {server:'http://127.0.0.1:' + address.port,bypass:'127.0.0.1,localhost'},
        ...(engine === 'chromium' ? {args:['--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader',
          '--disable-background-networking','--disable-component-update',
          ...(pinnedChromium ? ['--ignore-certificate-errors-spki-list=' + loopbackPin] : [])]} : {firefoxUserPrefs:{
          'webgl.force-enabled':true,'webgl.disabled':false,'datareporting.healthreport.uploadEnabled':false,
          'browser.cache.disk.enable':true,
        }}),
      };
      const browser = profile ? await engines[engine].launchPersistentContext(profile, {...browserOptions,
        ignoreHTTPSErrors:!pinnedChromium,serviceWorkers:'block',acceptDownloads:true,viewport:{width:1440,height:980}})
        : await engines[engine].launch(browserOptions);
      try {
        const client = await importBrowser(browser, engine, driver.name, network.denied, network.csp, {
          preserveHttpCache: !!profile,
        });
        return {browser,client};
      } catch (error) {
        await browser.close();
        throw error;
      }
    },
    close: () => new Promise<void>(ok => { proxy.closeAllConnections(); proxy.close(() => ok()); }),
  };
}
type Harness = Awaited<ReturnType<typeof makeBenchmarkBrowser>>;

async function boardPerformance(harness: Harness, engine: Engine, driver: Driver, project: Project, filename: string,
  uuid: string, scenario: Measurement['scenario'], evidence: string): Promise<Measurement> {
  const sample: Measurement['samples'] = [];
  const isolatedProfile = await mkdtemp(join(tmpdir(),'fab-r4-profile-'));
  let {browser,client} = await harness.launch(engine, driver, isolatedProfile);
  const traces: ReturnType<typeof collectBrowser>[] = [];
  let stop = false;
  const started = performance.now();
  const observer = (async () => {
    while (!stop) {
      const rss = await browserRss();
      sample.push({ms:performance.now() - started,rssKiB:rss[engine],processes:rss.count[engine]});
      await delay(175);
    }
  })();
  const wasmTransfer = (frame: Frame) => frame.evaluate(() => performance.getEntriesByType('resource')
    .map(row => row as PerformanceResourceTiming).filter(row => row.name.endsWith('/kicad_editor.wasm'))
    .reduce((sum, row) => sum + row.transferSize,0));
  const folder = join(evidence,'performance-' + scenario + '-' + engine);
  await mkdir(folder, {recursive:true});
  try {
    await login(client, project.id, driver.token, folder, project.name, 'pcb');
    const cold = await nativeEditorFrame(client, 'PCB', filename, uuid);
    const coldMs = performance.now() - started;
    const coldWasmTransfer = await wasmTransfer(cold);
    const url = client.page.url();
    const cookies = await client.context.cookies();
    assert.deepEqual(client.pageErrors, []);
    traces.push(collectBrowser(client));
    await browser.close();
    ({browser,client} = await harness.launch(engine,driver,isolatedProfile));
    await client.context.addCookies(cookies);
    const warmStart = performance.now();
    const response = await client.page.goto(url, {waitUntil:'domcontentloaded'});
    assert.equal(response?.status(), 200);
    const warm = await nativeEditorFrame(client, 'PCB', filename, uuid);
    const warmMs = performance.now() - warmStart;
    const warmWasmTransfer = await wasmTransfer(warm);
    await delay(300);
    assert.deepEqual(client.pageErrors, []);
    const peakRssKiB = Math.max(...sample.map(row => row.rssKiB));
    assert(sample.length >= 5 && peakRssKiB > 0);
    return {engine,scenario,version:client.version,coldMs,warmMs,peakRssKiB,samples:sample,
      coldWasmTransfer,warmWasmTransfer};
  } finally {
    stop = true;
    await observer;
    traces.push(collectBrowser(client));
    await writeFile(join(folder,'browser.json'),JSON.stringify(traces,null,2) + '\n');
    await browser.close();
    await rm(isolatedProfile,{recursive:true,force:true});
  }
}

async function makeSmallProject(service: ProjectService, driver: Driver) {
  const project = await service.createProject(driver.principal, 'Small PCB comparison fixture', 'private');
  const files = await Promise.all([fixtureBoard, 'worker-fixture.kicad_sch','worker-fixture.kicad_pro']
    .map(async path => ({path,bytes:await readFile(new URL('../../fixtures/worker/' + path, import.meta.url))})));
  await withProjectLock(service.pool,project.id,db => service.createSnapshot(db,project.id,driver.name,{parentId:null,files}));
  const board = parseSexpr(files[0].bytes.toString('utf8'),'kicad_pcb');
  assert(many(board,'footprint').some(row => field(row,'uuid') === fixtureId), 'Pinned small-board object is unavailable');
  return project;
}

async function blob(frame: Frame, uuid: string) {
  return frame.evaluate(async id => {
    const mod = (window as Window & {Module?:NativeModule}).Module!;
    const body = JSON.parse(await mod.kicadCollabSnapshotItems()) as {added:{sexpr:string}[]};
    return body.added.find(item => item.sexpr.includes(id))?.sexpr ?? '';
  },uuid);
}

async function observe<T>(read: () => Promise<T | undefined>, label: string) {
  const end = performance.now() + 30_000;
  do {
    const value = await read();
    if (value !== undefined) return value;
    await delay(50);
  } while (performance.now() < end);
  throw new Error('Timed out waiting for ' + label);
}

function replaceProperty(expression: string, name: string, next: string, required: boolean) {
  const existing = new RegExp('(\\(\\s*property\\s+"' + name + '"\\s+)"(?:\\\\.|[^"\\\\])*"');
  if (required) assert(existing.test(expression), 'Native item has no property ' + name);
  return expression.replace(existing, (_field,prefix) => prefix + JSON.stringify(next));
}

const original = {value:'10k',mpn:'0805W8F1002T5E',sku:'C17414'};
const replacement = {value:'4.7k',mpn:'0805W8F4701T5E',sku:'C17673'};
function placementStart(expression: string, kind: Target['kind']) {
  let depth = 0;
  let head = -1;
  for (const token of expression.matchAll(/"(?:\\.|[^"\\])*"|[()]|[^\s()"]+/g)) {
    if (token[0] === '(') {
      if (depth++ === 0) head = token.index!;
    } else if (token[0] === ')') {
      depth--;
      head = -1;
    } else if (depth === 1 && head >= 0) {
      if (token[0] === kind) return head;
      head = -1;
    }
  }
  throw new Error('Native selection has no top-level ' + kind + ' expression');
}

async function qualifyChange(author: Frame, peer: Frame, target: Target,
  beforeValue = original, afterValue = replacement) {
  const before = await blob(author,target.uuid);
  const startOfItem = placementStart(before,target.kind);
  const placement = before.slice(startOfItem);
  const parsed = parseSexpr(placement, target.kind);
  assert.equal(property(parsed,'Value'),beforeValue.value);
  let changed = replaceProperty(placement,'Value',afterValue.value,true);
  changed = replaceProperty(changed,'MPN',afterValue.mpn,target.kind === 'symbol');
  changed = replaceProperty(changed,'Supplier','lcsc',target.kind === 'symbol');
  changed = replaceProperty(changed,'Supplier SKU',afterValue.sku,target.kind === 'symbol');
  changed = before.slice(0,startOfItem) + changed;
  const start = performance.now();
  const queued = await author.evaluate(async sexpr => JSON.parse(await
    (window as Window & {Module?:NativeModule}).Module!.kicadPluginEditItems(JSON.stringify({
      label:'Review R51 limit input response',upsert:[{sexpr}],remove:[],
    }))), changed);
  assert(queued.ok && queued.operation > 0, JSON.stringify(queued));
  const result = await observe(async () => {
    const edit = await author.evaluate(async id => JSON.parse(await
      (window as Window & {Module?:NativeModule}).Module!.kicadPluginEditStatus(id)),queued.operation) as {
      status:string;changed:string[];added:string[];removed:string[];
    };
    return edit.status === 'queued' ? undefined : edit;
  },'the native edit commit');
  assert.equal(result.status,'applied',JSON.stringify(result));
  assert.deepEqual(result.changed,[target.uuid]);
  assert.deepEqual(result.added,[]);
  assert.deepEqual(result.removed,[]);
  await observe(async () => {
    const observed = await blob(peer,target.uuid);
    return observed.slice(placementStart(observed,target.kind)).match(/\(\s*property\s+"Value"\s+"([^"]+)"/)?.[1] === afterValue.value
      ? true : undefined;
  },'R51 value on the remote native editor');
  return {tool:target.tool, item:target.uuid, ms:performance.now()-start, operation:result};
}

export async function benchmarkCollaborate(options: {harness:Harness;service:ProjectService;project:Project;baseline:Snapshot;
  actors:[Driver,Driver]; evidence:string; metrics:Measurement[]}) {
  const {harness,service,project,baseline,actors:[student,tutor],evidence,metrics} = options;
  const board = await service.readSnapshotFile(project.id,baseline.id,boardName);
  const schematic = await service.readSnapshotFile(project.id,baseline.id,sensorSheet);
  const pcb: Target = {tool:'PCB',kind:'footprint',file:boardName,uuid:partId(board,'footprint','R51')};
  const sch: Target = {tool:'Schematic',kind:'symbol',file:sensorSheet,uuid:partId(schematic,'symbol','R51')};
  const small = await makeSmallProject(service,student);
  for (const engine of ['chromium','firefox'] as const) {
    for (const candidate of [
      {project:small, filename:fixtureBoard, id:fixtureId, scenario:'small'},
      {project, filename:boardName, id:pcb.uuid, scenario:'benchmark'},
    ] as const) {
      try {
        metrics.push(await boardPerformance(harness,engine,student,candidate.project,candidate.filename,
          candidate.id,candidate.scenario,evidence));
      } catch (error) {
        await writeFile(join(evidence,'performance-' + candidate.scenario + '-' + engine + '-error.log'),String(error) + '\n');
      }
    }
  }
  const browsers: {close():Promise<void>}[] = [];
  const clients: Client[] = [];
  const edits: (Awaited<ReturnType<typeof qualifyChange>> & {direction:string})[] = [];
  try {
    const launch = async (engine: Engine, actor: Driver) => {
      const {browser,client} = await harness.launch(engine,actor);
      browsers.push(browser); clients.push(client);
      await login(client,project.id,actor.token,evidence,project.name,'pcb');
      await client.page.getByText(/Revision 1.*Pending EE review/).waitFor();
      return client;
    };
    const [a,b] = await Promise.all([launch('chromium',student),launch('firefox',tutor)]);
    const api = '/api/v1/electronics_projects/' + project.id + '/classroom';
    const review = '/api/v1/projects/' + project.id + '/annotations';
    const both = async (target: Target) => Promise.all(clients.map(async client => {
      await button(client,target.tool).click();
      if (target.tool === 'Schematic') await client.page.getByRole('combobox',{name:'Schematic sheet'}).selectOption(target.file);
      return nativeEditorFrame(client,target.tool,target.file,target.uuid);
    }));
    const [studentPcb,tutorPcb] = await both(pcb);
    await Promise.all([checkDrive(a,true),checkDrive(b,false)]);
    edits.push({...await qualifyChange(studentPcb,tutorPcb,pcb),direction:'Chromium → Firefox'});
    await qualifyChange(studentPcb,tutorPcb,pcb,replacement,original);
    async function annotate(targetKind: string,targetRef: string, text: string) {
      await b.page.getByLabel('Anchor type').selectOption(targetKind);
      await b.page.getByLabel('Anchor reference').fill(targetRef);
      await b.page.getByLabel('Comment',{exact:true}).fill(text);
      const {annotation} = await send<{annotation:{snapshot_id:string;target_kind:string;target_ref:string;status:string}}>(
        b,'Pin comment',review,201);
      assert.deepEqual([annotation.snapshot_id,annotation.target_kind,annotation.target_ref,annotation.status],
        [baseline.id,targetKind,targetRef,'open']);
      await a.page.getByText(text,{exact:true}).waitFor();
      return annotation;
    }
    const annotations = [
      await annotate('component_uuid',pcb.uuid,'Review R51 and keep the footprint and purchase metadata in sync.'),
      await annotate('net_name','LIMIT_A_FILTERED','Recheck the limit input cutoff after the R51 substitution.'),
    ];
    await send(b,'Request Drive',api + '/request');
    await send(a,'Grant Drive',api + '/grant');
    await Promise.all([checkDrive(a,false),checkDrive(b,true)]);
    const [aPcb,bPcb] = await both(pcb);
    edits.push({...await qualifyChange(bPcb,aPcb,pcb),direction:'Firefox → Chromium'});
    const [aSch,bSch] = await both(sch);
    edits.push({...await qualifyChange(bSch,aSch,sch),direction:'Firefox → Chromium'});
    await send(a,'Release Drive',api + '/revoke');
    await Promise.all([checkDrive(a,true),checkDrive(b,false)]);
    const {snapshot} = await send<{snapshot:Snapshot}>(a,'Save Revision',api + '/checkpoint',201);
    assert.equal(snapshot.parentId,baseline.id);
    assert.equal(snapshot.generation,2);
    assert.notEqual(snapshot.manifestSha256,baseline.manifestSha256);
    for (const target of [pcb,sch]) {
      const prior = await service.readSnapshotFile(project.id,baseline.id,target.file);
      const next = await service.readSnapshotFile(project.id,snapshot.id,target.file);
      assert.notEqual(sha256(prior),sha256(next));
      assert.equal(partId(next,target.kind,'R51'),target.uuid);
      const items = parseSexpr(next.toString('utf8'),target.kind === 'symbol' ? 'kicad_sch' : 'kicad_pcb');
      const component = many(items,target.kind).find(item => property(item,'Reference') === 'R51')!;
      assert.equal(property(component,'Value'),'4.7k');
      if (target.kind === 'symbol') assert.equal(property(component,'Supplier SKU'),'C17673');
    }
    const models = (revision: Snapshot) => revision.manifest.filter(file => file.path.startsWith('models/'));
    assert.deepEqual(models(snapshot),models(baseline));
    const {rows:audit} = await service.pool.query('SELECT actor_id,kind,details FROM collaboration_audit_log WHERE project_id=$1 ORDER BY id',
      [project.id]);
    assert.deepEqual(audit.filter(row => row.kind.startsWith('drive.')).map(row => row.kind),
      ['drive.requested','drive.granted','drive.revoked']);
    assert.equal(audit.filter(row => row.kind === 'annotation.created').length,2);
    for (const client of clients) {
      assert.deepEqual(client.pageErrors, []);
      assert(client.sockets.some(socket => socket.rooms.some(room => room.endsWith(boardName)) && socket.outgoing > 1));
      assert(client.sockets.some(socket => socket.rooms.some(room => room.endsWith(sensorSheet)) && socket.outgoing > 1));
    }
    await a.page.screenshot({path:join(evidence,'fab-r4-review-revision-2.png')});
    return {snapshot,annotations,edits,audit};
  } finally {
    await writeFile(join(evidence,'benchmark-browsers.json'),JSON.stringify({metrics,edits,clients:clients.map(collectBrowser),
      network:harness.network},null,2) + '\n');
    await Promise.all(browsers.map(browser => browser.close()));
  }
}
