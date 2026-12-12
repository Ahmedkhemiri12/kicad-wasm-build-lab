import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { Pool } from 'pg';
import { chromium, firefox, type Browser, type Frame } from 'playwright';
import { FileObjectStore, withProjectLock } from '../../src/control/index.js';
// @ts-expect-error The same-origin server is a JavaScript module.
import { makeShellService } from '../../src/shell/server.mjs';
import { importBrowser, login, nativeEditorFrame, origin, type Client } from './browser-harness.js';

const name = 'CI native cross-probe and schematic Follow';
const projectFiles = ['worker-fixture.kicad_sch', 'worker-fixture.kicad_pcb', 'worker-fixture.kicad_pro'];
const component = {
  r1: { sch: 'c2222222-2222-4222-8222-222222222241', pcb: 'c1111111-1111-4111-8111-111111111121' },
  r2: { sch: 'c2222222-2222-4222-8222-222222222242', pcb: 'c1111111-1111-4111-8111-111111111122' },
};
const schemUuid = component.r1.sch;
const pcbUuid = component.r1.pcb;
const channel = 'fabric-electronics/cross-probe/v1';

type Viewport = { cx: number; cy: number; scale: number; w: number; h: number };
type ViewportTarget = { cx: number; cy: number; hw: number; hh: number };
type FollowReceipt = {
  leader: string; follower: string;
  samples: { target: ViewportTarget; source: Viewport; observed: Viewport }[];
};
type NativeWindow = Window & { kicadCrossProbeSend?: unknown; __e5ProbeSeen?: boolean; Module?: {
  kicadCollabGetViewport(): string | Promise<string>;
  kicadCollabFitViewport(cx: number, cy: number, hw: number, hh: number): void | Promise<void>;
  kicadCollabTestSelectByUuid(uuid: string): boolean | Promise<boolean>;
  kicadCollabGetSelectionFull(): string | Promise<string>;
  kicadCollabGetPos(uuid: string): string | Promise<string>;
  kicadTestRunAction(action: string): boolean | Promise<boolean>;
} };

function button(client: Client, label: string) {
  return client.page.getByRole('button', { name: label, exact: true });
}

async function open(client: Client, tool: 'Schematic' | 'PCB') {
  const index = tool === 'Schematic' ? 0 : 1;
  const iframe = await nativeEditorFrame(client, tool, projectFiles[index]!, index === 0 ? schemUuid : pcbUuid);
  await iframe.waitForFunction(() => typeof (window as NativeWindow).kicadCrossProbeSend === 'function');
  return iframe;
}

async function observe<T>(label: () => string, get: () => Promise<T | undefined>): Promise<T> {
  const deadline = performance.now() + 30_000;
  do {
    const sample = await get();
    if (sample !== undefined) return sample;
    await pause(40);
  } while (performance.now() < deadline);
  throw new Error(label());
}

async function selection(frame: Frame, uuid: string) {
  let observed: string[] = [];
  return observe(() => 'Native editor did not select ' + uuid + ' in ' + frame.url() + ', observed ' + JSON.stringify(observed),
    async () => {
      observed = await frame.evaluate(async () => {
        const raw = await (window as NativeWindow).Module!.kicadCollabGetSelectionFull();
        return (JSON.parse(raw) as { uuids: string[] }).uuids;
      });
      return observed.includes(uuid) ? observed : undefined;
    });
}

async function visibleNativePosition(frame: Frame, uuid: string) {
  return await frame.evaluate(async id => {
    const m = (window as NativeWindow).Module!;
    const viewport = JSON.parse(await m.kicadCollabGetViewport()) as Viewport;
    const [x, y] = (await m.kicadCollabGetPos(id)).split(',').map(Number);
    return { viewport, x, y };
  }, uuid);
}

async function expectViewport(frame: Frame, target: ViewportTarget) {
  let last: Viewport | undefined;
  return observe(() => 'Native viewport did not reach ' + JSON.stringify(target) + ' in ' + frame.url() +
    ', observed ' + JSON.stringify(last), async () => {
    const viewport = await frame.evaluate(async () =>
      JSON.parse(await (window as NativeWindow).Module!.kicadCollabGetViewport()) as Viewport);
    last = viewport;
    return Number.isFinite(viewport.scale) && viewport.scale > 0 &&
      Math.abs(viewport.cx - target.cx) <= target.hw * 0.02 &&
      Math.abs(viewport.cy - target.cy) <= target.hh * 0.02 ? viewport : undefined;
  });
}

