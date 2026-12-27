/**
 * Node's module compile cache for wmux's two long-lived processes, the app's
 * main process (src/main/start.ts) and the daemon (src/daemon/compileCacheEntry.ts).
 *
 * Each has a tiny entry that turns the cache on here and then loads its bundle.
 * Two things differ from the CLI's cache (src/cli/compileCache.ts), whose
 * enable step this uses: the folder is per release, and the write is explicit.
 * Imports nothing else: it runs before either bundle.
 */
import fs from 'node:fs';
import nodeModule from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { enableCliCompileCache, type CompileCacheDeps } from '../cli/compileCache';

/** Late enough that the code a start runs is compiled, and nobody waits on the write. */
const PERSIST_DELAY_MS = 10_000;

/**
 * Turns the cache on in `<data dir>/<name>/<version>` and returns that folder,
 * or null when it left the cache off. One folder per release: a release has its
 * own install path and the cache is keyed by path, so it never reads another
 * one's entries, and a folder of its own lets the old ones be deleted. Off
 * without a release to name, and while the data dir does not exist.
 */
export function enableVersionedCompileCache(name: string, version: string | undefined, deps: Omit<CompileCacheDeps, 'dirName'>): string | null {
  if (!version || !/^\d[\w.+-]*$/.test(version)) return null;
  return enableCliCompileCache({ ...deps, dirName: path.join(name, version) });
}

export interface PersistDeps {
  flush: () => void;
  readdir: (dir: string) => Promise<string[]>;
  remove: (dir: string) => Promise<void>;
}

/**
 * Writes what this start compiled into `versionDir`, then deletes the other
 * releases' folders beside it. Neither process runs Node's exit hooks when it
 * ends, which is where Node would write the cache itself. Never rejects: a
 * start without the cache is only slower.
 */
export async function persistCompileCache(versionDir: string, deps: PersistDeps): Promise<void> {
  try {
    deps.flush();
    const root = path.dirname(versionDir);
    for (const name of await deps.readdir(root)) {
      // One that is in use or already gone is left to the next start.
      if (name !== path.basename(versionDir)) await deps.remove(path.join(root, name)).catch(() => undefined);
    }
  } catch { /* best effort */ }
}

/**
 * What both entries call before they load their bundle. Never throws: a cache
 * that cannot be turned on must not stop the app or the daemon.
 */
export function startCompileCache(name: string, version: string | undefined): void {
  try {
    const mod = nodeModule as { enableCompileCache?: (dir: string) => unknown; flushCompileCache?: () => void };
    const flush = mod.flushCompileCache;
    if (!flush) return;
    const dir = enableVersionedCompileCache(name, version, {
      env: process.env,
      homedir: os.homedir(),
      enable: mod.enableCompileCache,
      isDirectory: (d) => fs.statSync(d, { throwIfNoEntry: false })?.isDirectory() === true,
    });
    if (!dir) return;
    const timer = setTimeout(() => {
      void persistCompileCache(dir, {
        flush,
        readdir: (d) => fs.promises.readdir(d),
        remove: (d) => fs.promises.rm(d, { recursive: true, force: true }),
      });
    }, PERSIST_DELAY_MS);
    timer.unref?.();
  } catch { /* runs uncached */ }
}
