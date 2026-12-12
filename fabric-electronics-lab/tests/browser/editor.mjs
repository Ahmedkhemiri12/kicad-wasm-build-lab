import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, firefox } from 'playwright';
import { origin } from '../../src/web/static-host.mjs';

export const engines = { chromium, firefox };
const viewport = { width: 1440, height: 1000 };

export function localUrl(wire) {
  const url = new URL(wire);
  if (['about:', 'blob:', 'data:'].includes(url.protocol)) return true;
  return url.origin === origin || url.origin === origin.replace('https:', 'wss:');
}

export async function makeBrowser(engine) {
  const launch = engine === 'chromium'
    ? { headless: false, args: ['--use-gl=angle', '--use-angle=gl', '--ignore-gpu-blocklist',
      '--disable-background-networking', '--disable-component-update'] }
    : { headless: false, firefoxUserPrefs: { 'webgl.force-enabled': true,
      'javascript.options.wasm_js_promise_integration': true } };
  const browser = await engines[engine].launch(launch);
  const context = await browser.newContext({ viewport, baseURL: origin, ignoreHTTPSErrors: true, serviceWorkers: 'block' });
  const errors = [];
  const external = [];
  const requests = [];
  const sockets = [];
  let phase = 'application';
  context.on('request', request => {
    const row = { url: request.url(), method: request.method(), type: request.resourceType(), phase };
    if (!localUrl(row.url) && phase === 'application') external.push(row);
    if (requests.length < 1000) requests.push(row);
  });
  context.on('page', next => {
    next.on('websocket', ws => {
      const row = { url: ws.url(), phase, sent: 0, received: 0 };
      sockets.push(row);
      if (!localUrl(ws.url()) && phase === 'application') external.push(row);
      ws.on('framesent', () => row.sent++);
      ws.on('framereceived', () => row.received++);
    });
    next.on('pageerror', error => errors.push({ type: 'pageerror', value: error.message }));
    next.on('console', message => {
      if (['warning', 'error'].includes(message.type()) && errors.length < 80) {
        errors.push({ type: message.type(), value: message.text().slice(0, 900) });
      }
    });
  });
  const page = await context.newPage();
  return { browser, context, page, external, requests, errors, sockets, setPhase: value => { phase = value; } };
}

export async function until(fn, label, timeout = 30000) {
  const end = performance.now() + timeout;
  do {
    const result = await fn();
    if (result) return result;
    await delay(100);
  } while (performance.now() < end);
  throw new Error(label + ' did not settle');
}

export async function openEditor(page, file, uuid, query = '', slug = 'telemetry') {
  const target = '/default/projects/' + slug + '/' + file + query;
  const start = performance.now();
  const response = await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 90000 });
  assert.equal(response?.status(), 200);
  assert.match((await response.allHeaders())['content-security-policy'], /^default-src 'self'; connect-src 'self'/);
  await page.locator('#canvas').waitFor({ state: 'visible', timeout: 75000 });
  const position = await until(() => page.evaluate(async id => {
    const mod = globalThis.Module;
    if (!mod?.kicadCollabGetPos || await mod.kicadOpenFileBusy?.() || document.querySelector('div.inset-0.z-30')) return null;
    const value = await mod.kicadCollabGetPos(id);
    return /^-?\d+,-?\d+$/.test(value) ? value : null;
  }, uuid), 'Native standalone fixture', 45000);
  assert.equal(await page.evaluate(() => crossOriginIsolated), true);
  return { readyMs: performance.now() - start, position, documentStatus: response.status() };
}

export async function browserRss() {
  const processes = new Map((await Promise.all((await readdir('/proc')).filter(value => /^\d+$/.test(value)).map(async id => {
    const body = await readFile('/proc/' + id + '/status', 'utf8').catch(() => '');
    const ppid = Number(body.match(/^PPid:\s+(\d+)/m)?.[1]);
    return [Number(id), { ppid, name: body.match(/^Name:\s+(\S+)/m)?.[1] ?? '',
      rss: Number(body.match(/^VmRSS:\s*(\d+)/m)?.[1] ?? 0) }];
  }))).filter(([, value]) => Number.isFinite(value.ppid)));
  const total = { chromium: 0, firefox: 0, count: { chromium: 0, firefox: 0 } };
  for (const [pid, row] of processes) {
    let candidate = pid;
    let engine;
    while (candidate > 1) {
      if (candidate === process.pid) {
        if (engine) {
          total[engine] += row.rss;
          total.count[engine]++;
        }
        break;
      }
      const ancestor = processes.get(candidate);
      if (!ancestor || ancestor.ppid === candidate) break;
      if (/^(chrome|chromium)/i.test(ancestor.name)) engine = 'chromium';
      if (/^firefox/i.test(ancestor.name)) engine = 'firefox';
      candidate = ancestor.ppid;
    }
  }
  return total;
}
