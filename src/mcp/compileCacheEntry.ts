#!/usr/bin/env node
/**
 * The MCP stdio entry (dist/mcp-bundle/index.js, the path every agent config
 * names): turns on Node's module compile cache, then loads the server bundle
 * (server.js, next to this file; src/mcp/entry.ts).
 *
 * Compiling the 3.6 MB server bundle is most of an agent session's MCP start
 * on this lane (Windows, `--bot*` sessions, and any session the broker does
 * not take). With the cache, V8 reuses the code it compiled on an earlier run,
 * as the CLI does (src/cli/compileCacheEntry.ts). The cache only covers modules
 * loaded after it is on, so this entry stays tiny and imports nothing of the
 * server.
 *
 * It writes nothing: stdout is the MCP stream from the first byte. A system
 * node older than 22.1 (no enableCompileCache), no data dir, a dir Node cannot
 * write and NODE_DISABLE_COMPILE_CACHE=1 all run the server uncached.
 */
import fs from 'node:fs';
import nodeModule from 'node:module';
import os from 'node:os';
import { enableCliCompileCache } from '../cli/compileCache';

try {
  enableCliCompileCache({
    env: process.env,
    homedir: os.homedir(),
    enable: (nodeModule as { enableCompileCache?: (dir: string) => unknown }).enableCompileCache,
    isDirectory: (dir) => fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true,
    dirName: 'mcp-compile-cache',
  });
} catch {
  // A cache that cannot be turned on must never stop the server.
}

// The server is built separately and kept external (scripts/build-mcp.js).
// eslint-disable-next-line @typescript-eslint/no-require-imports -- loaded after the cache is on, so it cannot be a static import
require('./server.js');
