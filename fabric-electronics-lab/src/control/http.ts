import type { IncomingMessage, ServerResponse } from 'node:http';

export class HttpError extends Error {
  constructor(public readonly status: number, public readonly code: string) {
    super(code);
    this.name = 'HttpError';
  }
}

export function assertInput(condition: unknown, code = 'invalid_input'): asserts condition {
  if (!condition) throw new HttpError(400, code);
}

export function json(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.setHeader('x-content-type-options', 'nosniff');
  res.end(JSON.stringify(body));
}

export function sendError(res: ServerResponse, error: unknown) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  if (error instanceof HttpError) {
    if (error.status === 401) res.setHeader('www-authenticate', 'Bearer');
    json(res, error.status, { error: error.code });
    return;
  }
  // HTTP responses and durable receipts must never disclose SQL, paths or credentials.
  json(res, 500, { error: 'internal_error' });
}

export function bearer(req: IncomingMessage): string {
  const match = req.headers.authorization?.match(/^Bearer ([A-Za-z0-9._-]{1,8192})$/i);
  if (!match) throw new HttpError(401, 'unauthorized');
  return match[1];
}

export async function readBody(req: IncomingMessage, limit: number, mime: string): Promise<Buffer> {
  const contentType = req.headers['content-type']?.split(';', 1)[0].toLowerCase().trim();
  if (contentType !== mime) throw new HttpError(415, 'unsupported_content_type');
  const length = req.headers['content-length'];
  if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > limit)) {
    req.resume();
    throw new HttpError(413, 'body_too_large');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  // Pausing the iterator on a limit check keeps Node from destroying the socket
  // before the 413 response can be written. The unread input is then drained.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      throw new HttpError(413, 'body_too_large');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export async function readJson(req: IncomingMessage, limit = 64 * 1024): Promise<unknown> {
  const body = await readBody(req, limit, 'application/json');
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid_json');
  }
}

export function record(input: unknown, keys: string[]): Record<string, unknown> {
  assertInput(input && typeof input === 'object' && !Array.isArray(input));
  const result = input as Record<string, unknown>;
  assertInput(Object.keys(result).every(key => keys.includes(key)));
  return result;
}
