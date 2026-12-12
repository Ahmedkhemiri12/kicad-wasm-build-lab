import { build } from 'esbuild';
import { resolve } from 'node:path';
import { loadPinnedCodec, nativeCodecImports } from '../../src/gateway/native-codec.js';

export async function makeFixtureCodec(source: string, scratch: string) {
  const native = await loadPinnedCodec(source, scratch);
  const browser = await build({
    // Browser and pinned source must resolve the same Yjs runtime.
    stdin: {
      contents: nativeCodecImports(source) +
        'import { installBrowser } from "./tests/gateway/browser.ts";\n' +
        'window.e3Gate = installBrowser({ yToDoc, applyDeltaToY });\n',
      resolveDir: process.cwd(),
      loader: 'ts',
    },
    alias: { yjs: resolve('node_modules/yjs'), zod: resolve('node_modules/zod') },
    bundle: true, write: false, format: 'esm', platform: 'browser', target: ['firefox140', 'chrome130'],
  });
  return { ...native, browserJs: browser.outputFiles[0]!.contents };
}
