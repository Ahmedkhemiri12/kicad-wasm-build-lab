import assert from 'node:assert/strict';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { Duplex } from 'node:stream';
import { startLabService } from '../../src/service.js';

assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Use a GitHub Actions runner');
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted', 'Use a standard hosted runner');
const source = process.env.SOURCE_DIR;
const database = process.env.DATABASE_URL;
const scratch = process.env.E4_SHELL_LOAD_SCRATCH;
const secret = process.env.E4_SHELL_LOAD_SECRET;
const schema = process.env.E4_SHELL_LOAD_SCHEMA;
assert(source && database && scratch && secret && schema && process.send);
assert.equal(new URL(database).hostname, '127.0.0.1', 'Use only the disposable loopback database');
assert.match(schema, /^lab_load_[a-f0-9]{16}$/);

const service = await startLabService({
  databaseUrl: database,
  databaseSchema: schema,
  host: '127.0.0.1',
  port: 0,
  origin: 'http://127.0.0.1:0',
  jwtSecret: secret,
  upstreamDir: source,
  scratchDir: join(scratch, 'server-codec'),
  storage: { driver: 'file', directory: join(scratch, 'snapshot-objects') },
});

const sockets = new Set<Duplex>();
const sampleIntervalMs = 100;
let started = 0;
let lastAt = 0;
let baseCpu: NodeJS.CpuUsage;
let lastCpu: NodeJS.CpuUsage;
let samples = 0;
let peakCpu = 0;
let peakRss = 0;
let peakSockets = 0;
let sampleTimer: NodeJS.Timeout | undefined;
const sample = () => {
  const now = performance.now();
  const cpu = process.cpuUsage();
  const elapsedMs = now - lastAt;
  // Avoid deriving a peak from an interval shorter than the scheduled window.
  if (elapsedMs >= sampleIntervalMs / 2) {
    const cpuMicroseconds = cpu.user - lastCpu.user + cpu.system - lastCpu.system;
    peakCpu = Math.max(peakCpu, cpuMicroseconds / (elapsedMs * 10));
    lastCpu = cpu;
    lastAt = now;
    samples++;
  }
  peakRss = Math.max(peakRss, process.memoryUsage.rss());
};

service.server.on('upgrade', (_req, socket) => {
  sockets.add(socket);
  if (started) peakSockets = Math.max(peakSockets, sockets.size);
  socket.once('close', () => sockets.delete(socket));
});

process.on('message', async (message: { action?: string }) => {
  switch (message?.action) {
    case 'begin':
      assert.equal(started, 0);
      started = lastAt = performance.now();
      baseCpu = lastCpu = process.cpuUsage();
      samples = 0;
      peakCpu = 0;
      peakSockets = sockets.size;
      peakRss = process.memoryUsage.rss();
      sampleTimer = setInterval(sample, sampleIntervalMs);
      process.send?.({ type: 'measuring' });
      break;
    case 'finish': {
      assert(started > 0);
      clearInterval(sampleTimer);
      sample();
      const elapsedMs = performance.now() - started;
      const cpu = process.cpuUsage(baseCpu);
      process.send?.({
        type: 'metrics',
        elapsedMs,
        sampleIntervalMs,
        samples,
        peakCpuPercentOfOneCore: peakCpu,
        cpuUserMs: cpu.user / 1000,
        cpuSystemMs: cpu.system / 1000,
        peakRssBytes: peakRss,
        peakOpenWebSockets: peakSockets,
      });
      started = 0;
      break;
    }
    case 'stop':
      clearInterval(sampleTimer);
      await service.close();
      process.disconnect?.();
      break;
  }
});

process.send({ type: 'ready', origin: service.origin, endpoint: service.gateway.endpoint });
