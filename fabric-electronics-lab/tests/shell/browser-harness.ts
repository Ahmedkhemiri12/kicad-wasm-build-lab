import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createDecoder, readVarString, readVarUint } from 'lib0/decoding';
import type { Browser, BrowserContext, Page } from 'playwright';

export const origin = 'https://127.0.0.1:4173';
export const socketUrl = 'wss://127.0.0.1:4173/api/v1/classroom/ws';
type NativeModule = {
  kicadOpenFileBusy?(): boolean;
  kicadPluginEditVersion?(): number;
  kicadCollabGetPos(id: string): string;
};

type Wire = { incoming: number; outgoing: number; rooms: string[]; errors: string[]; closed: number };
export type Client = {
  name: string; context: BrowserContext; page: Page; engine: string; version: string;
  sockets: Wire[]; requestFailures: { url: string; failure: string }[]; pageErrors: string[];
  responseCodes: { path: string; status: number }[];
  console: { type: string; message: string }[];
};

export function assertHeaders(headers: Record<string, string>) {
  assert.equal(headers['cross-origin-opener-policy'], 'same-origin');
  assert.equal(headers['cross-origin-embedder-policy'], 'require-corp');
  assert.equal(headers['cross-origin-resource-policy'], 'same-origin');
  const csp = headers['content-security-policy'] ?? '';
  assert.match(csp, /(?:^|; )default-src 'self'(?:;|$)/);
  assert.match(csp, /(?:^|; )connect-src 'self' wss:\/\/127\.0\.0\.1:4173(?:;|$)/);
  assert.match(csp, /(?:^|; )frame-ancestors 'self'(?:;|$)/);
  assert.match(csp, /(?:^|; )script-src-attr 'none'(?:;|$)/);
  const script = csp.split(';').map(rule => rule.trim()).find(rule => rule.startsWith('script-src '));
  assert(script);
  assert.doesNotMatch(script, /'unsafe-inline'|'unsafe-eval'/);
  assert.doesNotMatch(csp, /https?:\/\/[^; ]+/);
  return csp;
}

export function matchingResponse(page: Page, method: string, pathname: string, timeout = 30_000) {
  return page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === origin && url.pathname === pathname && response.request().method() === method;
  }, { timeout });
}

export async function nativeEditorFrame(client: Client, tool: string, filename: string, objectId: string) {
  const iframe = client.page.locator('iframe[title="' + tool + ' native editor"]');
  await iframe.waitFor({ state: 'visible', timeout: 120_000 });
  const frame = await (await iframe.elementHandle())?.contentFrame();
  assert(frame, client.name + ' has no same-origin native iframe');
  await frame.waitForURL(url => url.origin === origin && url.pathname.endsWith('/' + filename));
  await frame.waitForFunction(uuid => {
    const m = (window as Window & { Module?: NativeModule }).Module;
    return Boolean(m?.kicadPluginEditVersion?.() === 1 && !m.kicadOpenFileBusy?.() &&
      /^-?\d+,-?\d+$/.test(m.kicadCollabGetPos(uuid)));
  }, objectId, { timeout: 150_000 });
  await frame.locator('#canvas').waitFor({ state: 'visible', timeout: 30_000 });
  assert(await frame.evaluate(() => window.crossOriginIsolated && window.isSecureContext),
    client.name + ' native frame is not cross-origin isolated');
  return frame;
}

