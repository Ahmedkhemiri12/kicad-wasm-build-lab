import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zipSync } from 'fflate';
import { Pool } from 'pg';
import { createControlPlane, FileObjectStore, JwtAuthority, migrate, sha256, type Snapshot } from '../../src/control/index.js';
import { migrateCatalog } from '../../src/catalog/index.js';
import { auditCatalogBom, catalogBomArguments, readCatalogBom } from '../../src/catalog/bom.js';
import { VerificationWorker } from '../../src/worker/worker.js';
// @ts-expect-error The same-origin lab service is an existing JavaScript module.
import { makeShellService } from '../../src/shell/server.mjs';
import { benchmarkCollaborate, makeBenchmarkBrowser, type Measurement } from './browser.js';
import { benchmarkRules, benchmarkSpice, boardName, boardReview, checkConstruction, exportJob, inspectBoard,
  installBenchmark, readBenchmark, recheckNative, schematicName } from './native.js';

const {E5_BENCHMARK_DIR: input, E5_E6_EVIDENCE: evidence, E5_PROFILE: profile, DATABASE_URL: database,
  NATIVE_KICAD_APP_RUN: appRun, NATIVE_KICAD_BIN_SHA256: nativeDigest, SOURCE_DIR: upstream,
  E4S_SHELL_DIST: shellDist, E2_CSP_EDITOR_DIR: editorDir, E2_WASM_ASSET_ROOT: wasmRoot, E2_TLS_DIR: tlsDir} = process.env;
