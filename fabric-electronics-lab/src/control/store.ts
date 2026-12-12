import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, mkdir, open, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { GetObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';

export const sha256 = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');
const hexKey = /^[a-f0-9]{64}$/;
export const defaultMaxObjectBytes = 64 * 1024 * 1024;
export interface ObjectStore {
  put(content: Buffer, expectedHash?: string): Promise<string>;
  get(hash: string): Promise<Buffer>;
}
function verifyHash(hash: string): void {
  if (!hexKey.test(hash)) throw new Error('Invalid SHA-256 object key');
}
function objectKey(content: Buffer, expected: string | undefined, maxBytes: number) {
  if (content.length > maxBytes) throw new Error('Content-addressed object exceeds its limit');
  const hash = sha256(content);
  if (expected !== undefined && expected !== hash) throw new Error('Object digest mismatch');
  return hash;
}

export class FileObjectStore implements ObjectStore {
  private readonly directory: string;

  constructor(directory: string, private readonly maxBytes = defaultMaxObjectBytes) {
    this.directory = resolve(directory);
  }

  private path(hash: string): string {
    verifyHash(hash);
    return join(this.directory, hash.slice(0, 2), hash);
  }

  async put(content: Buffer, expected?: string): Promise<string> {
    const hash = objectKey(content, expected, this.maxBytes);
    const directory = join(this.directory, hash.slice(0, 2));
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = join(directory, '.' + randomUUID());
    await writeFile(temporary, content, { flag: 'wx', mode: 0o600 });
    try {
      await link(temporary, this.path(hash));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      await this.get(hash);
    } finally {
      await unlink(temporary);
    }
    return hash;
  }

  async get(hash: string): Promise<Buffer> {
    const opened = await open(this.path(hash), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await opened.stat();
      if (!stat.isFile() || stat.size > this.maxBytes) throw new Error('Invalid stored object');
      const bytes = await opened.readFile();
      objectKey(bytes, hash, this.maxBytes);
      return bytes;
    } finally {
      await opened.close();
    }
  }
}

export class S3ObjectStore implements ObjectStore {
  constructor(private readonly client: S3Client, private readonly bucket: string, private readonly prefix = 'sha256/',
    private readonly maxBytes = defaultMaxObjectBytes) {}

  async put(content: Buffer, expected?: string): Promise<string> {
    const hash = objectKey(content, expected, this.maxBytes);
    try {
      await this.client.send(new PutObjectCommand({
        Bucket: this.bucket, Key: this.prefix + hash, Body: content,
        ContentType: 'application/octet-stream', IfNoneMatch: '*',
        Metadata: { sha256: hash },
      }));
    } catch (error) {
      if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode !== 412) throw error;
      await this.get(hash);
    }
    return hash;
  }

  async get(hash: string): Promise<Buffer> {
    verifyHash(hash);
    const response = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: this.prefix + hash }));
    if (!response.Body || !Number.isInteger(response.ContentLength) || response.ContentLength! > this.maxBytes) {
      (response.Body as { destroy?: () => void } | undefined)?.destroy?.();
      throw new Error('Missing or oversized object');
    }
    const bytes = Buffer.from(await response.Body.transformToByteArray());
    objectKey(bytes, hash, this.maxBytes);
    return bytes;
  }
}
