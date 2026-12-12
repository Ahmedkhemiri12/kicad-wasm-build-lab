import { lstat, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { deterministicJson, hashBytes } from './formats.js';
import type { Workspace } from './sandbox.js';

const nodeToken = /^\/?[a-zA-Z0-9_][a-zA-Z0-9_/.-]{0,79}$/;
const queryNode = z.string().regex(nodeToken);
export const spiceAnalysisSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('op'), node: queryNode }).strict(),
  z.object({
    kind: z.literal('ac'),
    node: queryNode,
    startHz: z.number().finite().min(0.001).max(1e11),
    stopHz: z.number().finite().min(0.01).max(1e12),
    pointsPerDecade: z.number().int().min(10).max(300),
    targetMagnitude: z.number().finite().positive().max(1000).optional(),
  }).strict(),
]);
export type SpiceAnalysis = z.infer<typeof spiceAnalysisSchema>;
type NativeCommand = (workspace: Workspace, args: string[]) => unknown;
const spiceNumber = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?(?:meg|mil|[tgkmunpf])?[a-zA-Z]{0,5}$/i;

export function parseSpiceAnalysis(input: unknown): SpiceAnalysis {
  const analysis: SpiceAnalysis = spiceAnalysisSchema.parse(input ?? { kind: 'op', node: 'out' });
  if (analysis.kind === 'ac' && (
    analysis.startHz >= analysis.stopHz ||
    Math.log10(analysis.stopHz / analysis.startHz) * analysis.pointsPerDecade > 3000
  )) throw new Error('AC sweep is outside circuit worker range');
  return analysis;
}

async function boundedRead(file: string, maximum: number) {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > maximum)
    throw new Error('Missing or oversized native SPICE output');
  return readFile(file, 'utf8');
}

function validateWaveform(tokens: string[]) {
  // A bounded linear-circuit profile. Only constant values and independent
  // DC/AC source options are accepted from the native KiCad netlist.
  let hasDc = false, hasAc = false;
  if (tokens.length && spiceNumber.test(tokens[0])) {
    hasDc = true;
    tokens.shift();
  }
  while (tokens.length) {
    const option = tokens.shift()!.toUpperCase();
    const magnitude = tokens.shift() ?? '';
    if (!spiceNumber.test(magnitude)) return false;
    if (option === 'DC' && !hasDc) hasDc = true;
    else if (option === 'AC' && !hasAc) {
      hasAc = true;
      if (tokens.length && spiceNumber.test(tokens[0])) tokens.shift();
    } else return false;
  }
  return hasDc || hasAc;
}

function safeNativeNetlist(raw: string, analysis: SpiceAnalysis) {
  const components: string[] = [];
  const nodes = new Map<string, string>();
  const references = new Set<string>();
  let ended = false;
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('*')) continue;
    if (ended) throw new Error('Data after native SPICE end marker');
    if (/^\.title(?:\s|$)/i.test(line)) continue;
    if (/^\.end$/i.test(line)) { ended = true; continue; }
    const [identifier, source, target, ...value] = line.split(/\s+/);
    const kind = identifier[0]?.toUpperCase();
    if (
      line.length > 240 || components.length >= 1000 ||
      !/^[RCLVI][a-zA-Z0-9_.-]{1,79}$/i.test(identifier) ||
      !nodeToken.test(source ?? '') || !nodeToken.test(target ?? '') ||
      references.has(identifier.toLowerCase()) ||
      (kind === 'V' || kind === 'I'
        ? !validateWaveform([...value])
        : value.length !== 1 || !spiceNumber.test(value[0]) || Number.parseFloat(value[0]) <= 0)
    ) throw new Error('Unsupported device or directive in linear SPICE input');
    references.add(identifier.toLowerCase());
    nodes.set(source.toLowerCase(), source);
    nodes.set(target.toLowerCase(), target);
    components.push([identifier, source, target, ...value].join(' '));
  }
  if (!ended || !components.length || !nodes.has('0')) throw new Error('SPICE circuit requires components, ground, and an end marker');
  const requested = analysis.node.toLowerCase();
  const actual = nodes.get(requested) ?? nodes.get('/' + requested);
  if (!actual || actual === '0') throw new Error('Requested SPICE probe is absent from the circuit');
  const command = analysis.kind === 'op' ? '.op'
    : '.ac dec ' + analysis.pointsPerDecade + ' ' + analysis.startHz + ' ' + analysis.stopHz;
  const deck = ['Fabric Electronics linear circuit', ...components, command, '.save v(' + actual + ')', '.end', ''].join('\n');
  return { deck, actual, componentCount: components.length };
}

const valueSyntax = '[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?';
const valuePattern = new RegExp('^(' + valueSyntax + ')(?:\\s*,\\s*(' + valueSyntax + '))?$');

