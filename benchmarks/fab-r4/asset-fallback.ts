import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';

type Source = 'kicad-symbols' | 'kicad-footprints' | 'kicad-packages3D';
interface Library {
  commit: string;
  paths: readonly string[];
}
type Libraries = Record<Source, Library>;

const origin = 'https://gitlab.com';
const tag = '10.0.7';
const byteLimit = 96 * 1024 * 1024;
const maxChildOutput = 4 * 1024 * 1024;
const pathPattern = /^[A-Za-z0-9_.+, -]+(?:\/[A-Za-z0-9_.+, -]+)*$/;
const projectUrl = (library: Source) => origin + '/kicad/libraries/' + library;
const isSource = (name: string): name is Source =>
  ['kicad-symbols', 'kicad-footprints', 'kicad-packages3D'].includes(name);
const safePath = (path: string) => pathPattern.test(path) && !path.split('/').some(part => part === '.' || part === '..' || part === '.git');

function git(args: string[], input?: string, traceProtocol = false) {
  return new Promise<{ stdout: string; stderr: string }>((resolveCommand, reject) => {
    const child = spawn('/usr/bin/prlimit', ['--fsize=' + byteLimit + ':' + byteLimit, '--',
      '/usr/bin/git', '-c', 'protocol.version=2', '-c', 'credential.helper=', ...args], {
      env: {
        ...process.env, GIT_TERMINAL_PROMPT: '0',
        GIT_TRACE_PACKET: traceProtocol ? '1' : '0', LC_ALL: 'C.UTF-8',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let count = 0;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
    const keep = (destination: Buffer[]) => (bytes: Buffer) => {
      count += bytes.length;
      if (count > maxChildOutput) {
        child.kill('SIGKILL');
        return;
      }
      destination.push(bytes);
    };
    child.stdout.on('data', keep(stdout));
    child.stderr.on('data', keep(stderr));
    child.stdin.on('error', () => undefined);
    child.once('error', reject);
    child.once('close', (status, signal) => {
      clearTimeout(timer);
      const output = { stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') };
      if (status !== 0 || count > maxChildOutput) reject(new Error('Pinned Git acquisition failed (' + status + '/' + signal +
        '): ' + output.stderr.split('\n').slice(-14).join('\n')));
      else resolveCommand(output);
    });
    child.stdin.end(input);
  });
}

async function prepare(cache: string, name: Source, library: Library) {
  assert.match(library.commit, /^[a-f0-9]{40}$/);
  const local = join(cache, name + '-' + library.commit);
  const files = [...new Set(library.paths)].sort();
  assert(files.length && files.length <= 125 && files.every(safePath), 'Invalid sparse KiCad source plan');
  const present = await lstat(local).then(stat => stat.isDirectory() && !stat.isSymbolicLink(), error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  });
  const url = projectUrl(name) + '.git';
  if (!present) {
    // Listing refs performs remote capability negotiation without an object pack.
    const remote = await git(['ls-remote', url, 'refs/tags/' + tag, 'refs/tags/' + tag + '^{}'], undefined, true);
    assert(/\bfetch=[^\r\n]*\bfilter\b/.test(remote.stderr), 'GitLab did not advertise partial-clone filtering for ' + name);
    assert(remote.stdout.split('\n').some(line => line.split('\t')[0] === library.commit),
      'Public release ref did not resolve to the pinned commit for ' + name);
    const clone = await git(['clone', '--no-checkout', '--single-branch', '--depth=1', '--filter=blob:none',
      '--branch', tag, url, local]);
    assert(!/filtering not recognized|ignoring.*filter|does not support.*filter/i.test(clone.stderr),
      'GitLab did not honor partial clone for ' + name);
  }
  assert.equal((await git(['-C', local, 'rev-parse', '--verify', 'HEAD^{commit}'])).stdout.trim(), library.commit);
  assert.equal((await git(['-C', local, 'remote', 'get-url', 'origin'])).stdout.trim(), url);
  const paths = files.map(file => '/' + file).join('\n') + '\n';
  await git(['-C', local, 'sparse-checkout', 'set', '--no-cone', '--stdin'], paths);
  await git(['-C', local, 'checkout', '--detach', '--force', library.commit]);
  const stem = await realpath(local);
  return { stem, supported: new Set(files) };
}

export async function createPinnedGitFetcher(cacheDirectory: string, libraries: Libraries): Promise<typeof fetch> {
  assert(process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted',
    'Pinned library acquisition runs on GitHub Actions');
  const cache = resolve(cacheDirectory);
  await mkdir(cache, { recursive: true, mode: 0o700 });
  const sources = new Map<Source, Awaited<ReturnType<typeof prepare>>>();
  for (const [name, library] of Object.entries(libraries)) {
    assert(isSource(name), 'Unexpected KiCad repository');
    console.log('Preparing sparse Git source ' + name + ' at ' + library.commit);
    sources.set(name, await prepare(cache, name, library));
  }
  return async (resource, options) => {
    assert(options?.method === undefined || options.method === 'GET', 'Pinned Git source is read-only');
    const url = new URL(resource instanceof URL ? resource.href : typeof resource === 'string' ? resource : resource.url);
    assert.equal(url.origin, origin);
    assert.equal(url.search, '');
    const match = /^\/kicad\/libraries\/([^/]+)\/-\/raw\/([a-f0-9]{40})\/(.+)$/.exec(url.pathname);
    assert(match && isSource(match[1]), 'Unrecognized pinned KiCad library');
    const [, name, commit, file] = match;
    assert(isSource(name));
    assert.equal(commit, libraries[name].commit);
    const path = file.split('/').map(decodeURIComponent).join('/');
    const source = sources.get(name);
    assert(source && safePath(path) && source.supported.has(path), 'Requested library file is outside the sparse plan: ' + path);
    const pathname = join(source.stem, path);
    assert.equal(relative(source.stem, await realpath(pathname)).replaceAll('\\', '/'), path, 'Unsafe sparse library read');
    const stat = await lstat(pathname);
    assert(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= 16 * 1024 * 1024, 'Invalid sparse KiCad file');
    const [tracked, materialized] = await Promise.all([
      git(['-C', source.stem, 'rev-parse', '--verify', commit + ':' + path]),
      git(['-C', source.stem, 'hash-object', '--no-filters', '--', path]),
    ]);
    assert.equal(materialized.stdout.trim(), tracked.stdout.trim(), 'Sparse asset bytes differ from the pinned Git object: ' + path);
    const bytes = await readFile(pathname);
    return new Response(new Uint8Array(bytes), { status: 200 });
  };
}
