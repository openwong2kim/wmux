#!/usr/bin/env node
// The build `npm start` runs before electron-forge: the same artifacts as the
// release build, made the quick way, in parallel, skipping what has not changed.
//
//   node scripts/dev-build.mjs [--force] [--only native,daemon,web,mcp]
//
// What differs from `npm run package`'s build (which is unchanged):
//   * no tsc. esbuild strips the types instead (nothing is checked here: `npm
//     run typecheck` and CI do that). The daemon is bundled from source; the
//     MCP sources are transpiled to tsc's layout in dist/mcp, which the dev app
//     runs from, and then bundled by build-mcp.js as in a release.
//   * the Rust terminal core uses the `dev-fast` Cargo profile (no fat LTO,
//     incremental) instead of `release`.
//   * every step is skipped when its inputs are byte-identical to the last
//     time it ran (scripts/lib/build-stamp.mjs).
//   * the four independent steps run at once. Only daemon-web waits, for the
//     compiled CSP module it reads.
//
// Environment:
//   WMUX_TERMINAL_CORE_PROFILE  `release` to build the shipping profile.
//   WMUX_DEV_SKIP_WEB=1         keep an existing wmux-web build even when the
//                               renderer changed (it is ~20 s of Vite). Without
//                               an existing build, it is made anyway.

import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { fingerprint, isFresh, writeStamp } from './lib/build-stamp.mjs';
import { asciiOnlyFiles } from './lib/ascii-only-files.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const force = argv.includes('--force');
const onlyAt = argv.indexOf('--only');
const only = onlyAt >= 0 ? new Set(argv[onlyAt + 1].split(',')) : null;
const profile = process.env.WMUX_TERMINAL_CORE_PROFILE || 'dev-fast';
const skipWeb = process.env.WMUX_DEV_SKIP_WEB === '1';

const stampOf = (name) => join(root, 'dist', '.build-stamps', name);
const abs = (...parts) => join(root, ...parts);

/** Every file under `dir`, relative to the root; [] when it does not exist. */
function filesUnder(dir) {
  if (!existsSync(abs(dir))) return [];
  return readdirSync(abs(dir), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1));
}