export async function importBrowser(browser: Browser | BrowserContext, engine: string, name: string,
  denied: { owner: string; kind: string; url: string }[], csp: { owner: string; directive: string; blocked: string }[],
  { preserveHttpCache = false } = {}): Promise<Client> {
  const context = 'newContext' in browser ? await browser.newContext({ ignoreHTTPSErrors: true,
    serviceWorkers: 'block', acceptDownloads: true, viewport: { width: 1440, height: 980 } }) : browser;
  const report = (kind: string, url: string) => denied.push({ owner: name, kind, url });
  await context.exposeBinding('__e4sBlocked', (_from, kind: string, url: string) => { report(kind, url); });
  await context.exposeBinding('__e4sCsp', (_from, directive: string, blocked: string) => {
    csp.push({ owner: name, directive, blocked });
  });
  await context.addInitScript({ content: `(() => {
    const expectedWss = ${JSON.stringify(socketUrl)};
    const reporter = globalThis;
    Object.defineProperty(globalThis, 'BroadcastChannel', {
      configurable: false, value: class { constructor(channel) {
        void reporter.__e4sBlocked('BroadcastChannel', channel);
        throw new Error('BroadcastChannel disabled in classroom qualification');
      } },
    });
    const Socket = globalThis.WebSocket;
    globalThis.WebSocket = class extends Socket {
      constructor(url, protocols) {
        const destination = new URL(url, location.href);
        if (destination.href !== expectedWss) {
          void reporter.__e4sBlocked('WebSocket', destination.href);
          throw new Error('Socket destination refused by local-only test');
        }
        super(url, protocols);
      }
    };
    window.addEventListener('securitypolicyviolation', event => {
      void reporter.__e4sCsp(event.effectiveDirective, event.blockedURI);
    });
  })();` });
  if (preserveHttpCache) {
    // The browser is launched with a deny proxy when HTTP routing is disabled.
    // Using Playwright HTTP routes disables the browser's HTTP cache.
    context.on('request', request => {
      const destination = new URL(request.url());
      if (destination.origin !== origin && destination.href !== 'about:blank' && destination.protocol !== 'data:')
        report('HTTP', destination.href);
    });
  } else await context.route('**/*', async route => {
    const destination = new URL(route.request().url());
    if (destination.origin === origin) return route.continue();
    report('HTTP', destination.href);
    await route.abort('blockedbyclient');
  });
  if (!preserveHttpCache) await context.routeWebSocket('**/*', route => {
    if (route.url() === socketUrl) { route.connectToServer(); return; }
    report('WebSocket route', route.url());
    route.close();
  });
  const page = await context.newPage();
  const version = context.browser()?.version() ?? await page.evaluate(() =>
    /(?:Chrome|Firefox)\/([\d.]+)/.exec(navigator.userAgent)?.[1] ?? navigator.userAgent);
  const client: Client = { name, context, page, engine, version, sockets: [], requestFailures: [],
    pageErrors: [], responseCodes: [], console: [] };
  page.on('pageerror', error => client.pageErrors.push((error.stack ?? error.message).slice(0, 1500)));
  page.on('console', message => {
    if (client.console.length >= 100 || !['warning', 'error'].includes(message.type())) return;
    client.console.push({ type: message.type(), message: message.text().slice(0, 1000) });
  });
  page.on('requestfailed', request => client.requestFailures.push({ url: request.url(), failure: request.failure()?.errorText ?? '' }));
  page.on('response', response => {
    client.responseCodes.push({ path: new URL(response.url()).pathname, status: response.status() });
  });
  page.on('websocket', ws => {
    if (ws.url() !== socketUrl) { report('WebSocket event', ws.url()); return; }
    const wire: Wire = { incoming: 0, outgoing: 0, rooms: [], errors: [], closed: 0 };
    client.sockets.push(wire);
    ws.on('framereceived', ({ payload }) => {
      wire.incoming++;
      if (typeof payload === 'string' || payload.length <= 1) return;
      try {
        const decoder = createDecoder(payload);
        const name = readVarString(decoder);
        readVarUint(decoder);
        if (/\.kicad_(pcb|sch)$/.test(name) && !wire.rooms.includes(name)) wire.rooms.push(name);
      } catch {
        wire.errors.push('Unable to decode a binary classroom frame address');
      }
    });
    ws.on('framesent', () => wire.outgoing++);
    ws.on('socketerror', error => wire.errors.push(error));
    ws.on('close', () => wire.closed++);
  });
  return client;
}

export async function login(client: Client, id: string, token: string, evidence: string, projectName: string,
  initialTool?: 'pcb') {
  const response = await client.page.goto(origin + '/workspace?project=' + id + (initialTool ? '&tool=' + initialTool : ''));
  assert.equal(response?.status(), 200);
  const policy = assertHeaders(await response!.allHeaders());
  assert(await client.page.evaluate(() => window.crossOriginIsolated && window.isSecureContext));
  await client.page.getByLabel('Classroom access token').fill(token);
  const request = matchingResponse(client.page, 'POST', '/api/v1/shell/session');
  await client.page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const authenticated = await request;
  assert.equal(authenticated.status(), 200);
  assert.deepEqual(await authenticated.json(), { userId: client.name });
  const session = (await client.context.cookies()).find(cookie => cookie.name === '__Host-electronics-session');
  assert(session?.httpOnly && session.secure && session.sameSite === 'Strict' && session.path === '/');
  assert.equal(await client.page.evaluate(() => document.cookie.includes('__Host-electronics-session')), false);
  await client.page.getByText(projectName, { exact: true }).waitFor();
  await writeFile(join(evidence, 'shell-' + client.name.toLowerCase() + '-headers.json'),
    JSON.stringify({ csp: policy, coop: 'same-origin', coep: 'require-corp', corp: 'same-origin',
      cookie: { hostOnly: session.name.startsWith('__Host-'), httpOnly: session.httpOnly,
        secure: session.secure, sameSite: session.sameSite } }, null, 2) + '\n');
}
