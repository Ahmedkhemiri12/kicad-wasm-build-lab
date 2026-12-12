import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { mcadManifestSchema } from '../../src/worker/geometry-contract.ts';

const directory = process.env.E4S_EVIDENCE;
assert(directory);
const readJson = async (path: string) => JSON.parse(await readFile(join(directory, path), 'utf8'));
const csp = await readJson('csp-patch-audit.json');
const stub = await readJson('corresponding-source/binding.json');
const raw = await readJson('mcad_package/fabric-ecad-mcad.json');
const signature = await readFile(join(directory, 'mcad_package/board.step'));
const manifest = mcadManifestSchema.parse(raw);
assert.equal(manifest.step.bytes, signature.length);
assert.equal(manifest.step.sha256, createHash('sha256').update(signature).digest('hex'));
assert.match(signature.toString('utf8'), /^ISO-10303-21;/);
assert.match(signature.toString('utf8'), /MANIFOLD_SOLID_BREP\(/);
assert.match(signature.toString('utf8'), /END-ISO-10303-21;\s*$/);
assert.equal(manifest.boardThickness, 1.6);
assert(manifest.mountingHoles.some(hole => hole.reference === 'H1' && hole.drillMm.includes(3.2)));
assert(manifest.missing3DModels.some(model => model.reference === 'H1'));
const required = ['units', 'boardThickness', 'outlinePolygon', 'mountingHoles', 'origin', 'missing3DModels'];
for (const key of required) {
  const damaged = { ...raw };
  delete damaged[key];
  assert.equal(mcadManifestSchema.safeParse(damaged).success, false, key);
}
assert(csp.pcbjamCheckoutUnmodifiedByInvokers && csp.patchAppliedAndMatched);
assert(stub.applies_to_pristine_source && !stub.cache_rebuild && csp.wasmSha256 === stub.wasm_sha256);
const report = { status: 'PASS', csp, stub, manifest, missingFieldRejections: required };
await writeFile(join(directory, '00_hygiene.json'), JSON.stringify(report, null, 2) + '\n');
await writeFile(join(directory, '00_hygiene.md'), [
  '# 00 — GPL and ECAD–MCAD hygiene', '',
  '- PASS. Both static CSP invokers transform the generated Emscripten JavaScript sidecar. The pinned PCBJam checkout was clean during the audit.',
  '- Invoker implementation commit ' + csp.sidecarImplementationCommit + '. Exact patch ' + csp.patch + ' SHA-256 ' + csp.patchSha256 + '.',
  '- 3D-disabled stub build commit ' + stub.build_harness_commit + '. Exact patch ' + stub.patch_file + ' SHA-256 ' + stub.patch_sha256 + '.',
  '- PASS. KiCad CLI 10.0.7 produced a ' + signature.length + '-byte STEP solid with SHA-256 ' + manifest.step.sha256 + '.',
  '- The paired fabric-ecad-mcad/v1 manifest passed strict schema validation. Removing any of the six required fields failed validation.', '',
].join('\n'));
console.log('E4S_HYGIENE ' + JSON.stringify(report));
