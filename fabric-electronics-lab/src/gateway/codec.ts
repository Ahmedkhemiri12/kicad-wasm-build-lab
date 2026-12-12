import type { Doc } from 'yjs';

export interface ClassroomCodec {
  /** Apply the pinned upstream's native KiCad representation to a fresh Y.Doc. */
  seed(path: string, bytes: Uint8Array, doc: Doc): void;
  /** Validate and serialize a complete KiCad document. */
  nativeFile(path: string, doc: Doc): Buffer;
}
