// Prepare the verified editor JavaScript to run without runtime code generation.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';

const [verifiedEditor, output, evidence] = process.argv.slice(2);
assert.equal(process.env.GITHUB_ACTIONS, 'true', 'The sidecar is generated only on the hosted runner');
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
assert(verifiedEditor && output && evidence);
const inputHash = '91f071b2208ce2e1b3414347e57648bde6609493664e438d4383cd161893d47c';
const wasmHash = '3b1354e772763b17034a8efae838f8c5bae176385a1ea4d4ba470ca00bcca964';
const digest = data => createHash('sha256').update(data).digest('hex');
const original = await readFile(path.join(verifiedEditor, 'kicad_editor.js'));
assert.equal(digest(original), inputHash, 'Unrecognized compiler-generated sidecar');
assert.equal(digest(await readFile(path.join(verifiedEditor, 'kicad_editor.wasm'))), wasmHash);
let code = original.toString('utf8');
assert.equal((code.match(/\bnew Function\(/g) ?? []).length, 2);

function replaceRange(start, end, replacement) {
  const lower = code.indexOf(start);
  assert(lower >= 0 && code.indexOf(start, lower + start.length) === -1, 'Cached sidecar start marker changed');
  const upper = code.indexOf(end, lower + start.length);
  assert(upper >= 0, 'Cached sidecar end marker changed');
  code = code.slice(0, lower) + replacement + code.slice(upper);
}

// Adapt the static dispatcher described by the Emscripten 6.0.6
// DYNAMIC_EXECUTION=0 branch. Preserve assertions and per-call JSPI state.
// https://github.com/emscripten-core/emscripten/blob/6.0.6/src/lib/libembind.js#L631-L755
replaceRange('function createJsInvoker(', 'function getRequiredArgCount(', '');
replaceRange('  // Build the arguments that will be passed into the closure around the invoker\n',
  '  return createNamedFunction(humanName, invokerFn);',
  [
    '  const firstParameter = isClassMethodFunc ? 1 : 2;',
    '  function invokerFn(...values) {',
    '    checkArgCount(values.length, minArgs, expectedArgCount, humanName, throwBindingError);',
    '    const cleanupStack = needsDestructorStack ? [] : null;',
    '    const argumentsOnWire = [];',
    '    for (let index = firstParameter; index < argCount; index++) {',
    '      const value = index === 1 ? this : values[index - 2];',
    '      argumentsOnWire.push(argTypes[index].toWireType(cleanupStack, value));',
    '    }',
    '    const result = cppInvokerFunc(cppTargetFunc, ...argumentsOnWire);',
    '    const complete = value => {',
    '      if (cleanupStack) runDestructors(cleanupStack);',
    '      else {',
    '        for (let index = firstParameter; index < argCount; index++) {',
    '          const destroy = argTypes[index].destructorFunction;',
    '          if (destroy !== null) destroy(argumentsOnWire[index - firstParameter]);',
    '        }',
    '      }',
    '      return returns ? argTypes[0].fromWireType(value) : undefined;',
    '    };',
    '    return isAsync ? result.then(complete) : complete(result);',
    '  }',
    '',
  ].join('\n'));

// Preserve the generated Wasm ABI's kind values, stride and void handling.
// https://github.com/emscripten-core/emscripten/blob/6.0.6/src/lib/libemval.js#L273-L340
replaceRange('  var captures = {\n    "toValue": Emval.toValue\n  };',
  '  var functionName = ' + String.fromCharCode(96) + 'methodCaller<',
  [
    '  function invokerFunction(handle, methodName, destructorsRef, wireAddress) {',
    '    const values = argFromPtr.map((read, index) => read(wireAddress + index * GenericWireTypeSize));',
    '    let result;',
    '    switch (kind) {',
    '      case 0: {',
    '        const callable = Emval.toValue(handle);',
    '        result = callable(...values);',
    '        break;',
    '      }',
    '      case 1: {',
    '        const receiver = Emval.toValue(handle);',
    '        result = receiver[getStringOrSymbol(methodName)](...values);',
    '        break;',
    '      }',
    '      case 2:',
    '        result = Reflect.construct(Emval.toValue(handle), values);',
    '        break;',
    '      case 3:',
    '        result = values.at(-1);',
    '        break;',
    '      default:',
    '        throw new Error("Unrecognized Emscripten invoker kind");',
    '    }',
    '    return retType.isVoid ? undefined : emval_returnValue(toReturnWire, destructorsRef, result);',
    '  }',
    '',
  ].join('\n'));

assert(!/\b(?:new\s+Function|eval)\s*\(/.test(code), 'Unexpected dynamic execution remains in the sidecar');
new vm.Script(code, { filename: 'kicad_editor.js' });

await mkdir(output, { mode: 0o700 });
const inventory = [];
for (const entry of (await readdir(verifiedEditor, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
  assert(entry.isFile(), 'Unexpected editor asset layout');
  const target = path.join(output, entry.name);
  if (entry.name === 'kicad_editor.js') await writeFile(target, code);
  else await copyFile(path.join(verifiedEditor, entry.name), target);
  const served = await readFile(target);
  inventory.push({ file: entry.name, bytes: served.length, sha256: digest(served) });
}
assert.equal(inventory.find(row => row.file === 'kicad_editor.wasm')?.sha256, wasmHash);
const assetManifest = JSON.stringify(inventory, null, 2) + '\n';
await writeFile(path.join(evidence, 'csp-editor-artifacts.json'), assetManifest);
await writeFile(path.join(evidence, 'csp-sidecar-binding.json'), JSON.stringify({
  emscriptenVersion: '6.0.6', inputJavaScriptSha256: inputHash,
  actualJavaScriptSha256: digest(code), wasmSha256: wasmHash,
  bundleManifestSha256: digest(assetManifest), nativeRecompiled: false,
  transformed: ['Embind invoker', 'Emval invoker'],
  sources: [
    'https://github.com/emscripten-core/emscripten/blob/6.0.6/src/lib/libembind.js#L631-L755',
    'https://github.com/emscripten-core/emscripten/blob/6.0.6/src/lib/libemval.js#L273-L340',
  ],
}, null, 2) + '\n');
console.log('Verified exact WASM digest and prepared a static JavaScript sidecar under strict CSP.');
