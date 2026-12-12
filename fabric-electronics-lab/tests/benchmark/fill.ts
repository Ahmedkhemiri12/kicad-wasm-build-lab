import assert from 'node:assert/strict';
import { copyFile, cp, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sha256 } from '../../src/control/store.js';
import { NativeSandbox, defaultTimeoutMs, makeWorkspace, removeWorkspace } from '../../src/worker/sandbox.js';
import { boardName } from './native.js';

const {E5_BENCHMARK_DIR: input, E5_E6_EVIDENCE: evidence,
  NATIVE_KICAD_APP_RUN: appRun, NATIVE_KICAD_BIN_SHA256: digest} = process.env;
assert(process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted');
assert(input && evidence && appRun && digest);
const sandbox = await NativeSandbox.fromVerifiedAppRun(appRun);
assert.equal(await sandbox.nativeBinaryHash(), digest);
const workspace = await makeWorkspace();
try {
  const checkout = await readdir(input,{withFileTypes:true});
  for (const entry of checkout) {
    if (entry.isFile() && /^(?:[\w.-]+\.kicad_(?:pcb|sch|pro|dru|sym)|(?:sym|fp)-lib-table)$/.test(entry.name)) {
      await copyFile(join(input,entry.name),join(workspace.output,entry.name));
    } else if (entry.isDirectory() && entry.name === 'libraries') {
      await cp(join(input,entry.name),join(workspace.output,entry.name),{recursive:true,dereference:false});
    }
  }
  const board = join(workspace.output,boardName);
  const old = sha256(await readFile(board));
  const version = sandbox.exec(workspace,['version'],defaultTimeoutMs);
  assert.equal(version.status,0);
  assert.equal(version.stdout.trim(),'10.0.7');
  const result = sandbox.exec(workspace, ['pcb','drc','--refill-zones','--save-board','--format','json','--units','mm',
    '-o','/output/zone-fill.json','/output/' + boardName],defaultTimeoutMs);
  const report = join(workspace.output,'zone-fill.json');
  if (await stat(report).then(value=>value.isFile(),()=>false)) await copyFile(report,join(evidence,'zone-fill-drc.json'));
  await writeFile(join(evidence,'zone-fill-command.json'), JSON.stringify({binarySha256:digest,before:old,command:result},null,2) + '\n');
  assert(result.status === 0 && !result.error, 'KiCad could not fill benchmark zones: ' + JSON.stringify(result).slice(0,2000));
  const refilled = await readFile(board);
  assert.match(refilled.toString('utf8'), /\(filled_polygon\b/);
  const after = sha256(refilled);
  await copyFile(board,join(input,boardName));
  console.log('E5_REFILL ' + JSON.stringify({before:old,after}));
} finally {
  await removeWorkspace(workspace);
}