assert(process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted');
assert(input && evidence && database && appRun && nativeDigest && upstream);
assert.equal(new URL(database).hostname, '127.0.0.1');
assert(profile === 'board' || profile === 'benchmark');
const full = profile === 'benchmark';
if (full) assert(shellDist && editorDir && wasmRoot && tlsDir);

const root = await mkdtemp(join(tmpdir(),'fab-r4-qualification-'));
const schema = 'lab_r4_' + randomBytes(8).toString('hex');
const pool = new Pool({connectionString:database,options:'-c search_path=' + schema});
const store = new FileObjectStore(join(root,'objects'));
const jwtSecret = randomBytes(48).toString('hex');
const tenantId = randomUUID();
const errors: {check:string;error:string}[] = [];
const metrics: Measurement[] = [];
let lab: Awaited<ReturnType<typeof makeShellService>> | undefined;
let browsers: Awaited<ReturnType<typeof makeBenchmarkBrowser>> | undefined;
const results = {
  status:'FAIL', scope:profile, design_review_status:boardReview, errors, metrics,
  design:null as ReturnType<typeof inspectBoard> | null, snapshots:[] as Snapshot[],
  verification: {} as Record<string,unknown>, circuits: {} as Record<string,unknown>,
  review: null as Awaited<ReturnType<typeof benchmarkCollaborate>> | null,
  network:null as unknown,
  earlierPCBRemoteEditMs: {sourceRun:'48960873477',studentToTutor:265.94,tutorToStudent:425.95},
};
const saveJson = (name:string, value:unknown) => writeFile(join(evidence,name),JSON.stringify(value,null,2) + '\n');

async function run<T>(check:string, action:() => Promise<T>): Promise<T|undefined> {
  try {
    console.log('E5_START ' + check);
    const value = await action();
    console.log('E5_PASS ' + check);
    return value;
  } catch (error) {
    const message = error instanceof Error ? error.stack ?? error.message : String(error);
    errors.push({check,error:message});
    console.log('E5_FAIL ' + check + ' ' + message);
    return undefined;
  }
}

async function nativeArchive(snapshot: Snapshot) {
  const members: Record<string,Buffer> = {};
  for (const file of snapshot.manifest) {
    const content = await store.get(file.sha256);
    assert.equal(sha256(content),file.sha256);
    members[file.path] = content;
  }
  await saveJson('fab-r4-rev' + snapshot.generation + '-snapshot.json',snapshot);
  await writeFile(join(evidence!,'fab-r4-rev' + snapshot.generation + '.zip'),zipSync(members,{
    mtime:new Date(Date.UTC(2020,0,1)),
  }));
}

try {
  await pool.query('CREATE SCHEMA ' + schema);
  const benchmark = await readBenchmark(input);
  const designBytes = benchmark.files.find(file => file.path === boardName)!.bytes;
  results.design = inspectBoard(designBytes,benchmark.files.map(file=>file.path));
  await run('four-layer construction', async () => checkConstruction(results.design!,
    benchmark.files.find(file => file.path === schematicName)!.bytes));
  await migrate(pool);
  await migrateCatalog(pool);
  const auth = new JwtAuthority({pool,secret:jwtSecret});
  let control = createControlPlane({pool,store,auth});
  if (full) {
    lab = await makeShellService({pool,store,jwtSecret,upstreamDir:upstream,scratchDir:join(root,'codec'),
      appRun,appBinarySha256:nativeDigest,staticOptions:{dist:join(upstream,'web/standalone/dist'),
        shellDist,editorDir,wasmRoot,tlsDir,compressedDir:join(root,'compressed')}});
    await lab.host.listen();
    control = lab.control;
  }
  const actor = async (name:string) => {
    const token = await control.auth.issue({tenantId,userId:name},
      {expiresAt:Math.floor(Date.now()/1000) + 3600});
    return {name,token,principal:await control.auth.verify(token)};
  };
  const [student,tutor]=await Promise.all([actor('Student'),actor('Tutor')]);
  const project = await control.service.createProject(student.principal,'fab-r4-ctrl-v1','classroom',boardReview);
  assert.equal(project.design_review_status,boardReview);
  const baseline = await installBenchmark(pool,control.service,project,student.principal,tutor.name,benchmark);
  assert.equal(baseline.generation,1);
  results.snapshots.push(baseline);
  await nativeArchive(baseline);
  await pool.query(await readFile(new URL('../../src/worker/verification-jobs.sql',import.meta.url),'utf8'));
  const worker = await VerificationWorker.create({
    db:pool,store,getSnapshot:id=>control.service.getSnapshotById(id),appRun,appBinarySha256:nativeDigest,
    catalogBom:{arguments:catalogBomArguments,audit:(id,csv)=>auditCatalogBom(pool,id,csv)},
  });
  async function qualifyNative(snapshot:Snapshot) {
    for (const kind of ['erc','drc','mfg_pack','mcad_package'] as const) {
      const key = 'revision-' + snapshot.generation + '-' + kind;
      await run(key, async () => {
        const ruleFile = kind === 'drc' ? benchmarkRules(snapshot) : undefined;
        if (kind === 'drc') assert(ruleFile, 'Pinned jlcpcb_4layer_v1 rule file is absent');
        const result = await worker.run({kind, snapshotId:snapshot.id, requestedBy:student.name,
          boardPath:boardName, schematicPath:schematicName, rulesPath:ruleFile});
        const data = await exportJob(result,store,join(evidence!,key));
        const values = recheckNative(kind,data);
        results.verification[key] = {...values,outputSha256:result.outputSha256,
          receiptSha256:result.receiptSha256, rulesSha256:result.rulesSha256};
        if ('findings' in values) assert.equal(values.findings,0,key + ' has native findings');
        if ('missingModels' in values) assert.equal(values.missingModels,0,key + ' has missing STEP models');
        if ('unboundBOMRows' in values) {
          assert.equal(values.unboundBOMRows,0);
          assert.equal(values.catalogIssues,0);
          if(snapshot.generation===2) assert(readCatalogBom(data.get('bom.csv')!).some(row =>
            /(?:^|[,\s])R51(?:$|[,\s])/.test(row.Refs) && row['Supplier SKU']==='C17673' && row.MPN==='0805W8F4701T5E'));
        }
      });
    }
  }
  const spice = (snapshot:Snapshot) => run('revision-' + snapshot.generation + '-real-subcircuits', async () => {
    const name = 'revision-' + snapshot.generation + '-spice';
    results.circuits[name] = await benchmarkSpice({snapshot,store,metadata:benchmark.metadata,
      appRun,nativeDigest,evidence:join(evidence,name)});
  });
  await qualifyNative(baseline);
  await spice(baseline);
  if (full) {
    browsers = await makeBenchmarkBrowser();
    const browser = await run('real-board browser telemetry and review cycle', () => benchmarkCollaborate({
      harness:browsers!,service:control.service,project,baseline,actors:[student,tutor],evidence,metrics}));
    results.network = browsers.network;
    await run('four isolated PCB measurements and warm WASM cache', async () => {
      assert.equal(metrics.length,4,'Both engines must complete each measurement');
      for (const row of metrics) assert(row.coldWasmTransfer > 0 && row.warmWasmTransfer < row.coldWasmTransfer,
        'Warm cache was not observed for ' + JSON.stringify({engine:row.engine,scenario:row.scenario,
          cold:row.coldWasmTransfer,warm:row.warmWasmTransfer}));
    });
    await run('strict browser network and CSP', async () => {
      assert.deepEqual(browsers!.network.denied,[]);
      assert.deepEqual(browsers!.network.csp,[]);
    });
    if (browser) {
      results.review = browser;
      const snapshot = browser.snapshot;
      results.snapshots.push(snapshot);
      await nativeArchive(snapshot);
      await qualifyNative(snapshot);
      await spice(snapshot);
      await run('exact two-revision native visual diff replay',async () => {
        const request = {kind:'visual_diff' as const,snapshotId:baseline.id,snapshotBId:snapshot.id,requestedBy:student.name,
          boardPath:boardName,schematicPath:schematicName};
        const first = await worker.run(request);
        const firstBytes = await exportJob(first,store,join(evidence,'revision-diff'));
        const second = await worker.run(request);
        await exportJob(second,store,join(evidence,'revision-diff-replay'));
        assert.equal(first.outputSha256,second.outputSha256);
        assert.deepEqual(first.files,second.files);
        const report = JSON.parse(firstBytes.get('visual-diff.json')!.toString('utf8'));
        assert.equal(report.overlays.sheets.length,5);
        assert(report.schematic.components.modified.some((row:{before:{reference:string};after:{value:string}})=>
          row.before.reference==='R51' && row.after.value==='4.7k'));
        assert(report.overlays.sheets.some((sheet:{addedPixels:number;removedPixels:number})=>
          sheet.addedPixels + sheet.removedPixels > 0));
        results.verification['exact-visual-diff'] = {outputSha256:first.outputSha256, report};
      });
    } else errors.push({check:'Revision 2 verification and replay',error:'Browser review did not produce an immutable revision'});
  }
  if (!errors.length) results.status = full ? 'PASS' : 'PREFLIGHT PASS';
} catch (error) {
  errors.push({check:'benchmark setup',error:error instanceof Error ? error.stack ?? error.message : String(error)});
} finally {
  if (browsers) await browsers.close();
  if (lab) await lab.close();
  await pool.end();
  await saveJson('fab-r4-qualification.json',results);
  const {design} = results;
  const md = [
    '# 01 — fab-r4-ctrl-v1 controller benchmark', '', '**' + results.status + '**', '',
    'Design review status: `pending_ee_review`. Human EE review is required for physical production.', '',
    ...(design ? [
      '- Physical components: ' + design.metrics.physicalComponents + ' (' + design.metrics.footprints + ' footprints including mounting hardware).',
      '- Board nets: ' + design.metrics.boardNets + '.',
      '- Trace segments/arcs: ' + design.metrics.traces + '. Vias: ' + design.metrics.vias + '.',
      '- Hierarchical schematic files: ' + design.metrics.sheets + ' including root.',
      '- Copper layers: ' + design.metrics.copperLayers.join(', ') + '.',
    ] : []),'',
    ...results.snapshots.map(snapshot=>'- Revision ' + snapshot.generation + ' manifest SHA-256 `' + snapshot.manifestSha256 + '`.'),
    ...metrics.map(row=>'- ' + row.engine + ' ' + row.scenario + ': ' + (row.peakRssKiB/1024).toFixed(2) + ' MiB peak process-tree RSS, '
      + row.warmMs.toFixed(2) + ' ms warm load. WASM transfer cold/warm ' + row.coldWasmTransfer + ' / ' + row.warmWasmTransfer + ' bytes.'),
    ...(results.review?.edits.map(row=>'- ' + row.direction + ' ' + row.tool + ' native edit: ' + row.ms.toFixed(2) + ' ms.') ?? []),
    '',
    ...(errors.length ? ['## Failed or unavailable checks','',...errors.map(row=>'- ' + row.check + ' — ' + row.error.split('\n')[0]),''] : []),
    'The JSON and native job folders contain the recorded inputs, rule findings, timings, hashes and artifact bytes.',
    'Manufacturing rule source [JLCPCB published capabilities](https://jlcpcb.com/capabilities/Capabilities?type=1).', '',
  ];
  await writeFile(join(evidence,'01_fab_r4_benchmark.md'),md.join('\n'));
  console.log('E5_RESULT ' + JSON.stringify({status:results.status,snapshotCount:results.snapshots.length,
    design:design?.metrics, errors:errors.map(row=>({check:row.check,error:row.error.split('\n')[0]}))}));
}
if (errors.length) process.exitCode = 1;
