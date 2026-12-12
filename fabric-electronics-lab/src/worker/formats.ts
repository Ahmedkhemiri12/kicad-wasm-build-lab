
import { createHash } from 'node:crypto';
import { zipSync } from 'fflate';

export const hashBytes = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

function sortedJson(value: Json, name?: string): Json {
  if (Array.isArray(value)) {
    const entries = value.map(entry => sortedJson(entry));
    if (name && ['violations', 'unconnected_items', 'schematic_parity', 'items'].includes(name)) {
      entries.sort((a, b) => Buffer.compare(Buffer.from(JSON.stringify(a)), Buffer.from(JSON.stringify(b))));
    }
    return entries;
  }
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, sortedJson(value[key], key)]));
}

export function deterministicJson(value: Json): Buffer {
  return Buffer.from(JSON.stringify(sortedJson(value), null, 2) + '\n');
}

const fixedTime = '2000-01-01T00:00:00+00:00';

export function canonicalNativeReport(raw: Buffer, kind: 'erc' | 'drc'): Buffer {
  const data = JSON.parse(raw.toString('utf8')) as Record<string, Json>;
  if (data.$schema !== 'https://schemas.kicad.org/' + kind + '.v1.json'
      || data.kicad_version !== '10.0.7' || typeof data.source !== 'string'
      || typeof data.date !== 'string'
      || !Array.isArray(kind === 'erc' ? data.sheets : data.violations)) {
    throw new Error('Unexpected signed KiCad ' + kind + ' report schema');
  }
  data.date = fixedTime;
  return deterministicJson(data);
}

export function canonicalFabricationFile(name: string, raw: Buffer): Buffer {
  if (name.endsWith('.gbrjob')) {
    const job = JSON.parse(raw.toString('utf8')) as Record<string, Json>;
    const header = job.Header as Record<string, Json> | undefined;
    if (header?.CreationDate) header.CreationDate = fixedTime;
    return deterministicJson(job);
  }
  if (!name.endsWith('.gbr') && !name.endsWith('.drl')) return raw;
  return Buffer.from(raw.toString('utf8')
    // KiCad writes both a file attribute and an unconditional plotter timestamp.
    .replace(/^(G04 Created by KiCad \([^\r\n]*\) date )\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?=\*)/gm,
      (_, prefix: string) => prefix + '2000-01-01 00:00:00')
    .replace(/^(G04 #@! TF\.CreationDate,)[^*\r\n]+/gm, (_, prefix: string) => prefix + fixedTime)
    .replace(/(^%TF\.CreationDate,)[^*\r\n]+/gm, '$1' + fixedTime)
    .replace(/^(; #@! TF\.CreationDate,)[^\r\n]+/gm, '$1' + fixedTime)
    .replace(/^(; DRILL file KiCad [^\r\n]+ date )[^\r\n]+/gm, '$1' + fixedTime));
}

export function canonicalStep(raw: Buffer): Buffer {
  const text = raw.toString('utf8');
  if (!text.startsWith('ISO-10303-21;') || !/\bEND-ISO-10303-21;\s*$/.test(text)
      || !/#\d+\s*=\s*(?:MANIFOLD_SOLID_BREP|BREP_WITH_VOIDS)\(/.test(text)) {
    throw new Error('KiCad STEP is missing its ISO-10303 envelope or a solid body');
  }
  const headerEnd = text.indexOf('ENDSEC;');
  if (headerEnd < 0) throw new Error('Malformed KiCad STEP header');
  const header = text.slice(0, headerEnd);
  const knownTimestamp = /(FILE_NAME\(\s*'(?:[^']|'')*'\s*,\s*)'\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)?'/;
  const normalized = header.replace(knownTimestamp, "$1'2000-01-01T00:00:00'");
  if (normalized === header) throw new Error('Unrecognized STEP FILE_NAME timestamp');
  return Buffer.from(normalized + text.slice(headerEnd));
}

export function deterministicZip(files: ReadonlyMap<string, Buffer>): Buffer {
  return Buffer.from(zipSync(Object.fromEntries([...files.entries()].sort(([a], [b]) =>
    Buffer.compare(Buffer.from(a), Buffer.from(b)))), {
    level: 0,
    mtime: new Date(2000, 0, 1),
  }));
}
