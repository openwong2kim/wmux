/**
 * The daemon's entry (dist/daemon-bundle/index.js, the path every launcher and
 * identity check names): turns on Node's module compile cache, then loads the
 * daemon bundle (daemon.js, next to this file; src/daemon/index.ts).
 *
 * Compiling the 10 MB bundle is a large part of the daemon's own start, and the
 * first pane waits for the daemon. With the cache, V8 reuses the code it
 * compiled on an earlier start. The cache only covers modules loaded after it
 * is on, so this entry stays tiny and imports nothing of the daemon. It neither
 * spawns nor prints, so the daemon's own first import (exeSearchGuard) still
 * runs before anything that could.
 *
 * The release comes from the launcher that spawned this daemon; without one the
 * daemon runs uncached.
 */
import { startCompileCache } from '../shared/versionedCompileCache';

// ENV_KEYS.SPAWNED_BY_VERSION, spelled out: its module would triple this entry.
startCompileCache('daemon-compile-cache', process.env.WMUX_SPAWNED_BY_VERSION);

// The bundle is built separately and kept external (package.json build:daemon).
// eslint-disable-next-line @typescript-eslint/no-require-imports -- loaded after the cache is on, so it cannot be a static import
require('./daemon.js');
