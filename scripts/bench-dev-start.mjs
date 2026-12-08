#!/usr/bin/env node
// Times `npm start` the old way and the new way, up to the loaded window.
//
//   node scripts/bench-dev-start.mjs [--runs N] [--skip-cold]
//
// before: the full tsc + release-Rust build in series, no Vite warmup.
// after:  scripts/dev-build.mjs, Vite warmup on.
// cold:   build outputs, the Vite cache and the Cargo target are deleted first.
//         node_modules and the Cargo registry are kept.
// warm:   run again with nothing changed.
//
// Close any running dev wmux first. The app opens and is closed on each run,
// together with the dev daemon it started. Writes dev-start-bench.md.

import { spawn, spawnSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const runsAt = argv.indexOf('--runs');
const runs = runsAt >= 0 ? Number(argv[runsAt + 1]) : 1;
if (!Number.isInteger(runs) || runs < 1) throw new Error('--runs needs a positive integer');
const skipCold = argv.includes('--skip-cold');
const windows = process.platform === 'win32';
const LAUNCH_TIMEOUT_MS = 5 * 60_000;

const MODES = {
  before: {
    build: ['node scripts/build-native-terminal.mjs --force', 'npm run build:daemon', 'npm run build:mcp'],
    env: { WMUX_DEV_NO_WARMUP: '1' },
  },
  after: { build: ['node scripts/dev-build.mjs'], env: { WMUX_DEV_NO_WARMUP: '0' } },
};

// The dev daemon and MCP broker outlive the window and run from dist/, which
// Windows then refuses to delete. Only processes started from this checkout
// match, so an installed wmux is left alone.
function stopDevProcesses() {
  if (!windows) return;
  const prefix = join(root, 'dist').replaceAll("'", "''");
  const script = `Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne ${process.pid} -and $_.CommandLine -and `
    + `$_.CommandLine.Replace('/', '\\').IndexOf('${prefix}\\', [StringComparison]::OrdinalIgnoreCase) -ge 0 } | `
    + 'ForEach-Object { Write-Output "stopping $($_.Name) $($_.ProcessId)"; Stop-Process -Id $_.ProcessId -Force }';
  spawnSync('powershell', ['-NoProfile', '-Command', script], { stdio: 'inherit' });
}

function remove(dir) {
  try {
    rmSync(join(root, dir), { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  } catch (error) {
    throw new Error(`cannot delete ${dir}: close dev wmux, and any terminal or editor open inside it (${error.code})`);
  }
}

function clean() {
  stopDevProcesses();
  for (const dir of ['dist', '.vite', 'node_modules/.vite', 'core/wmux-term/dist']) remove(dir);
  sh('cargo clean --manifest-path core/wmux-term/Cargo.toml', {});
}

function sh(command, env) {
  const result = spawnSync(command, { cwd: root, shell: true, stdio: 'inherit', env: { ...process.env, ...env } });
  if (result.status !== 0) throw new Error(`failed: ${command}`);
}

/** Start Electron through Forge, wait for the page to load, then close it. */
function launch(env) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn('npx electron-forge start', {
      cwd: root, shell: true, detached: !windows, env: { ...process.env, ...env },
    });
    const seen = {};
    let done = false;
    const stop = () => {
      if (windows) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F']);
      else try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
    };
    const finish = (error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stop();
      // Give Windows time to release the files before the next run.
      setTimeout(() => (error ? reject(error) : resolve({
        launch: seen.loaded - started,
        ui: seen.vite && seen.react ? seen.react - seen.vite : NaN,
      })), 3000);
    };
    const timer = setTimeout(() => finish(new Error('the window never finished loading')), LAUNCH_TIMEOUT_MS);
    const read = (chunk) => {
      process.stdout.write(chunk);
      const text = String(chunk);
      if (text.includes('[vite] connected')) seen.vite ??= Date.now();
      if (text.includes('Download the React DevTools')) seen.react ??= Date.now();
      if (text.includes('Page loaded successfully')) { seen.loaded ??= Date.now(); finish(); }
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.on('close', (code) => finish(new Error(`electron-forge exited early (code ${code})`)));
  });
}

async function measure(mode) {
  const { build, env } = MODES[mode];
  const t0 = Date.now();
  for (const command of build) sh(command, env);
  const buildMs = Date.now() - t0;
  const { launch: launchMs, ui } = await launch(env);
  return { build: buildMs, launch: launchMs, total: buildMs + launchMs, ui };
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
const secs = (ms) => (Number.isNaN(ms) ? 'n/a' : `${(ms / 1000).toFixed(1)}s`);

const results = {};
const record = (key, sample) => (results[key] ??= []).push(sample);

for (let run = 1; run <= runs; run += 1) {
  for (const mode of ['before', 'after']) {
    if (!skipCold) {
      console.log(`\n=== run ${run}: ${mode}, cold ===`);
      clean();
      record(`cold|${mode}`, await measure(mode));
    } else {
      await measure(mode); // unrecorded: brings this mode's outputs up to date
    }
    console.log(`\n=== run ${run}: ${mode}, warm ===`);
    record(`warm|${mode}`, await measure(mode));
  }
}

const rows = [];
for (const scenario of skipCold ? ['warm'] : ['cold', 'warm']) {
  for (const [metric, label] of [['build', 'Build'], ['launch', 'Electron launch to loaded'], ['ui', 'UI load (Vite connected to React)'], ['total', 'Total']]) {
    const before = median(results[`${scenario}|before`].map((s) => s[metric]));
    const after = median(results[`${scenario}|after`].map((s) => s[metric]));
    const change = Number.isNaN(before - after) ? 'n/a' : `${Math.round(((after - before) / before) * 100)}%`;
    rows.push(`| ${scenario} | ${label} | ${secs(before)} | ${secs(after)} | ${change} |`);
  }
}
const report = [
  `Median of ${runs} run(s). ${os.type()} ${os.release()}, ${os.cpus()[0].model.trim()}, ${os.cpus().length} threads, ${Math.round(os.totalmem() / 2 ** 30)} GB, Node ${process.version}.`,
  '',
  '| Scenario | Phase | Before | After | Change |',
  '|---|---|---|---|---|',
  ...rows,
  '',
].join('\n');
writeFileSync(join(root, 'dev-start-bench.md'), report);
console.log(`\n${report}\nSaved to dev-start-bench.md`);
