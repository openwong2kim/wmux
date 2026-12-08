/**
 * Where the CLI keeps Node's module compile cache, and turning it on
 * (compileCacheEntry.ts). Imports nothing but path: it runs before the CLI.
 */
import path from 'node:path';

export interface CompileCacheDeps {
  env: NodeJS.ProcessEnv;
  homedir: string;
  /** node:module's enableCompileCache; absent on Node older than 22.1. */
  enable: ((dir: string) => unknown) | undefined;
  isDirectory: (dir: string) => boolean;
  /** The cache dir's name in the data dir; the CLI's when absent. The MCP
   *  server (src/mcp/compileCacheEntry.ts) keeps its own beside it. */
  dirName?: string;
}

/**
 * Turns the cache on in `~/.wmux<suffix>/cli-compile-cache` (the suffix as
 * src/shared/constants.ts dataSuffix() reads it), only when that data dir
 * exists: the CLI never creates the data dir. Node creates the cache dir in
 * it, with one subdir per Node version, arch and user (about 130 KB each).
 * Returns the cache dir it asked for, or null when it left the cache off. A
 * dir Node cannot write is reported by Node as a FAILED status, not thrown:
 * the CLI then runs uncached.
 */
export function enableCliCompileCache(deps: CompileCacheDeps): string | null {
  if (typeof deps.enable !== 'function') return null;
  const dataDir = path.join(deps.homedir, `.wmux${deps.env.WMUX_DATA_SUFFIX || ''}`);
  if (!deps.isDirectory(dataDir)) return null;
  const dir = path.join(dataDir, deps.dirName ?? 'cli-compile-cache');
  deps.enable(dir);
  return dir;
}
