import { crc32 } from 'node:zlib';
import { fromBuffer, type Entry, type ZipFile } from 'yauzl';
import { HttpError } from './http.js';

export const limits = Object.freeze({
  archiveBytes: 16 * 1024 * 1024,
  fileBytes: 8 * 1024 * 1024,
  uncompressedBytes: 32 * 1024 * 1024,
  files: 256,
  entries: 512,
});
const extension = /\.kicad_(pcb|sch|pro|dru|mod|sym|wks)$/i;
const reserved = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;
export type FileInput = { path: string; bytes: Buffer };
export const trustedStepModelPath = /^models\/[A-Za-z0-9][A-Za-z0-9._-]{0,112}\.step$/;
export const trustedProjectLibraryPath = /^(?:(?:sym|fp)-lib-table|libraries\/symbols\/(?:[A-Za-z0-9][A-Za-z0-9._-]*\.kicad_symdir\/)?[A-Za-z0-9][A-Za-z0-9._+-]*\.kicad_sym|libraries\/footprints\/[A-Za-z0-9][A-Za-z0-9._-]*\.pretty\/[A-Za-z0-9][A-Za-z0-9._,-]*\.kicad_mod)$/;

export function validatePath(path: unknown, directory = false, trustedInternal = false): string {
  if (typeof path !== 'string' || !path || path.length > 200) throw new HttpError(400, 'invalid_archive_path');
  if (trustedInternal && (trustedStepModelPath.test(path) || trustedProjectLibraryPath.test(path))) return path;
  const segments = path.split('/');
  if (segments.length > 16 || segments.some(segment =>
    !/^[A-Za-z0-9][A-Za-z0-9._ -]{0,119}$/.test(segment) || /[ .]$/.test(segment) || reserved.test(segment))) {
    throw new HttpError(400, 'invalid_archive_path');
  }
  if (!directory && !extension.test(path)) throw new HttpError(400, 'disallowed_archive_extension');
  return path;
}

export function validateFiles(input: readonly FileInput[], trustedModelPaths?: ReadonlySet<string>): FileInput[] {
  if (input.length === 0 || input.length > limits.files) throw new HttpError(413, 'invalid_file_count');
  const files: FileInput[] = [];
  const paths = new Set<string>();
  let total = 0;
  for (const file of input) {
    const path = validatePath(file.path, false, trustedModelPaths?.has(file.path));
    const folded = path.toLowerCase();
    if (paths.has(folded)) throw new HttpError(400, 'duplicate_archive_path');
    paths.add(folded);
    total += file.bytes.length;
    if (file.bytes.length === 0 || file.bytes.length > limits.fileBytes || total > limits.uncompressedBytes) {
      throw new HttpError(413, 'uncompressed_size_limit');
    }
    files.push({ path, bytes: file.bytes });
  }
  for (const file of files) {
    const segments = file.path.toLowerCase().split('/');
    for (let index = 1; index < segments.length; index += 1) {
      if (paths.has(segments.slice(0, index).join('/'))) throw new HttpError(400, 'conflicting_archive_path');
    }
  }
  return files;
}

function readEntry(zip: ZipFile): Promise<Entry | null> {
  return new Promise((resolve, reject) => {
    const entry = (item: Entry) => { clean(); resolve(item); };
    const end = () => { clean(); resolve(null); };
    const error = (cause: Error) => { clean(); reject(cause); };
    const clean = () => { zip.off('entry', entry); zip.off('end', end); zip.off('error', error); };
    zip.once('entry', entry);
    zip.once('end', end);
    zip.once('error', error);
    zip.readEntry();
  });
}

function readStream(zip: ZipFile, entry: Entry) {
  return new Promise<NodeJS.ReadableStream>((resolve, reject) => {
    zip.openReadStream(entry, (error, stream) => {
      if (error || !stream) reject(error ?? new Error('No entry stream'));
      else resolve(stream);
    });
  });
}

export async function readArchive(body: Buffer): Promise<FileInput[]> {
  if (body.length > limits.archiveBytes) throw new HttpError(413, 'archive_too_large');
  let zip: ZipFile | undefined;
  try {
    zip = await new Promise<ZipFile>((resolve, reject) => fromBuffer(body, {
      lazyEntries: true, autoClose: false, decodeStrings: true,
      strictFileNames: true, validateEntrySizes: true,
    }, (error, opened) => {
      if (error || !opened) reject(error ?? new Error('No archive'));
      else resolve(opened);
    }));
    if (zip.entryCount > limits.entries) throw new HttpError(413, 'invalid_archive_entry_count');
    const output: FileInput[] = [];
    const directories = new Set<string>();
    let total = 0;
    for (let entry = await readEntry(zip); entry; entry = await readEntry(zip)) {
      const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
      const directory = entry.fileName.endsWith('/');
      const path = validatePath(directory ? entry.fileName.slice(0, -1) : entry.fileName, directory);
      if (mode !== 0 && mode !== (directory ? 0o040000 : 0o100000)) {
        throw new HttpError(400, 'invalid_archive_entry_type');
      }
      if (entry.isEncrypted()) throw new HttpError(400, 'encrypted_archive_entry');
      if (directory) {
        if (entry.uncompressedSize !== 0 || entry.compressedSize !== 0) throw new HttpError(400, 'invalid_archive_directory');
        if (directories.has(path.toLowerCase())) throw new HttpError(400, 'duplicate_archive_path');
        directories.add(path.toLowerCase());
        continue;
      }
      if (output.length >= limits.files) throw new HttpError(413, 'invalid_file_count');
      if (entry.uncompressedSize === 0 || entry.uncompressedSize > limits.fileBytes ||
          total + entry.uncompressedSize > limits.uncompressedBytes) throw new HttpError(413, 'uncompressed_size_limit');
      const stream = await readStream(zip, entry);
      const chunks: Buffer[] = [];
      let seen = 0;
      for await (const chunk of stream) {
        const bytes = Buffer.from(chunk);
        seen += bytes.length;
        if (seen > limits.fileBytes || total + seen > limits.uncompressedBytes) {
          throw new HttpError(413, 'uncompressed_size_limit');
        }
        chunks.push(bytes);
      }
      const bytes = Buffer.concat(chunks, seen);
      if (seen !== entry.uncompressedSize || crc32(bytes) !== entry.crc32) {
        throw new HttpError(400, 'archive_integrity_failure');
      }
      total += seen;
      output.push({ path, bytes });
    }
    const files = validateFiles(output);
    if (files.some(file => directories.has(file.path.toLowerCase()))) throw new HttpError(400, 'conflicting_archive_path');
    return files;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, 'invalid_zip');
  } finally {
    zip?.close();
  }
}
