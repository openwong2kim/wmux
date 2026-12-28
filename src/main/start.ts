/**
 * The main process entry (package.json "main", .vite/build/start.js): turns on
 * Node's module compile cache, then loads the app (index.js, next to this
 * file).
 *
 * Compiling the 6 MB main bundle is the largest single step before the window
 * exists, and everything after it waits: the window, the daemon's spawn and the
 * first pane. With the cache, V8 reuses the code it compiled on an earlier
 * start. The cache only covers modules loaded after it is on, so this entry
 * stays tiny and imports nothing of the app. It neither spawns nor prints, so
 * the app's own first import (exeSearchGuard) still runs before anything that
 * could.
 *
 * Off for a source build, whose bundle changes on every build, and for
 * Squirrel's install hooks, which quit at once.
 */
import { app } from 'electron';
import { startCompileCache } from '../shared/versionedCompileCache';

if (app.isPackaged && !process.argv.some((arg) => /^--squirrel-(?!firstrun)/.test(arg))) {
  startCompileCache('main-compile-cache', app.getVersion());
}

// Built as its own bundle (forge.config.ts), so the literal require stays.
// eslint-disable-next-line @typescript-eslint/no-require-imports -- loaded after the cache is on, so it cannot be a static import
require('./index.js');