async function schematicFollow(receipts: FollowReceipt[], leader: Client, follower: Client, frames: [Frame, Frame], targets: ViewportTarget[]) {
  const present = leader.page.getByTestId('present-viewport');
  const follow = follower.page.getByTestId('follow-viewport');
  await present.click();
  await follow.click();
  assert.equal(await present.getAttribute('aria-pressed'), 'true');
  assert.equal(await follow.getAttribute('aria-pressed'), 'true');
  const row: FollowReceipt = { leader: leader.engine, follower: follower.engine, samples: [] };
  receipts.push(row);
  for (const target of targets) {
    await frames[0].evaluate(async ({ cx, cy, hw, hh }) => {
      await (window as NativeWindow).Module!.kicadCollabFitViewport(cx, cy, hw, hh);
    }, target);
    const [source, observed] = await Promise.all([expectViewport(frames[0], target), expectViewport(frames[1], target)]);
    row.samples.push({ target, source, observed });
    assert.equal(await present.getAttribute('aria-pressed'), 'true', leader.engine + ' stopped presenting during Follow');
    assert.equal(await follow.getAttribute('aria-pressed'), 'true', follower.engine + ' stopped following during the viewport change');
  }
  await follow.click();
  assert.equal(await follow.getAttribute('aria-pressed'), 'false');
  if (await present.getAttribute('aria-pressed') === 'true') await present.click();
  assert.equal(await present.getAttribute('aria-pressed'), 'false');
}

