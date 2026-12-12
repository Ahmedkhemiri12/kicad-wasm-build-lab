import { build } from 'esbuild';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ClassroomCodec } from '../../src/gateway/codec.js';
import type { itemPosition } from './browser.js';

const root = (path: string) => path.endsWith('.kicad_pcb') ? 'kicad_pcb' : 'kicad_sch';

function entryImport(source: string) {
  const dir = resolve(source, 'web/pcbjam-shared/src');
  return 'import { fileToDoc, docToFile } from ' + JSON.stringify(resolve(dir, 'kicad-doc.ts')) + ';\n' +
    'import { docToY, yToDoc, applyDeltaToY } from ' + JSON.stringify(resolve(dir, 'kicad-y.ts')) + ';\n';
}

export async function makeFixtureCodec(source: string, scratch: string) {
  const built = await build({
    stdin: { contents: entryImport(source) + 'export { fileToDoc, docToFile, docToY, yToDoc };', resolveDir: process.cwd() },
    bundle: true, write: false, format: 'esm', platform: 'node', external: ['yjs', 'zod'],
  });
  const moduleFile = resolve(scratch, 'pinned-native-codec.mjs');
  await writeFile(moduleFile, built.outputFiles[0]!.contents);
  const api = await import(pathToFileURL(moduleFile).href) as {
    fileToDoc(value: string): Parameters<typeof itemPosition>[0];
    docToFile(doc: Parameters<typeof itemPosition>[0]): string;
    docToY(doc: Parameters<typeof itemPosition>[0], target: Parameters<ClassroomCodec['nativeFile']>[1]): void;
    yToDoc(doc: Parameters<ClassroomCodec['nativeFile']>[1]): Parameters<typeof itemPosition>[0];
  };
  const decode = new TextDecoder('utf-8', { fatal: true });
  const codec: ClassroomCodec = {
    seed(path, bytes, doc) {
      const native = api.fileToDoc(decode.decode(bytes));
      if (native.root !== root(path)) throw new Error('Native file root does not match classroom room');
      api.docToY(native, doc);
    },
    nativeFile(path, doc) {
      const native = api.yToDoc(doc);
      if (native.root !== root(path)) throw new Error('Native document root cannot change');
      const result = api.docToFile(native);
      const reparsed = api.fileToDoc(result);
      if (reparsed.root !== native.root) throw new Error('Serialized native document failed validation');
      const bytes = Buffer.from(result);
      if (bytes.length > 16 * 1024 * 1024) throw new Error('Serialized classroom file is too large');
      return bytes;
    },
  };

  const browser = await build({
    // Browser and pinned source must resolve the same Yjs runtime.
    stdin: {
      contents: entryImport(source) +
        'import { installBrowser } from "./tests/gateway/browser.ts";\n' +
        'window.e3Gate = installBrowser({ yToDoc, applyDeltaToY });\n',
      resolveDir: process.cwd(),
      loader: 'ts',
    },
    alias: { yjs: resolve('node_modules/yjs'), zod: resolve('node_modules/zod') },
    bundle: true, write: false, format: 'esm', platform: 'browser', target: ['firefox140', 'chrome130'],
  });
  return { codec, fileToDoc: api.fileToDoc, yToDoc: api.yToDoc, browserJs: browser.outputFiles[0]!.contents };
}