/** Run a child process, prefixing every output line with its step name. */
function run(label, command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    const pipe = (stream, sink) => {
      let rest = '';
      stream.on('data', (chunk) => {
        const lines = (rest + chunk).split(/\r?\n/);
        rest = lines.pop();
        for (const line of lines) sink.write(`[${label}] ${line}\n`);
      });
      stream.on('end', () => { if (rest) sink.write(`[${label}] ${rest}\n`); });
    };
    pipe(child.stdout, process.stdout);
    pipe(child.stderr, process.stderr);
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${label}: exited with code ${code}`))));
  });
}

/**
 * Run `work` unless `inputs` (+ `extra`) are unchanged since it last succeeded
 * and `outputs` are still the files that run wrote. `outputs` may be a
 * function, for a step whose file names are only known after it ran.
 */
async function stamped(name, { inputs, extra = [], outputs, keepStale = false, required = [] }, work) {
  const key = fingerprint(root, inputs, extra);
  const list = () => (typeof outputs === 'function' ? outputs() : outputs).map((o) => abs(o));
  const outs = list();
  if (!force && isFresh(stampOf(name), key, outs)) return 'up to date';
  // Kept only when the files a finished build ends with are there, not what a
  // failed run left half-written.
  if (keepStale && required.length > 0 && required.every((o) => existsSync(abs(o)))) return 'kept existing build (WMUX_DEV_SKIP_WEB=1)';
  await work();
  writeStamp(stampOf(name), key, list());
  return 'built';
}

// What goes into every bundle besides its own sources: the dependency set and
// this build's own definition.
const MCP_SOURCES = ['mcp', 'shared', 'daemon', 'cli'];
// postinstall patches node_modules without changing the lock.
const COMMON = ['package.json', 'package-lock.json', 'patches', 'scripts/apply-patches.mjs', 'scripts/fix-node-pty.js', 'scripts/dev-build.mjs', 'scripts/lib/build-stamp.mjs', 'scripts/lib/ascii-only-files.mjs'];

const steps = {
  // Rust terminal core. Its script does its own staleness check.
  native: async () => {
    await run('native', process.execPath, ['scripts/build-native-terminal.mjs', '--profile', profile, ...(force ? ['--force'] : [])]);
    return profile;
  },

  // The daemon bundle (dist/daemon-bundle/daemon.js) and the compile-cache
  // entry that loads it (index.js, src/daemon/compileCacheEntry.ts), from source.
  daemon: () => stamped('daemon', {
    // esbuild follows the daemon's imports into cli, main and mcp as well.
    inputs: [...COMMON, 'src/daemon', 'src/shared', 'src/cli', 'src/main', 'src/mcp', 'tsconfig.json', 'tsconfig.daemon.json'],
    outputs: ['dist/daemon-bundle/index.js', 'dist/daemon-bundle/daemon.js'],
  }, async () => {
    const bundleDaemon = (entry, outfile, external) => build({
      entryPoints: [abs(entry)],
      bundle: true,
      platform: 'node',
      target: 'es2022',
      tsconfig: abs('tsconfig.daemon.json'),
      outfile: abs(outfile),
      external,
      logLevel: 'error',
    });
    await bundleDaemon('src/daemon/index.ts', 'dist/daemon-bundle/daemon.js', ['node-pty', 'koffi']);
    await bundleDaemon('src/daemon/compileCacheEntry.ts', 'dist/daemon-bundle/index.js', ['./daemon.js']);
    asciiOnlyFiles([abs('dist/daemon-bundle/index.js'), abs('dist/daemon-bundle/daemon.js')]);
  }),

  // The wmux-web pages. build-daemon-web.mjs reads the CSP module compiled
  // from src/daemon/web/webCsp.ts; `build:daemon` gets it from tsc, here it is
  // bundled alone (it imports only node:crypto).
  web: () => stamped('daemon-web', {
    inputs: [
      ...COMMON, 'src/renderer', 'src/shared', 'src/daemon/web', 'index.html', 'vite.web.config.ts',
      'tailwind.config.js', 'postcss.config.js', 'tsconfig.json', 'scripts/build-daemon-web.mjs',
      'assets/icon.png',
    ],
    // vite.web.config.ts bakes this flag into the page.
    extra: [`web-debug:${process.env.WMUX_WEB_DEBUG === '1'}`],
    outputs: () => filesUnder('dist/daemon-web'),
    keepStale: skipWeb,
    // csp.json is written last (build-daemon-web.mjs).
    required: ['dist/daemon-web/terminal.html', 'dist/daemon-web/app.html', 'dist/daemon-web/sw.js', 'dist/daemon-web/csp.json'],
  }, async () => {
    await build({
      entryPoints: [abs('src/daemon/web/webCsp.ts')],
      bundle: true,
      platform: 'node',
      target: 'es2022',
      format: 'cjs',
      outfile: abs('dist/daemon/daemon/web/webCsp.js'),
      logLevel: 'error',
    });
    await run('web', process.execPath, ['scripts/build-daemon-web.mjs']);
  }),

  // The MCP server, broker, shim and the lazy playwright chunk. The dev app
  // runs the unbundled files in dist/mcp (McpRegistrar, BrokerSupervisor).
  mcp: () => stamped('mcp', {
    inputs: [...COMMON, ...MCP_SOURCES.map((dir) => `src/${dir}`), 'tsconfig.json', 'tsconfig.mcp.json', 'scripts/build-mcp.js', 'scripts/lib/playwright-chunk.cjs'],
    outputs: [
      'dist/mcp/mcp/entry.js', 'dist/mcp/mcp/broker.js', 'dist/mcp/mcp/shim.js',
      'dist/mcp-bundle/index.js', 'dist/mcp-bundle/server.js', 'dist/mcp-bundle/broker.js', 'dist/mcp-bundle/shim.js',
      'dist/mcp-bundle/playwright-chunk.js',
    ],
  }, async () => {
    // File by file, as `tsc -p tsconfig.mcp.json` lays it out. These are the
    // source folders its output comes from.
    await build({
      entryPoints: MCP_SOURCES.flatMap((dir) => filesUnder(`src/${dir}`))
        .filter((file) => file.endsWith('.ts') && !/\.(d|test)\.ts$|__tests__/.test(file))
        .map((file) => abs(file)),
      outbase: abs('src'),
      outdir: abs('dist/mcp'),
      platform: 'node',
      format: 'cjs',
      target: 'es2020',
      // tsc turns import() into require() for CommonJS; do the same.
      supported: { 'dynamic-import': false },
      tsconfig: abs('tsconfig.mcp.json'),
      logLevel: 'error',
    });
    await run('mcp', process.execPath, ['scripts/build-mcp.js']);
  }),
};

const selected = Object.keys(steps).filter((name) => !only || only.has(name));
for (const name of only ?? []) if (!(name in steps)) { console.error(`dev-build: unknown step "${name}" (have: ${Object.keys(steps).join(', ')})`); process.exit(2); }

const started = Date.now();
const results = await Promise.allSettled(selected.map(async (name) => {
  const t0 = Date.now();
  const outcome = await steps[name]();
  return { name, outcome, ms: Date.now() - t0 };
}));

let failed = false;
console.log('\ndev-build:');
results.forEach((result, i) => {
  if (result.status === 'fulfilled') {
    const { name, outcome, ms } = result.value;
    console.log(`  ok     ${name.padEnd(7)} ${(ms / 1000).toFixed(1).padStart(5)}s  ${outcome}`);
  } else {
    failed = true;
    console.log(`  FAILED ${selected[i].padEnd(7)} ${result.reason?.message ?? result.reason}`);
  }
});
console.log(`  total  ${((Date.now() - started) / 1000).toFixed(1)}s (steps ran in parallel)`);
process.exit(failed ? 1 : 0);
