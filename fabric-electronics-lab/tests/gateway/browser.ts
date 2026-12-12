import { HocuspocusProvider } from '@hocuspocus/provider';
import * as Y from 'yjs';

type Slot = { atom: string } | { k: string; v: Slot[] } | { item: string };
type KiCadItem = { type: string; parent: string | null; body: Slot[] };
type KiCadDoc = { root: string; items: Record<string, KiCadItem> };
type Delta = { added: Array<KiCadItem & { uuid: string }>; updated: Array<KiCadItem & { uuid: string }>; removed: string[] };

export interface BrowserCodec {
  yToDoc(doc: Y.Doc): KiCadDoc;
  applyDeltaToY(doc: Y.Doc, delta: Delta): void;
}

export function endpointSlots(doc: KiCadDoc, itemId: string): Array<{k: string; v: Slot[]}> {
  const item = doc.items[itemId];
  if (!item) throw new Error('Missing native fixture item');
  const fields = (data: Slot[], names: string[]) =>
    data.filter((slot): slot is {k: string; v: Slot[]} => 'k' in slot && names.includes(slot.k));
  const result = item.type === 'wire'
    ? fields(fields(item.body, ['pts'])[0]?.v ?? [], ['xy'])
    : fields(item.body, ['start', 'end']);
  if (result.length !== 2) throw new Error('Expected two native fixture endpoints');
  return result;
}

export function itemPosition(doc: KiCadDoc, itemId: string): [number, number] {
  const values = endpointSlots(doc, itemId)[0]!.v.map(slot => 'atom' in slot ? Number(slot.atom) : NaN);
  if (values.length !== 2 || values.some(value => !Number.isFinite(value))) throw new Error('Invalid native fixture endpoint');
  return [values[0]!, values[1]!];
}

type Session = {
  doc: Y.Doc;
  provider: HocuspocusProvider;
  authentications: number;
  authDenied: string | null;
};

export function installBrowser(codec: BrowserCodec) {
  const sessions = new Map<string, Session>();
  const get = (room: string) => {
    const session = sessions.get(room);
    if (!session) throw new Error('Room has not been opened');
    return session;
  };
  return {
    open(options: { room: string; url: string; token: string }) {
      if (sessions.has(options.room)) throw new Error('Room is already open');
      const doc = new Y.Doc();
      const session: Session = { doc, provider: undefined!, authentications: 0, authDenied: null };
      session.provider = new HocuspocusProvider({
        name: options.room,
        token: options.token,
        url: options.url,
        document: doc,
        onAuthenticated: () => { session.authentications++; },
        onAuthenticationFailed: ({ reason }) => { session.authDenied = reason; },
      });
      sessions.set(options.room, session);
    },
    status(room: string) {
      const session = get(room);
      const provider = session.provider;
      return { synced: provider.synced, authDenied: session.authDenied, authentications: session.authentications,
        authorizedScope: provider.authorizedScope, unsynced: provider.unsyncedChanges };
    },
    position(room: string, id: string) {
      const doc = codec.yToDoc(get(room).doc);
      return doc.items[id] ? itemPosition(doc, id) : null;
    },
    move(room: string, id: string, dx: number) {
      const { doc } = get(room);
      // The pinned codec exposes atomic slot arrays by reference. Change an
      // independent view so its differ sees the edit and emits a Yjs update.
      const native = structuredClone(codec.yToDoc(doc));
      const item = native.items[id]!;
      const slots = endpointSlots(native, id);
      for (const slot of slots) {
        const x = slot.v[0];
        if (!x || !('atom' in x)) throw new Error('Invalid KiCad x-coordinate');
        x.atom = String(Number(x.atom) + dx);
      }
      let updates = 0;
      const observe = () => { updates++; };
      doc.on('update', observe);
      try {
        codec.applyDeltaToY(doc, { added: [], updated: [{ ...item, uuid: id }], removed: [] });
      } finally {
        doc.off('update', observe);
      }
      if (updates !== 1) throw new Error('Expected exactly one native Yjs edit update, observed ' + updates);
      const result = itemPosition(codec.yToDoc(doc), id);
      const target = itemPosition(native, id);
      if (result.some((value, index) => value !== target[index])) throw new Error('Native local edit missed its target');
      return result;
    },
    syncAgain(room: string) {
      get(room).provider.forceSync();
    },
  };
}

declare global {
  interface Window { e3Gate: ReturnType<typeof installBrowser>; }
}
