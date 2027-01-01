#!/usr/bin/env node
// Does wmux still read the dialogs of the newest Claude Code?
//
//   node scripts/claude-dialogs-weekly.mjs --out <dir> [--version X.Y.Z]
//   node scripts/claude-dialogs-weekly.mjs --issue <dir>/result.json
//
// The first form fetches the public Linux package (into a temp folder with an
// npm cache of its own, so nothing of it reaches ~/.npm or a job cache), draws
// every case of scripts/claude-dialog-screens.mjs at 44, 60 and 120 columns, with no
// login and no model, and runs the daemon's own readers on the screens. A run
// that does not read is drawn once more before it counts. It writes the screens
// and result.json to <dir> and exits 0 whatever it found; a version that cannot
// be fetched or started is said as just that.
//
// The second form, in a job of its own, turns result.json into the one issue
// (scripts/lib/claude-dialogs-weekly.mjs). Only it needs a GitHub token: the
// job that runs the downloaded program has none.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { judgeAll, judgeRun, render, report } from './lib/claude-dialogs-weekly.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SIZES = '44x40,60x40,120x40';
const arg = (flag) => { const i = process.argv.indexOf(flag); return i < 0 ? undefined : process.argv[i + 1]; };
const runUrl = () => `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`;

/** The daemon's readers, bundled from source: they are TypeScript, and a test runner would bring Electron along. */
async function loadReaders(dir) {
  const { build } = await import('esbuild');
  const outfile = path.join(dir, 'readers.cjs');
  await build({
    stdin: {
      contents: `export * from './askPicker'; export * from './terminalPromptParse'; export { claudeQuestionsForm } from './askUserQuestion';`,
      resolveDir: path.join(ROOT, 'src', 'daemon', 'approvals'),
      loader: 'ts',
    },
    bundle: true, platform: 'node', format: 'cjs', outfile, logLevel: 'warning',
  });
  return createRequire(import.meta.url)(outfile);
}

/** The version asked for (else the newest), and its program in `dir`. Throws what to say when there is none. */
function fetchClaude(dir, wanted) {
  const npm = (...args) => spawnSync('npm', [...args, '--cache', path.join(dir, 'npm-cache')], { cwd: dir, encoding: 'utf8', timeout: 300_000 });
  const version = wanted || npm('view', '@anthropic-ai/claude-code', 'version').stdout?.trim();
  if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) throw new Error(wanted ? 'that is not a version' : 'npm did not name the newest version');
  const failed = (why) => Object.assign(new Error(why), { version });
  const pack = npm('pack', '--silent', '--ignore-scripts', `@anthropic-ai/claude-code-linux-${process.arch}@${version}`);
  const tarball = fs.readdirSync(dir).find((name) => name.endsWith('.tgz'));
  if (pack.status !== 0 || !tarball) throw failed('its package could not be fetched');
  if (spawnSync('tar', ['xzf', tarball], { cwd: dir }).status !== 0) throw failed('its package could not be unpacked');
  const claude = path.join(dir, 'package', 'claude');
  if (!fs.existsSync(claude)) throw failed('its package holds no program');
  fs.chmodSync(claude, 0o755);
  // Nothing of this job's environment, as in claude-dialog-screens.mjs.
  const said = spawnSync(claude, ['--version'], { encoding: 'utf8', timeout: 60_000, env: { PATH: process.env.PATH, HOME: dir, DISABLE_AUTOUPDATER: '1' } });
  if (said.status !== 0 || !said.stdout.startsWith(version)) throw failed('it does not start');
  return { version, claude };
}

/** Draws `only` (every case without it) and returns the runs, by file name. */
function draw(claude, out, only) {
  fs.mkdirSync(out, { recursive: true });
  // It exits 1 when a run failed; each run's file says which, also when the time is up.
  spawnSync(process.execPath, [
    path.join(ROOT, 'scripts', 'claude-dialog-screens.mjs'), '--claude', claude, '--out', out, '--size', SIZES, ...(only ? ['--only', only.join(',')] : []),
  ], { stdio: 'inherit', timeout: 18 * 60_000 });
  return new Map(fs.readdirSync(out).filter((name) => name.endsWith('.json')).sort()
    .map((name) => [name, JSON.parse(fs.readFileSync(path.join(out, name), 'utf8'))]));
}

async function check(out, wanted) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'claude-dialogs-'));
  try {
    const readers = await loadReaders(dir);
    let claude;
    let version;
    try {
      ({ claude, version } = fetchClaude(dir, wanted));
    } catch (err) {
      return { version: err.version ?? wanted ?? '', state: 'not-started', reason: err.message, runs: [] };
    }
    const runs = draw(claude, path.join(out, 'screens'));
    // A slow runner can spoil a screen: what was not read is drawn again.
    const again = [...new Set([...runs.values()].filter((run) => judgeRun(run, readers).state !== 'read').map((run) => run.case))];
    if (again.length > 0 && again.length < new Set([...runs.values()].map((run) => run.case)).size) {
      for (const [name, run] of draw(claude, path.join(out, 'screens-again'), again)) {
        if (judgeRun(runs.get(name), readers).state !== 'read') runs.set(name, run);
      }
    }
    return judgeAll(version, [...runs.values()], readers);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

const gh = (args) => {
  const out = spawnSync('gh', args, { encoding: 'utf8' });
  return { status: out.status ?? 1, stdout: out.stdout ?? '', stderr: out.error?.message ?? out.stderr ?? '' };
};

if (arg('--issue')) {
  const result = JSON.parse(fs.readFileSync(arg('--issue'), 'utf8'));
  console.log(`claude-dialogs-weekly: ${report(gh, { result, url: runUrl(), repo: process.env.GH_REPO })}`);
} else if (arg('--out')) {
  const out = path.resolve(arg('--out'));
  fs.mkdirSync(out, { recursive: true });
  const result = await check(out, arg('--version'));
  fs.writeFileSync(path.join(out, 'result.json'), `${JSON.stringify(result, null, 1)}\n`);
  const text = render(result);
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
  if (process.env.GITHUB_ACTIONS && result.state !== 'read') console.log(`::warning::${text.split('\n')[0]}`);
} else {
  console.error('usage: claude-dialogs-weekly.mjs --out <dir> [--version X.Y.Z] | --issue <result.json>');
  process.exit(2);
}
