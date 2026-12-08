#!/usr/bin/env node
/**
 * The CLI's entry (dist/cli-bundle/index.js): turns on Node's module compile
 * cache, then loads the CLI bundle (wmux-cli.js, next to this file).
 *
 * Compiling the 2 MB bundle is most of a short command's start time. With the
 * cache, V8 reuses the code it compiled on an earlier run (`wmux --help`: 41 ms
 * to 25 ms on macOS). The cache only covers modules loaded after it is turned
 * on, so this entry stays tiny and imports nothing of the CLI. It neither
 * prints nor spawns, so the bundle's own first imports (exeSearchGuard,
 * consoleStdioPrelude) still run before anything that could.
 *
 * Where the cache lives and when it stays off: compileCache.ts. Older Node,
 * a read-only dir and NODE_DISABLE_COMPILE_CACHE=1 all run the CLI uncached.
 */
import fs from 'node:fs';
import nodeModule from 'node:module';
import os from 'node:os';
import { enableCliCompileCache } from './compileCache';

try {
  enableCliCompileCache({
    env: process.env,
    homedir: os.homedir(),
    enable: (nodeModule as { enableCompileCache?: (dir: string) => unknown }).enableCompileCache,
    isDirectory: (dir) => fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true,
  });
} catch {
  // A cache that cannot be turned on must never stop the CLI.
}

// The bundle is built separately and kept external (package.json build:cli).
// eslint-disable-next-line @typescript-eslint/no-require-imports -- loaded after the cache is on, so it cannot be a static import
require('./wmux-cli.js');