test('schematic Follow and scoped two-way native cross-probe in the classroom shell', { timeout: 650_000 }, async () => {
  assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Run shell qualification in GitHub Actions');
  assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
  const env = process.env;
  const evidence = env.E5_E6_EVIDENCE ?? env.E4S_EVIDENCE;
  const { SOURCE_DIR: source, E2_CSP_EDITOR_DIR: editorDir, E2_WASM_ASSET_ROOT: wasmRoot, E2_TLS_DIR: tlsDir,
    E4S_SHELL_DIST: shellDist, DATABASE_URL: database,
    NATIVE_KICAD_APP_RUN: appRun, NATIVE_KICAD_BIN_SHA256: nativeBinarySha256 } = env;
  assert(source && editorDir && wasmRoot && tlsDir && shellDist && evidence && database && appRun && nativeBinarySha256);
  assert.equal(new URL(database).hostname, '127.0.0.1');
  assert.equal(env.E5_SHELL_CROSS_PROBE, '1', 'Prepare the patched browser editor first');
  await mkdir(evidence, { recursive: true });
  const scratch = await mkdtemp(join(tmpdir(), 'e5-classroom-cross-probe-'));
  const schema = 'lab_probe_' + randomBytes(8).toString('hex');
  const pool = new Pool({ connectionString: database, options: '-c search_path=' + schema });
  const browsers: Browser[] = [];
  const clients: Client[] = [];
  let lab: Awaited<ReturnType<typeof makeShellService>> | undefined;
  const result = {
    status: 'fail', error: null as string | null, network: { denied: [] as {owner: string; kind: string; url: string}[],
      violations: [] as {owner: string; directive: string; blocked: string}[] },
    browsers: [] as Omit<Client, 'context' | 'page'>[], follow: [] as FollowReceipt[],
    crossProbe: [] as { engine: string; user: string; direction: string; ref: string; sourceUUID: string;
      recipientUUID: string; selection: string[]; receive: Awaited<ReturnType<typeof visibleNativePosition>> }[],
    rejection: [] as string[],
  };
  try {
    await pool.query('CREATE SCHEMA ' + schema);
    lab = await makeShellService({ pool, store: new FileObjectStore(join(scratch, 'objects')),
      jwtSecret: randomBytes(48).toString('hex'), upstreamDir: source, scratchDir: join(scratch, 'server-codec'),
      appRun, appBinarySha256: nativeBinarySha256, staticOptions: { dist: resolve(source, 'web/standalone/dist'),
        editorDir, wasmRoot, tlsDir, shellDist, compressedDir: join(scratch, 'compressed') } });
    await lab.host.listen();
    const control = lab.control;
    const tenantId = randomUUID();
    const student = await control.auth.issue({ tenantId, userId: 'Student' }) as string;
    const tutor = await control.auth.issue({ tenantId, userId: 'Tutor' }) as string;
    const owner = await control.auth.verify(student);
    const project = await control.service.createProject(owner, name, 'classroom');
    await withProjectLock(pool, project.id, async db => {
      await control.service.assignRole(db, project, owner, 'Tutor', 'tutor');
      const files = await Promise.all(projectFiles.map(async path => {
        const bytes = await readFile(new URL('../../fixtures/worker/' + path, import.meta.url));
        return { path, bytes };
      }));
      await control.service.createSnapshot(db, project.id, owner.userId, { parentId: null, files });
    });

    const launch = async (engine: typeof chromium | typeof firefox, user: string, token: string) => {
      const browser = await engine.launch({ headless: false, env: { ...process.env, LIBGL_ALWAYS_SOFTWARE: '1' },
        ...(engine === chromium ? { args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] } :
          { firefoxUserPrefs: { 'webgl.force-enabled': true, 'webgl.disabled': false } }) });
      browsers.push(browser);
      const client = await importBrowser(browser, engine.name(), user, result.network.denied, result.network.violations);
      clients.push(client);
      await login(client, project.id, token, evidence, name);
      return client;
    };
    const [a, b] = await Promise.all([launch(chromium, 'Student', student), launch(firefox, 'Tutor', tutor)]);
    const [sa, sb] = await Promise.all([open(a, 'Schematic'), open(b, 'Schematic')]);
    await schematicFollow(result.follow, a, b, [sa, sb], [
      { cx: 990_000, cy: 690_000, hw: 420_000, hh: 330_000 },
      { cx: 1_715_000, cy: 1_108_000, hw: 360_000, hh: 240_000 },
    ]);
    await schematicFollow(result.follow, b, a, [sb, sa], [
      { cx: 1_300_000, cy: 840_000, hw: 390_000, hh: 260_000 },
      { cx: 860_000, cy: 605_000, hw: 340_000, hh: 230_000 },
    ]);

    await sa.evaluate(({ channel, projectId }) => {
      const instance = new URL(location.href).searchParams.get('shellProbe');
      const good = { channel, instance, userId: 'Student', projectId, tool: 'eeschema', type: 'selection', to: 'pcbnew',
        command: '$SELECT: 0,FR1', explicit: true };
      parent.postMessage({ ...good, userId: 'Tutor' }, location.origin);
      parent.postMessage({ ...good, projectId: crypto.randomUUID() }, location.origin);
      parent.postMessage({ ...good, instance: crypto.randomUUID() }, location.origin);
      parent.postMessage({ ...good, command: '$CONFIG' }, location.origin);
    }, { channel, projectId: project.id });
    await a.page.evaluate(({ channel, projectId }) => {
      const frame = document.querySelector('iframe');
      const instance = frame && new URL(frame.src).searchParams.get('shellProbe');
      window.postMessage({ channel, instance, userId: 'Student', projectId, tool: 'eeschema', type: 'selection',
        to: 'pcbnew', command: '$SELECT: 0,FR1', explicit: true }, location.origin);
    }, { channel, projectId: project.id });
    await a.page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await button(a, 'Schematic').getAttribute('aria-current'), 'page');
    assert.equal(await a.page.locator('iframe[title="PCB native editor"]').count(), 0);
    result.rejection.push('foreign user, project, editor instance, source Window and non-selection command');

    async function probe(client: Client, frame: Frame, direction: 'Schematic → PCB' | 'PCB → Schematic',
      part: 'r1' | 'r2', explicit: boolean) {
      const toPcb = direction === 'Schematic → PCB';
      const from = component[part][toPcb ? 'sch' : 'pcb'];
      const to = component[part][toPcb ? 'pcb' : 'sch'];
      const target = toPcb ? 'PCB' : 'Schematic';
      const action = toPcb ? 'eeschema.EditorControl.selectOnPCB' : 'pcbnew.InteractiveSelection.SelectOnSchematic';
      await client.page.evaluate(({ channel, origin, explicit }) => {
        const iframe = document.querySelector('iframe');
        const state = window as NativeWindow;
        const controller = new AbortController();
        state.__e5ProbeSeen = false;
        window.addEventListener('message', event => {
          if (event.source !== iframe?.contentWindow || event.origin !== origin || event.data?.channel !== channel ||
              event.data.type !== 'selection' || event.data.explicit !== explicit) return;
          state.__e5ProbeSeen = true;
          controller.abort();
        }, { signal: controller.signal });
      }, { channel, origin, explicit });
      assert(await frame.evaluate(id => (window as NativeWindow).Module!.kicadCollabTestSelectByUuid(id), from),
        client.engine + ' could not select the native source component ' + from);
      await selection(frame, from);
      if (explicit) assert(await frame.evaluate(action => (window as NativeWindow).Module!.kicadTestRunAction(action), action),
        client.engine + ' could not invoke native ' + action);
      await client.page.waitForFunction(() => (window as NativeWindow).__e5ProbeSeen === true,
        undefined, { timeout: 15_000 });
      if (!explicit) {
        assert.equal(await button(client, toPcb ? 'Schematic' : 'PCB').getAttribute('aria-current'), 'page');
        await button(client, target).click();
      }
      const recipient = await open(client, target);
      const received = await selection(recipient, to);
      const receive = await visibleNativePosition(recipient, to);
      assert(Number.isFinite(receive.x) && Number.isFinite(receive.y) && receive.viewport.scale > 0);
      assert(Math.abs(receive.x! - receive.viewport.cx) * receive.viewport.scale <= receive.viewport.w / 2);
      assert(Math.abs(receive.y! - receive.viewport.cy) * receive.viewport.scale <= receive.viewport.h / 2);
      assert.equal(client.context.pages().length, 1, 'Cross-probe opens within the same shell');
      result.crossProbe.push({ engine: client.engine, user: client.name, direction, ref: part.toUpperCase(),
        sourceUUID: from, recipientUUID: to, selection: received, receive });
      return recipient;
    }

    const observerBefore = await sb.evaluate(async () =>
      (JSON.parse(await (window as NativeWindow).Module!.kicadCollabGetSelectionFull()) as { uuids: string[] }).uuids);
    const pcb = await probe(a, sa, 'Schematic → PCB', 'r1', false);
    await probe(a, pcb, 'PCB → Schematic', 'r2', true);
    assert.equal(await button(b, 'Schematic').getAttribute('aria-current'), 'page');
    assert.deepEqual(await sb.evaluate(async () =>
      (JSON.parse(await (window as NativeWindow).Module!.kicadCollabGetSelectionFull()) as { uuids: string[] }).uuids),
    observerBefore, 'A different authenticated user received a local cross-probe selection');
    for (const client of clients) {
      assert.deepEqual(client.pageErrors, []);
      assert.equal(client.context.pages().length, 1);
      assert(client.sockets.some(wire => wire.rooms.some(room => room.endsWith(':' + projectFiles[0])) && wire.incoming > 1),
        client.engine + ' did not use the authenticated native schematic WebSocket room');
    }
    assert.deepEqual(result.network.denied, [], 'Browser attempted BroadcastChannel or an external destination');
    assert.deepEqual(result.network.violations, [], 'A browser violated the shell CSP');
    await a.page.screenshot({ path: join(evidence, 'shell-cross-probe-native-selection.png') });
    result.status = 'pass';
  } catch (error) {
    result.error = error instanceof Error ? error.stack ?? error.message : String(error);
    throw error;
  } finally {
    result.browsers = clients.map(({ context: _context, page: _page, ...row }) => row);
    for (const browser of browsers) await browser.close().catch(() => undefined);
    if (lab) await lab.close().catch(() => undefined);
    await pool.end();
    await writeFile(join(evidence, 'shell-cross-probe.json'), JSON.stringify(result, null, 2) + '\n');
    await writeFile(join(evidence, '00_shell_fixes.md'), [
      '# Schematic Follow and native selection across editors', '', '**' + result.status.toUpperCase() + '**', '',
      ...result.follow.map(row => '- Schematic viewport from ' + row.leader + ' to ' + row.follower + ', ' +
        row.samples.length + ' verified viewport changes.'),
      ...result.crossProbe.map(row => '- ' + row.direction + ' selected ' + row.ref + ' in the receiving native editor.'),
      ...result.rejection.map(row => '- Rejected ' + row + '.'),
      '- BroadcastChannel and external network attempts observed ' + result.network.denied.length + '.',
      '- CSP violations observed ' + result.network.violations.length + '.',
      ...(result.error ? ['', '```text', result.error, '```'] : []), '',
      'The exact frontend patch, its SHA-256, runtime browser receipts and supplemental screenshot are in this artifact.',
      '',
    ].join('\n'));
  }
});
