import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import type { Doc } from 'yjs';
import type { ClassroomCodec, NativeDocument } from './codec.js';

const pcbjam = 'ad61129194b6ab81250d13692797ca4657729373';
const shared = '1c51651a7839058a14586bb89b9c7339a039dc85';
const run = promisify(execFile);

export function nativeCodecImports(upstreamDir: string): string {
  const sources = resolve(upstreamDir, 'web/pcbjam-shared/src');
  return 'import { fileToDoc, docToFile } from ' + JSON.stringify(resolve(sources, 'kicad-doc.ts')) + ';\n' +
    'import { docToY, yToDoc, applyDeltaToY } from ' + JSON.stringify(resolve(sources, 'kicad-y.ts')) + ';\n';
}

function nativeRoot(path: string) {
  if (path.endsWith('.kicad_pcb')) return 'kicad_pcb';
  if (path.endsWith('.kicad_sch')) return 'kicad_sch';
  throw new Error('Unsupported classroom native extension');
}

type PinnedNativeApi = {
  fileToDoc(value: string): NativeDocument;
  docToFile(doc: NativeDocument): string;
  docToY(doc: NativeDocument, target: Doc): void;
  yToDoc(doc: Doc): NativeDocument;
};

export async function loadPinnedCodec(upstreamDir: string, writableScratch: string) {
  const upstream = resolve(upstreamDir);
  const dependency = resolve(upstream, 'web/pcbjam-shared');
  const [projectPin, libraryPin] = await Promise.all([
    run('git', ['-C', upstream, 'rev-parse', 'HEAD']),
    run('git', ['-C', dependency, 'rev-parse', 'HEAD']),
    run('git', ['-C', dependency, 'diff', '--quiet', 'HEAD', '--', 'src']),
  ]);
  if (projectPin.stdout.trim() !== pcbjam || libraryPin.stdout.trim() !== shared) {
    throw new Error('The KiCad classroom codec requires the exact pinned public source');
  }

  const compiled = await build({
    stdin: {
      contents: nativeCodecImports(upstream) + 'export { fileToDoc, docToFile, docToY, yToDoc };',
      resolveDir: upstream,
    },
    bundle: true, write: false, format: 'esm', platform: 'node',
    plugins: [{
      name: 'canonical-native-codec-runtime',
      setup(builder) {
        builder.onResolve({ filter: /^(yjs|zod)$/ }, args => ({
          path: import.meta.resolve(args.path), external: true,
        }));
      },
    }],
  });
  const scratch = resolve(writableScratch);
  await mkdir(scratch, { recursive: true });
  const stage = await mkdtemp(resolve(scratch, 'native-codec-'));
  const moduleFile = resolve(stage, 'compile.mjs');
  await writeFile(moduleFile, compiled.outputFiles[0]!.contents);
  const api = await import(pathToFileURL(moduleFile).href) as PinnedNativeApi;

  const decode = new TextDecoder('utf-8', { fatal: true });
  const codec: ClassroomCodec = {
    seed(path, bytes, doc) {
      const native = api.fileToDoc(decode.decode(bytes));
      if (native.root !== nativeRoot(path)) throw new Error('Native file root does not match classroom room');
      api.docToY(native, doc);
    },
    nativeFile(path, doc) {
      const native = api.yToDoc(doc);
      if (native.root !== nativeRoot(path)) throw new Error('Native document root cannot change');
      const result = api.docToFile(native);
      const reparsed = api.fileToDoc(result);
      if (reparsed.root !== native.root) throw new Error('Serialized native document failed validation');
      const bytes = Buffer.from(result);
      if (bytes.length > 16 * 1024 * 1024) throw new Error('Serialized classroom file is too large');
      return bytes;
    },
  };
  return { codec, fileToDoc: api.fileToDoc, yToDoc: api.yToDoc };
}
