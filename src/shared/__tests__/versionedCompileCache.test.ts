import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ENV_KEYS } from '../constants';
import { enableVersionedCompileCache, persistCompileCache } from '../versionedCompileCache';

const HOME = path.join(path.sep, 'home', 'u');
const DATA = path.join(HOME, '.wmux');

function deps(over: Partial<Parameters<typeof enableVersionedCompileCache>[2]> = {}) {
  const enable = vi.fn<(dir: string) => unknown>();
  return { enable, d: { env: {}, homedir: HOME, isDirectory: (dir: string) => dir === DATA, enable, ...over } };
}

describe('enableVersionedCompileCache', () => {
  it('keeps one folder per release in the data dir', () => {
    const { d, enable } = deps();
    const dir = path.join(DATA, 'main-compile-cache', '4.21.0-beta.1');
    expect(enableVersionedCompileCache('main-compile-cache', '4.21.0-beta.1', d)).toBe(dir);
    expect(enable).toHaveBeenCalledWith(dir);
  });

  it('follows WMUX_DATA_SUFFIX', () => {
    const suffixed = path.join(HOME, '.wmux-verify');
    const { d } = deps({ env: { WMUX_DATA_SUFFIX: '-verify' }, isDirectory: (dir) => dir === suffixed });
    expect(enableVersionedCompileCache('c', '4.21.0', d)).toBe(path.join(suffixed, 'c', '4.21.0'));
  });

  it.each([
    ['no data dir yet', '4.21.0', { isDirectory: () => false }],
    ['no version', undefined, {}],
    ['a version nobody could name', 'unknown', {}],
    ['a version that would leave the folder', '4/../../..', {}],
  ])('stays off for %s', (_name, version, over) => {
    const { d, enable } = deps(over);
    expect(enableVersionedCompileCache('c', version, d)).toBeNull();
    expect(enable).not.toHaveBeenCalled();
  });
});

describe('persistCompileCache', () => {
  const dir = path.join(DATA, 'c', '4.21.0');

  it('writes the cache, then deletes only the other releases', async () => {
    const calls: string[] = [];
    await persistCompileCache(dir, {
      flush: () => { calls.push('flush'); },
      readdir: async (root) => { expect(root).toBe(path.join(DATA, 'c')); return ['4.20.0', '4.21.0', '4.19.0']; },
      remove: async (d) => { calls.push(path.basename(d)); },
    });
    expect(calls).toEqual(['flush', '4.20.0', '4.19.0']);
  });

  it('never rejects, and one folder it cannot delete does not keep the rest', async () => {
    const removed: string[] = [];
    await expect(persistCompileCache(dir, {
      flush: () => undefined,
      readdir: async () => ['4.19.0', '4.20.0'],
      remove: async (d) => { if (d.endsWith('4.19.0')) throw new Error('EBUSY'); removed.push(path.basename(d)); },
    })).resolves.toBeUndefined();
    expect(removed).toEqual(['4.20.0']);
    await expect(persistCompileCache(dir, {
      flush: () => { throw new Error('ENOSPC'); },
      readdir: async () => { throw new Error('unreachable'); },
      remove: async () => undefined,
    })).resolves.toBeUndefined();
  });
});

// The cache covers only what is loaded after it is on: an entry that is the
// bundle itself, or that imports any of it, would cache nothing.
describe('the entries', () => {
  const root = path.join(__dirname, '../../..');
  const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
  const pkg = JSON.parse(read('package.json')) as { main: string; scripts: Record<string, string> };
  const imports = (source: string) => [...source.matchAll(/^import .*'(.+)';$/gm)].map((m) => m[1]);

  it('the app starts through start.js, with the main bundle in a file of its own', () => {
    expect(pkg.main).toBe('.vite/build/start.js');
    const start = read('src/main/start.ts');
    expect(start).toContain("require('./index.js')");
    expect(imports(start)).toEqual(['electron', '../shared/versionedCompileCache']);
    // The e2e harness builds from a list of its own.
    for (const build of ['forge.config.ts', 'e2e/build.mjs']) {
      for (const entry of ['index', 'start']) expect(read(build)).toContain(`entry: 'src/main/${entry}.ts'`);
    }
  });

  it('the daemon starts through index.js, the path its launchers name, with its bundle beside it', () => {
    const entry = read('src/daemon/compileCacheEntry.ts');
    expect(entry).toContain("require('./daemon.js')");
    expect(imports(entry)).toEqual(['../shared/versionedCompileCache']);
    expect(entry).toContain(`process.env.${ENV_KEYS.SPAWNED_BY_VERSION})`);
    expect(pkg.scripts['build:daemon']).toContain('esbuild dist/daemon/daemon/compileCacheEntry.js --bundle --platform=node --outfile=dist/daemon-bundle/index.js --external:./daemon.js');
    expect(pkg.scripts['build:daemon']).toContain('esbuild dist/daemon/daemon/index.js --bundle --platform=node --outfile=dist/daemon-bundle/daemon.js');
  });
});
