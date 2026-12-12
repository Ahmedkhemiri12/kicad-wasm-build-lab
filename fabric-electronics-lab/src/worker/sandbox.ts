
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

export const memoryBytes = 2 * 1024 ** 3;
export const maxOutputBytes = 64 * 1024 ** 2;
const maxCommandLogBytes = 2 * 1024 ** 2;
export const defaultTimeoutMs = 120_000;

export type Workspace = { root: string; input: string; output: string; temp: string };
export type CommandReceipt = { args: string[]; status: number | null; signal: string | null; stdout: string; stderr: string; error?: string };

export async function makeWorkspace(): Promise<Workspace> {
  const root = await mkdtemp(join(tmpdir(), 'fabric-e4-'));
  const workspace = { root, input: join(root, 'input'), output: join(root, 'output'), temp: join(root, 'temp') };
  try {
    await Promise.all([mkdir(workspace.input), mkdir(workspace.output), mkdir(workspace.temp)]);
    return workspace;
  } catch (error) {
    await removeWorkspace(workspace);
    throw error;
  }
}

export function removeWorkspace(workspace: Workspace): Promise<void> {
  return rm(workspace.root, { recursive: true, force: true });
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

const probe = [
  'import json, os, resource, socket, sys',
  'from pathlib import Path',
  'interfaces = [line.partition(":")[0].strip() for line in Path("/proc/net/dev").read_text().splitlines()[2:]]',
  'port = int(sys.argv[1])',
  'try:',
  '  with socket.create_connection(("127.0.0.1", port), timeout=1):',
  '    host_listener_accessible = True',
  'except OSError:',
  '  host_listener_accessible = False',
  'print(json.dumps({"uid":os.getuid(), "memory":list(resource.getrlimit(resource.RLIMIT_AS)),',
  '  "interfaces":interfaces, "hostListenerAccessible":host_listener_accessible,',
  '  "hostRuntimeSocketsVisible":Path("/run/postgresql").exists(), "databaseEnvPresent":"DATABASE_URL" in os.environ}))',
].join('\n');

export class NativeSandbox {
  private readonly runtime: string;

  private constructor(appRun: string) {
    this.runtime = dirname(appRun);
  }

  static async fromVerifiedAppRun(appRun: string): Promise<NativeSandbox> {
    if (process.platform !== 'linux' || process.getuid?.() === 0)
      throw new Error('Verification worker requires an unprivileged Linux service account');
    if (!appRun.startsWith('/') || basename(appRun) !== 'AppRun')
      throw new Error('Expected absolute verified AppImage extraction path ending in AppRun');
    if (!(await stat(appRun)).isFile()) throw new Error('AppRun is unavailable');
    await stat('/usr/bin/bwrap');
    await stat('/usr/bin/prlimit');
    return new NativeSandbox(appRun);
  }

  private run(workspace: Workspace, binary: string, args: string[], timeoutMs: number,
    profile?: 'spice' | 'raster'): CommandReceipt {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > defaultTimeoutMs)
      throw new Error('Native verification timeout is invalid');
    const launcher = [
      '--unshare-user', '--unshare-ipc', '--unshare-pid', '--unshare-net', '--unshare-uts',
      '--new-session', '--die-with-parent', '--clearenv',
      '--ro-bind', '/usr', '/usr', '--ro-bind', '/lib', '/lib',
      '--ro-bind-try', '/lib64', '/lib64', '--symlink', 'usr/bin', '/bin',
      '--ro-bind-try', '/etc/ld.so.cache', '/etc/ld.so.cache',
      '--ro-bind-try', '/etc/fonts', '/etc/fonts',
      '--proc', '/proc', '--dev', '/dev', '--dir', '/run',
      '--ro-bind', this.runtime, '/opt/kicad', '--ro-bind', workspace.input, '/input',
      '--bind', workspace.output, '/output', '--bind', workspace.temp, '/tmp',
      '--chdir', '/input',
      '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'HOME', '/tmp',
      '--setenv', 'XDG_CONFIG_HOME', '/tmp/config', '--setenv', 'XDG_CACHE_HOME', '/tmp/cache',
      '--setenv', 'XDG_DATA_HOME', '/tmp/data', '--setenv', 'LC_ALL', 'C.UTF-8',
      '--setenv', 'TZ', 'UTC', '--setenv', 'KICAD10_3DMODEL_DIR', '/offline-models',
      '--setenv', 'OMP_NUM_THREADS', '1',
      ...(profile === 'spice' ? ['--setenv', 'SPICE_ASCIIRAWFILE', '1'] : []),
      '--', '/usr/bin/prlimit', '--as=' + memoryBytes + ':' + memoryBytes,
      '--fsize=' + maxOutputBytes + ':' + maxOutputBytes, '--nofile=256:256', '--core=0:0',
      ...(profile ? ['--cpu=30:30'] : []),
      '--', binary, ...args,
    ];
    // SIGKILL terminates the launcher, and its PID-namespace reaper terminates all descendants.
    const child = spawnSync('/usr/bin/bwrap', launcher, {
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, encoding: 'utf8',
      timeout: Math.ceil(timeoutMs), killSignal: 'SIGKILL', maxBuffer: maxCommandLogBytes,
    });
    return { args, status: child.status, signal: child.signal,
      stdout: child.stdout ?? '', stderr: child.stderr ?? '',
      ...(child.error ? { error: child.error.message } : {}) };
  }

  exec(workspace: Workspace, args: string[], timeoutMs: number): CommandReceipt {
    return this.run(workspace, '/opt/kicad/AppRun', ['kicad-cli', ...args], timeoutMs);
  }

  execSpice(workspace: Workspace, args: string[], timeoutMs: number): CommandReceipt {
    return this.run(workspace, '/usr/bin/ngspice', args, Math.min(30_000, timeoutMs), 'spice');
  }

  execRaster(workspace: Workspace, args: string[], timeoutMs: number): CommandReceipt {
    return this.run(workspace, '/usr/bin/rsvg-convert', args, Math.min(30_000, timeoutMs), 'raster');
  }

  verifyIsolation(workspace: Workspace, port: number): CommandReceipt {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid loopback test port');
    return this.run(workspace, '/usr/bin/python3', ['-c', probe, String(port)], 10_000);
  }

  verifyTimeout(workspace: Workspace): CommandReceipt {
    return this.run(workspace, '/usr/bin/sleep', ['3'], 300);
  }

  async nativeBinaryHash(): Promise<string> {
    return sha256File(resolve(this.runtime, 'usr/bin/kicad-cli'));
  }
}
