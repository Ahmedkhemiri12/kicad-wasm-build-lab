import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { HocuspocusProvider, HocuspocusProviderWebsocket, MessageType } from '@hocuspocus/provider';
import { build } from 'esbuild';
import { createDecoder, readVarInt, readVarString, readVarUint } from 'lib0/decoding';
import { WebSocket } from 'ws';
import type { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import type { NativeDocument } from '../../src/gateway/codec.js';
import { loadPinnedCodec, nativeCodecImports } from '../../src/gateway/native-codec.js';
import { endpointSlots, itemPosition, type BrowserCodec } from '../gateway/browser.js';

export type Viewport = { cx: number; cy: number; halfW: number; halfH: number };
type PresenceUser = { id: string; name: string; color: string };
type FollowTarget = { clientId: number; userId: string; name: string };
type PresencePeer = {
  clientId: number;
  user: PresenceUser;
  cursor: { x: number; y: number } | null;
  viewport?: Viewport | null;
};
type Presence = {
  peers(): PresencePeer[];
  setCursor(pos: { x: number; y: number } | null): void;
  setViewport(rect: Viewport): void;
  destroy(): void;
};
type Follow = { follow(target: FollowTarget): void; following(): FollowTarget | null; destroy(): void };

// Match the pinned browser provider's classroom transport behavior.
class ClassroomPresenceProvider extends HocuspocusProvider {
  override awarenessUpdateHandler(changes: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) {
    if (origin === this) return;
    const self = this.document.clientID;
    const own = {
      added: changes.added.filter(id => id === self),
      updated: changes.updated.filter(id => id === self),
      removed: changes.removed.filter(id => id === self),
    };
    if (own.added.length || own.updated.length || own.removed.length) super.awarenessUpdateHandler(own, origin);
  }
}

type EditorCodec = BrowserCodec & {
  createPresence(opts: { awareness: Awareness; user: PresenceUser; tool: string }): Presence;
  createFollow(opts: {
    presence: Presence;
    fit(cx: number, cy: number, hw: number, hh: number): void;
  }): Follow;
};

export async function loadClientCodec(source: string, scratch: string) {
  const native = await loadPinnedCodec(source, scratch);
  const expectedPatch = await readFile(new URL('../../../patches/e4-shell-presence-capacity.patch', import.meta.url), 'utf8');
  const { stdout: collabDiff } = await promisify(execFile)('git',
    ['-C', source, 'diff', '--full-index', 'HEAD', '--', 'web/standalone/src/wasm/collab']);
  assert.equal(collabDiff.replaceAll('\r\n', '\n'), expectedPatch.replaceAll('\r\n', '\n'),
    'Apply the exact tracked classroom presence capacity patch before the CI soak');
  const collab = resolve(source, 'web/standalone/src/wasm/collab');
  const wire = resolve(source, 'web/pcbjam-shared/src/presence-wire.ts');
  const bundled = await build({
    stdin: {
      contents: nativeCodecImports(source) +
        'export { yToDoc, applyDeltaToY };\n' +
        'export { createPresence } from ' + JSON.stringify(resolve(collab, 'presence.ts')) + ';\n' +
        'export { createFollow } from ' + JSON.stringify(resolve(collab, 'follow-user.ts')) + ';\n',
      resolveDir: source,
    },
    bundle: true, write: false, format: 'esm', platform: 'node',
    plugins: [{
      name: 'canonical-soak-client-runtime',
      setup(builder) {
        builder.onResolve({ filter: /^(yjs|zod)$/ }, args => ({
          path: import.meta.resolve(args.path), external: true,
        }));
        builder.onResolve({ filter: /^@pcbjam\/shared$/ }, () => ({ path: wire }));
      },
    }],
  });
  const modulePath = resolve(scratch, 'editor-client-codec.mjs');
  await writeFile(modulePath, bundled.outputFiles[0]!.contents);
  const editor = await import(pathToFileURL(modulePath).href) as EditorCodec;
  return { ...native, editor };
}

export function translated(codec: EditorCodec, doc: Y.Doc, id: string, dx: number) {
  const native = structuredClone(codec.yToDoc(doc));
  const item = native.items[id];
  assert(item, 'Pinned PCB fixture has its editable track');
  for (const endpoint of endpointSlots(native, id)) {
    const x = endpoint.v[0];
    assert(x && 'atom' in x, 'Track endpoint x coordinate must be native KiCad data');
    x.atom = String(Number(x.atom) + dx);
  }
  const updates: Uint8Array[] = [];
  const capture = (update: Uint8Array) => updates.push(update);
  doc.on('update', capture);
  try {
    codec.applyDeltaToY(doc, { added: [], updated: [{ ...item, uuid: id }], removed: [] });
  } finally {
    doc.off('update', capture);
  }
  assert.equal(updates.length, 1, 'One native edit must emit exactly one Yjs update');
  assert.deepEqual(itemPosition(codec.yToDoc(doc), id), itemPosition(native, id));
  return updates[0]!;
}

export type Actor = { name: string; role: 'owner' | 'viewer' | 'tutor'; token: string };
export function openClient(actor: Actor, room: string, origin: string, endpoint: string, codec: EditorCodec) {
  const url = origin.replace('http:', 'ws:') + endpoint;
  class LocalSocket extends WebSocket {
    constructor(address: string) {
      assert.equal(address, url, 'Soak transport must connect only to the loopback lab gateway');
      super(address, { origin, perMessageDeflate: false });
    }
  }
  const transport = new HocuspocusProviderWebsocket({
    url, WebSocketPolyfill: LocalSocket, autoConnect: false, maxAttempts: 1, timeout: 15_000,
  });
  const doc = new Y.Doc();
  let authentications = 0;
  let framesReceived = 0;
  let awarenessFramesSent = 0;
  let awarenessFramesReceived = 0;
  let authFailure = '';
  const acknowledgements: { at: number; accepted: boolean }[] = [];
  const provider = new ClassroomPresenceProvider({
    name: room,
    token: actor.token,
    document: doc,
    websocketProvider: transport,
    onAuthenticated: () => { authentications++; },
    onAuthenticationFailed: ({ reason }) => { authFailure = reason; },
    onOutgoingMessage: ({ message }) => {
      if (message.type === MessageType.Awareness) awarenessFramesSent++;
    },
    onMessage: ({ event }) => {
      framesReceived++;
      const decoder = createDecoder(new Uint8Array(event.data as ArrayBuffer));
      assert.equal(readVarString(decoder), room, 'Socket received a different classroom document');
      const type = readVarUint(decoder);
      if (type === MessageType.Awareness) awarenessFramesReceived++;
      if (type === MessageType.SyncStatus) {
        acknowledgements.push({ at: performance.now(), accepted: readVarInt(decoder) === 1 });
      }
    },
  });
  provider.attach();
  assert(provider.awareness);
  const presence = codec.createPresence({
    awareness: provider.awareness,
    user: { id: actor.name, name: actor.name, color: '#14b8a6' },
    tool: 'pcbnew',
  });
  let fitted: Viewport | undefined;
  let fits = 0;
  const follow = codec.createFollow({
    presence,
    fit(cx, cy, halfW, halfH) {
      fitted = { cx, cy, halfW, halfH };
      fits++;
    },
  });
  return {
    actor, doc, provider, transport, presence, follow, acknowledgements,
    get authentications() { return authentications; },
    get framesReceived() { return framesReceived; },
    get awarenessFramesSent() { return awarenessFramesSent; },
    get awarenessFramesReceived() { return awarenessFramesReceived; },
    get authFailure() { return authFailure; },
    get fitted() { return fitted; },
    get fits() { return fits; },
    async connect() { await transport.connect(); },
    drop() {
      const socket = transport.webSocket;
      assert(socket instanceof LocalSocket);
      // Pause automatic retries during the simulated outage, then abort the actual socket.
      transport.shouldConnect = false;
      socket.terminate();
    },
    close() {
      follow.destroy();
      presence.destroy();
      provider.destroy();
      transport.destroy();
      doc.destroy();
    },
  };
}

export type LoadClient = ReturnType<typeof openClient>;

export function position(codec: EditorCodec, document: Y.Doc, id: string) {
  const native = codec.yToDoc(document) as NativeDocument;
  return native.items[id] ? itemPosition(native, id) : undefined;
}
