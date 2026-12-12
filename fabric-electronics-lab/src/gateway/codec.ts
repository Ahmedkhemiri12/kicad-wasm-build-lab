import type { Doc } from 'yjs';

export type NativeSlot = { atom: string } | { k: string; v: NativeSlot[] } | { item: string };
export type NativeItem = { type: string; parent: string | null; body: NativeSlot[] };
export type NativeDocument = {
  root: string;
  items: Record<string, NativeItem>;
  layout: NativeSlot[];
};

export interface ClassroomCodec {
  /** Apply the pinned upstream's native KiCad representation to a fresh Y.Doc. */
  seed(path: string, bytes: Uint8Array, doc: Doc): void;
  /** Validate and serialize a complete KiCad document. */
  nativeFile(path: string, doc: Doc): Buffer;
}
