import { once } from 'node:events';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer as createHttpServer, type RequestListener } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { isIP, type AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { S3Client } from '@aws-sdk/client-s3';
import { Pool } from 'pg';
import {
  createControlPlane, FileObjectStore, JwtAuthority, migrate, sendError, S3ObjectStore, type ObjectStore,
} from './control/index.js';
import { attachGateway, migrateClassroom } from './gateway/index.js';
import { loadPinnedCodec } from './gateway/native-codec.js';

type StorageOptions =
  | { driver: 'file'; directory: string }
  | { driver: 's3'; endpoint: string; bucket: string; accessKeyId: string; secretAccessKey: string; region?: string; prefix?: string };

export interface LabServiceOptions {
  databaseUrl: string;
  databaseSchema: string;
  host: string;
  port: number;
  origin: string;
  jwtSecret: string;
  upstreamDir: string;
  scratchDir: string;
  storage: StorageOptions;
  tls?: { certFile: string; keyFile: string };
}

function loopback(host: string) {
  return host === '::1' || host === '[::1]' || (isIP(host) === 4 && host.startsWith('127.'));
}

function parseWebOrigin(value: string) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Expected an HTTP(S) origin with no path or credentials');
  }
  return url;
}

function storageFor(options: StorageOptions): { store: ObjectStore; client?: S3Client } {
  if (options.driver === 'file') {
    if (!options.directory) throw new Error('File object storage requires a directory');
    return { store: new FileObjectStore(options.directory) };
  }
  const endpoint = parseWebOrigin(options.endpoint);
  if (endpoint.protocol === 'http:' && !loopback(endpoint.hostname)) {
    throw new Error('An S3 endpoint outside loopback requires HTTPS');
  }
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(options.bucket) ||
      !options.accessKeyId || !options.secretAccessKey) {
    throw new Error('S3 object storage requires an explicit bucket, access key, and secret key');
  }
  const client = new S3Client({
    endpoint: endpoint.origin,
    region: options.region ?? 'us-east-1',
    forcePathStyle: true,
    credentials: { accessKeyId: options.accessKeyId, secretAccessKey: options.secretAccessKey },
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
  return { store: new S3ObjectStore(client, options.bucket, options.prefix), client };
}

export async function startLabService(options: LabServiceOptions) {
  const { databaseUrl, databaseSchema, host, port, jwtSecret, tls } = options;
  const database = new URL(databaseUrl);
  if (!['postgresql:', 'postgres:'].includes(database.protocol) ||
      !database.hostname || !database.username || !database.password || database.pathname.length < 2 ||
      database.searchParams.has('options')) {
    throw new Error('Supply an explicit PostgreSQL database URL and credentials without startup option overrides');
  }
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(databaseSchema) ||
      ['public', 'information_schema'].includes(databaseSchema) || databaseSchema.startsWith('pg_')) {
    throw new Error('Supply a separate electronics database schema');
  }
  if (!host || !Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid lab listen address');
  const publicOrigin = parseWebOrigin(options.origin);
  if (tls && publicOrigin.protocol !== 'https:') throw new Error('TLS requires an HTTPS public origin');
  if (!tls && (!loopback(host) || (publicOrigin.protocol === 'http:' && !loopback(publicOrigin.hostname)))) {
    throw new Error('Plain HTTP requires a loopback listener and explicit origin');
  }
  if (publicOrigin.port === '0' && port !== 0) throw new Error('Origin port zero requires an ephemeral listener');
  if (!options.upstreamDir || !options.scratchDir) throw new Error('Supply the pinned source and codec scratch directories');
  if (Buffer.byteLength(jwtSecret) < 32) throw new Error('JWT signing key must contain at least 32 bytes');

  const source = resolve(options.upstreamDir);
  const scratch = resolve(options.scratchDir);
  const tlsOptions = tls ? {
    cert: await readFile(tls.certFile), key: await readFile(tls.keyFile), minVersion: 'TLSv1.2' as const,
  } : undefined;
  await mkdir(scratch, { recursive: true, mode: 0o700 });
  const { codec } = await loadPinnedCodec(source, scratch);
  const { store, client: objectClient } = storageFor(options.storage);
  const pool = new Pool({ connectionString: databaseUrl, options: '-c search_path=' + databaseSchema });
  pool.on('error', () => { console.error('Electronics lab discarded an idle database connection'); });

  const auth = new JwtAuthority({ pool, secret: jwtSecret });
  const control = createControlPlane({ pool, store, auth });
  let gateway: ReturnType<typeof attachGateway> | undefined;
  const handler: RequestListener = async (req, res) => {
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('cache-control', 'no-store');
    try {
      if (await gateway?.handler(req, res)) return;
      await control.handler(req, res);
    } catch (error) {
      sendError(res, error);
    }
  };
  const server = tlsOptions ? createHttpsServer(tlsOptions, handler) : createHttpServer(handler);
  server.headersTimeout = 10_000;
  server.requestTimeout = 60_000;

  let closing: Promise<void> | undefined;
  function close() {
    return closing ??= (async () => {
      try {
        await gateway?.close();
      } finally {
        try {
          if (server.listening) await new Promise<void>((complete, fail) =>
            server.close(error => error ? fail(error) : complete()));
        } finally {
          objectClient?.destroy();
          await pool.end();
        }
      }
    })();
  }

  try {
    const migration = await pool.connect();
    try {
      await migration.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', ['electronics-lab-schema:' + databaseSchema]);
      try {
        await migration.query('CREATE SCHEMA IF NOT EXISTS ' + databaseSchema);
        await migrate(pool);
        await migrateClassroom(pool);
      } finally {
        await migration.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', ['electronics-lab-schema:' + databaseSchema]);
      }
    } finally {
      migration.release();
    }

    server.listen(port, host);
    await once(server, 'listening');
    if (publicOrigin.port === '0') publicOrigin.port = String((server.address() as AddressInfo).port);
    const origin = publicOrigin.origin;
    const instance = attachGateway(server, { origin, pool, auth, service: control.service, codec });
    gateway = instance;
    return { server, control, origin, gateway: instance, close };
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
}

export function labOptionsFromEnv(env: NodeJS.ProcessEnv): LabServiceOptions {
  const required = (name: string) => {
    const value = env[name];
    if (!value) throw new Error('Missing lab environment variable ' + name);
    return value;
  };
  const driver = required('ELECTRONICS_LAB_OBJECT_DRIVER');
  if (driver !== 'file' && driver !== 's3') throw new Error('Object driver must be file or s3');
  const storage: StorageOptions = driver === 'file' ? {
    driver, directory: required('ELECTRONICS_LAB_OBJECT_DIR'),
  } : {
    driver,
    endpoint: required('ELECTRONICS_LAB_S3_ENDPOINT'),
    bucket: required('ELECTRONICS_LAB_S3_BUCKET'),
    accessKeyId: required('ELECTRONICS_LAB_S3_ACCESS_KEY'),
    secretAccessKey: required('ELECTRONICS_LAB_S3_SECRET_KEY'),
    region: env.ELECTRONICS_LAB_S3_REGION,
    prefix: env.ELECTRONICS_LAB_S3_PREFIX,
  };
  const port = required('ELECTRONICS_LAB_PORT');
  if (!/^\d{1,5}$/.test(port)) throw new Error('Invalid ELECTRONICS_LAB_PORT');
  const tls = env.ELECTRONICS_LAB_TLS_CERT || env.ELECTRONICS_LAB_TLS_KEY ? {
    certFile: required('ELECTRONICS_LAB_TLS_CERT'), keyFile: required('ELECTRONICS_LAB_TLS_KEY'),
  } : undefined;
  return {
    databaseUrl: required('DATABASE_URL'),
    databaseSchema: required('ELECTRONICS_LAB_SCHEMA'),
    host: required('ELECTRONICS_LAB_HOST'),
    port: Number(port),
    origin: required('ELECTRONICS_LAB_ORIGIN'),
    jwtSecret: required('ELECTRONICS_LAB_JWT_SECRET'),
    upstreamDir: required('ELECTRONICS_LAB_UPSTREAM'),
    scratchDir: required('ELECTRONICS_LAB_SCRATCH'),
    storage,
    tls,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const lab = await startLabService(labOptionsFromEnv(process.env));
    console.log('Electronics lab listening at ' + lab.origin);
    const stop = () => { void lab.close().catch(() => { process.exitCode = 1; }); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } catch (error) {
    // Omit stacks, connection strings, authorization material, and SQL parameters from CLI output.
    console.error('Electronics lab startup failed:', error instanceof Error ? error.message : 'untyped error');
    process.exitCode = 1;
  }
}