function parseValues(raw: string, node: string, kind: SpiceAnalysis['kind']) {
  const template = raw.split(/\r?\n/);
  const vars = template.findIndex(line => line.trim() === 'Variables:');
  const marker = template.findIndex(line => line.trim() === 'Values:');
  const variableCount = Number(template.find(line => line.startsWith('No. Variables:'))?.split(':')[1]);
  const points = Number(template.find(line => line.startsWith('No. Points:'))?.split(':')[1]);
  const plot = template.find(line => line.startsWith('Plotname:'))?.split(':')[1]?.trim();
  if (marker <= vars || vars < 0 || !Number.isInteger(variableCount) || variableCount < 1 ||
      variableCount > 16 || marker - vars - 1 !== variableCount ||
      !Number.isInteger(points) || points < 1 || points > 3001 ||
      plot !== (kind === 'op' ? 'Operating Point' : 'AC Analysis'))
    throw new Error('Unexpected ngspice ASCII rawfile shape');

  const variables = template.slice(vars + 1, marker).map((line, index) => {
    const [actual, label] = line.trim().split(/\s+/);
    if (Number(actual) !== index || !label) throw new Error('Invalid ngspice probe entry');
    return label.toLowerCase();
  });
  const resultIndex = variables.indexOf('v(' + node.toLowerCase() + ')');
  const frequencyIndex = variables.indexOf('frequency');
  if (resultIndex < 0 || (kind === 'ac' && frequencyIndex < 0))
    throw new Error('ngspice returned no data for the requested probe');
  const lines = template.slice(marker + 1).filter(line => line.trim());
  if (lines.length !== points * variableCount) throw new Error('Incomplete ngspice results');
  return Array.from({ length: points }, (_, point) => {
    const record = lines.slice(point * variableCount, (point + 1) * variableCount).map((line, index) => {
      let value = line.trim();
      if (index === 0) {
        const first = /^(\d+)\s+(.+)$/.exec(value);
        if (!first || Number(first[1]) !== point) throw new Error('Out-of-order ngspice samples');
        value = first[2];
      }
      const match = valuePattern.exec(value);
      if (!match) throw new Error('Malformed ngspice sample');
      const [real, imaginary] = [Number(match[1]), Number(match[2] ?? 0)];
      if (!Number.isFinite(real) || !Number.isFinite(imaginary)) throw new Error('Non-finite ngspice sample');
      return { real, imaginary };
    });
    const voltage = record[resultIndex];
    const frequencyHz = kind === 'ac' ? record[frequencyIndex].real : 0;
    if (kind === 'ac' && frequencyHz <= 0) throw new Error('AC frequency must be positive');
    return { frequencyHz, ...voltage, magnitude: Math.hypot(voltage.real, voltage.imaginary) };
  });
}

function crossing(samples: ReturnType<typeof parseValues>, magnitude: number) {
  for (let i = 1; i < samples.length; i++) {
    const before = samples[i - 1], after = samples[i];
    if (before.magnitude > magnitude && after.magnitude <= magnitude && after.magnitude > 0) {
      const portion = (Math.log(magnitude) - Math.log(before.magnitude)) /
        (Math.log(after.magnitude) - Math.log(before.magnitude));
      return Math.exp(Math.log(before.frequencyHz) + portion * Math.log(after.frequencyHz / before.frequencyHz));
    }
  }
  throw new Error('AC response does not cross the requested falling magnitude in range');
}

export async function makeSpiceAnalysis(workspace: Workspace, schematic: string, analysis: SpiceAnalysis,
  kicad: NativeCommand, ngspice: NativeCommand) {
  kicad(workspace, ['sch', 'export', 'netlist', '--format', 'spice', '-o', '/output/extracted.cir', '/input/' + schematic]);
  const source = await boundedRead(join(workspace.output, 'extracted.cir'), 1024 * 1024);
  return simulateLinearSpice(workspace, source, analysis, ngspice, 'kicad-spice');
}

export async function simulateLinearSpice(workspace: Workspace, source: string, analysis: SpiceAnalysis,
  ngspice: NativeCommand, nativeNetlistFormat: 'kicad-spice' | 'kicadsexpr-subcircuit') {
  const { deck, actual, componentCount } = safeNativeNetlist(source, analysis);
  await writeFile(join(workspace.output, 'circuit.cir'), deck, { flag: 'wx', mode: 0o400 });
  ngspice(workspace, ['-n', '-b', '-r', '/output/result.raw', '/output/circuit.cir']);
  const samples = parseValues(await boundedRead(join(workspace.output, 'result.raw'), 8 * 1024 * 1024), actual, analysis.kind);
  if (analysis.kind === 'op' && samples.length !== 1) throw new Error('Expected one SPICE operating point');
  if (analysis.kind === 'ac' && samples.some((sample, index) => index > 0 && sample.frequencyHz <= samples[index - 1].frequencyHz))
    throw new Error('AC sweep returned non-increasing frequencies');
  const result = {
    schema: 'fabric-electronics-spice/v1',
    nativeNetlistFormat,
    simulator: 'ngspice',
    deckSha256: hashBytes(Buffer.from(deck)),
    analysis,
    probe: actual,
    componentCount,
    sampleCount: samples.length,
    ...(analysis.kind === 'op' ? { voltage: samples[0].real } : {}),
    ...(analysis.kind === 'ac' && analysis.targetMagnitude !== undefined
      ? { fallingCrossingHz: crossing(samples, analysis.targetMagnitude) } : {}),
    samples,
  };
  return new Map([
    ['circuit.cir', Buffer.from(deck)],
    ['spice-results.json', deterministicJson(result)],
  ]);
}
