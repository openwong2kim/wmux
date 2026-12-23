// ─── Hermes install — the version of the install `hermes` runs, read from files ─
//
// Hermes's `--version` runs its update check (hermes_cli/main.py cmd_version →
// _print_version_info(check_updates=True) → banner.py check_for_updates),
// which runs `git fetch` in the install the command resolves to and writes
// `.update_check` in HERMES_HOME. Hermes has no switch that turns that check
// off for `--version`, so wmux never runs it: the version is read from the
// install's `hermes_cli/__init__.py` (`__version__ = "X.Y.Z"`), the module
// Hermes itself reports.
//
// The install is found from the executable `hermes` resolves to:
// - for a small shell launcher, the program each of its `exec` commands runs
//   (the installer's `exec "<install>/venv/bin/hermes" "$@"`, or a forwarder
//   to `<checkout>/.hermes/bin/hermes`), before the launcher itself;
// - followed through symlinks to `<venv>/bin/hermes` (`<venv>\Scripts\…` on
//   Windows): `<venv>/../hermes_cli/__init__.py` (a source checkout installed
//   into its own venv, as the installer does), else the venv's
//   `site-packages/hermes_cli/__init__.py` (a pip, pipx or uv install);
// - the Windows installer's published command `<HERMES_HOME>\bin\hermes.exe`
//   (a native launcher, not text): the install beside it,
//   `<HERMES_HOME>\hermes-agent` (scripts/install.ps1 $HermesHome, $InstallDir,
//   Publish-UserCommand).
// Nothing is run and nothing is written.
//
// wmux's own Hermes bots read more (readHermesInstall): `__version__` is
// computed at run time in the releases wmux supports, so the version comes
// from `<checkout>/install-stamp.json`, which Hermes writes at each install
// and update (hermes_cli/source_stamp.py), and only while it names the commit
// that is checked out.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** At most this much of a launcher or version module is read. */
const LAUNCHER_MAX_BYTES = 8 * 1024;
const VERSION_MAX_BYTES = 256 * 1024;

/** `X.Y.Z` (or `X.Y.Z-<pre>`) from an install's `hermes_cli/__init__.py`
 *  text (`__version__ = "0.22.5"`), or null. Pure. */
export function parseInstallVersion(text: string): string | null {
  const m = /^__version__\s*=\s*["'](\d{1,4})\.(\d{1,4})\.(\d{1,6})(?:-([0-9A-Za-z.]{1,40}))?["']\s*$/m.exec(text);
  return m ? `${Number(m[1])}.${Number(m[2])}.${Number(m[3])}${m[4] ? `-${m[4]}` : ''}` : null;
}

export interface HermesInstallDeps {
  realpath?: (p: string) => string;
  /** A file's text when it is a regular file of at most `max` bytes, else null. */
  readText?: (file: string, max: number) => string | null;
  readdir?: (dir: string) => string[];
  pidAlive?: (pid: number) => boolean;
  now?: () => number;
}

function readText(file: string, max: number): string | null {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > max) return null;
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/** The first word of a POSIX shell command line, as sh reads it (single and
 *  double quotes, backslash escapes), or null. Pure. */
export function shFirstWord(line: string): string | null {
  let i = 0;
  while (i < line.length && /[ \t]/.test(line[i])) i++;
  let word = '';
  let any = false;
  while (i < line.length && !/[ \t\r\n;&|]/.test(line[i])) {
    const c = line[i];
    any = true;
    if (c === "'") {
      const end = line.indexOf("'", i + 1);
      if (end < 0) return null;
      word += line.slice(i + 1, end);
      i = end + 1;
    } else if (c === '"') {
      i++;
      while (i < line.length && line[i] !== '"') {
        if (line[i] === '\\' && i + 1 < line.length && '"\\$`'.includes(line[i + 1])) i++;
        word += line[i];
        i++;
      }
      if (i >= line.length) return null;
      i++;
    } else if (c === '\\' && i + 1 < line.length) {
      word += line[i + 1];
      i += 2;
    } else {
      word += c;
      i++;
    }
  }
  return any && word ? word : null;
}

/** The programs a small shell launcher runs: the first word of each
 *  top-level `exec` command (`exec "<install>/venv/bin/hermes" "$@"`, at the
 *  start of a line, as Hermes's launchers write it). A path the text only
 *  mentions (a comment, an echo, an indented branch) is not one. Pure. */
export function launcherExecTargets(text: string): string[] {
  if (!text.startsWith('#!')) return [];
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!/^exec[ \t]/.test(line)) continue;
    const w = shFirstWord(line.slice(4));
    if (w && path.isAbsolute(w)) out.push(w);
  }
  return out;
}

/** The version modules that may belong to the install `exe` runs, most
 *  likely first: what a launcher execs before the launcher's own place.
 *  Reads only small files and directory names. */
export function hermesVersionFiles(exe: string, deps: HermesInstallDeps = {}): string[] {
  const real = deps.realpath ?? ((p: string) => fs.realpathSync(p));
  const read = deps.readText ?? readText;
  const readdir = deps.readdir ?? ((d: string) => fs.readdirSync(d));
  // A forwarder may exec another launcher (~/.local/bin/hermes →
  // <checkout>/.hermes/bin/hermes): followed a few levels.
  const targets: string[] = [];
  const visit = (t: string, depth: number): void => {
    if (targets.includes(t)) return;
    const text = depth < 3 ? read(t, LAUNCHER_MAX_BYTES) : null;
    for (const next of text === null ? [] : launcherExecTargets(text)) visit(next, depth + 1);
    targets.push(t);
  };
  visit(exe, 0);
  const out: string[] = [];
  const sitePackages = (venv: string): void => {
    for (const lib of ['lib', 'Lib']) {
      const libDir = path.join(venv, lib);
      let names: string[] = [];
      try {
        names = readdir(libDir);
      } catch {
        continue;
      }
      if (names.includes('site-packages')) out.push(path.join(libDir, 'site-packages', 'hermes_cli', '__init__.py'));
      for (const py of names.filter((n) => /^python3(\.\d+)?$/.test(n))) out.push(path.join(libDir, py, 'site-packages', 'hermes_cli', '__init__.py'));
    }
  };
  for (const t of targets) {
    let r = t;
    try {
      r = real(t);
    } catch {
      continue;
    }
    const bin = path.dirname(r);
    if (!/^(bin|scripts)$/i.test(path.basename(bin))) continue;
    // `<venv>/bin/hermes`: the checkout beside the venv, then the venv's
    // packages. Also `<checkout>/.hermes/bin/hermes`, the checkout's own
    // launcher (hermes_cli/_launchers.py), whose parent's parent is the checkout.
    const venv = path.dirname(bin);
    out.push(path.join(path.dirname(venv), 'hermes_cli', '__init__.py'));
    sitePackages(venv);
    // The installer's published command, `<HERMES_HOME>/bin/hermes(.exe)`, a
    // launcher beside the install `<HERMES_HOME>/hermes-agent`
    // (scripts/install.ps1 $HermesHome / $InstallDir and Publish-UserCommand).
    out.push(path.join(venv, 'hermes-agent', 'hermes_cli', '__init__.py'));
    sitePackages(path.join(venv, 'hermes-agent', 'venv'));
  }
  return [...new Set(out)];
}

// ── the install a wmux Hermes bot runs ──────────────────────────────────────

export interface HermesInstall {
  /** The checkout, without links. */
  checkout: string;
  version: string;
  commit: string;
  /** The folder Hermes keeps this checkout's dependencies under, in any home:
   *  `<home>/installs/<key>` (pm/environments.py install_key). */
  key: string;
  /** The home whose `installs/<key>` records the owner's environment. */
  recordHome: string;
}

export type HermesInstallRefusal = 'unreadable' | 'updating' | 'main-branch' | 'desktop-app' | 'install-unclear' | 'linked-path';
export type HermesInstallRead =
  | { ok: true; install: HermesInstall }
  | { ok: false; why: HermesInstallRefusal; message: string; version?: string };

const STAMP_MAX_BYTES = 64 * 1024;
/** A Windows launcher is a loader of up to 180 KB with its script behind it. */
const BIN_LAUNCHER_MAX_BYTES = 1024 * 1024;
const PACKED_REFS_MAX_BYTES = 8 * 1024 * 1024;

/** The commit `checkout` has checked out, from its git files, or null. */
function headCommit(checkout: string, read: (file: string, max: number) => string | null): string | null {
  const git = path.join(checkout, '.git');
  const head = read(path.join(git, 'HEAD'), 4096)?.trim();
  if (!head) return null;
  const sha = (s: string | undefined): string | null => (s && /^[0-9a-f]{40,64}$/.test(s) ? s : null);
  const ref = /^ref: (refs\/[^\0]+)$/.exec(head)?.[1];
  if (!ref || ref.split('/').includes('..')) return sha(head);
  const loose = sha(read(path.join(git, ...ref.split('/')), 4096)?.trim());
  if (loose) return loose;
  const packed = read(path.join(git, 'packed-refs'), PACKED_REFS_MAX_BYTES) ?? '';
  return sha(packed.split('\n').find((l) => l.trimEnd().endsWith(` ${ref}`))?.split(' ')[0]);
}

/** An update that names no end is taken as dead after this long. */
const UPDATE_MAX_MS = 2 * 60 * 60_000;

/** Whether `hermes update` runs now for the install in `home`: its marker
 *  (`<pid>`, `<started at, s>`; hermes_cli/update_lock.py) names a live
 *  process. It moves the checkout first and stamps it last. */
function updateRunning(home: string, read: (file: string, max: number) => string | null, alive: (pid: number) => boolean, now: number): boolean {
  const [pid, started] = (read(path.join(home, '.hermes-update-in-progress'), 4096) ?? '').replace(/^\ufeff/, '').split('\n').map((l) => Number(l.trim() || NaN));
  return Number.isSafeInteger(pid) && pid > 0 && Number.isFinite(started) && now - started * 1000 < UPDATE_MAX_MS && alive(pid);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The Python a checkout launcher runs (hermes_cli/_launchers.py
 *  _launcher_python): `exec <python> -I`, `"<python>" -I` in a .cmd, or the
 *  `#!<python> -I` line inside a Windows .exe. Pure. */
export function launcherPython(text: string): string | null {
  if (text.startsWith('MZ')) return /#!"?([^\0\r\n"]+python[^\0\r\n"]*)"? -I/.exec(text)?.[1] ?? null;
  const m = /^exec[ \t]+(.+?)[ \t]+-I\b/m.exec(text);
  if (m) return shFirstWord(m[1]);
  return /^"([^"\r\n]+)" -I\b/m.exec(text)?.[1] ?? null;
}

/** Whether the folder `dir` is named through a link. Windows spells one
 *  folder in several ways (case, 8.3 names), so there each folder on the way
 *  is asked whether it is a link; elsewhere the real path must read the same. */
export function throughLink(dir: string, deps: { platform?: NodeJS.Platform; real?: (p: string) => string; isLink?: (p: string) => boolean } = {}): boolean {
  try {
    if ((deps.platform ?? process.platform) !== 'win32') return (deps.real ?? ((p: string) => fs.realpathSync.native(p)))(dir) !== dir;
    const isLink = deps.isLink ?? ((p: string) => fs.lstatSync(p).isSymbolicLink());
    for (let p = dir; ; p = path.win32.dirname(p)) {
      if (isLink(p)) return true;
      if (path.win32.dirname(p) === p) return false;
    }
  } catch {
    return true;
  }
}

/** The install `exe` runs, when a wmux Hermes bot can run on it. `home`:
 *  Hermes's default home here. `ownHome`: the bot runs in that home (My
 *  Hermes), on the install in it: the caller checked that `exe` is that one,
 *  and Hermes may rewrite that home's launchers. Never runs anything. */
export function readHermesInstall(exe: string, home: string, deps: HermesInstallDeps = {}, opts: { ownHome?: boolean } = {}): HermesInstallRead {
  const read = deps.readText ?? readText;
  const real = deps.realpath ?? ((p: string) => fs.realpathSync.native(p));
  const modules = opts.ownHome ? [path.join(home, 'hermes-agent', 'hermes_cli', '__init__.py')] : hermesVersionFiles(exe, deps);
  const module = modules.find((f) => read(f, VERSION_MAX_BYTES) !== null);
  if (!module) return { ok: false, why: 'unreadable', message: 'wmux could not find the Hermes install that `hermes` runs.' };
  const checkout = real(path.dirname(path.dirname(module)));
  if ([path.dirname(checkout), home].some((root) => updateRunning(root, read, deps.pidAlive ?? pidAlive, (deps.now ?? Date.now)()))) {
    return { ok: false, why: 'updating', message: `The Hermes in ${checkout} is being updated.` };
  }
  let stamp: Record<string, unknown> | null = null;
  try {
    stamp = JSON.parse(read(path.join(checkout, 'install-stamp.json'), STAMP_MAX_BYTES)?.replace(/^\ufeff/, '') ?? 'null') as Record<string, unknown> | null;
  } catch {
    stamp = null;
  }
  const version = typeof stamp?.baseVersion === 'string' && /^\d{1,4}\.\d{1,4}\.\d{1,6}$/.test(stamp.baseVersion) ? stamp.baseVersion : null;
  const commit = typeof stamp?.commit === 'string' && /^[0-9a-f]{40,64}$/.test(stamp.commit) ? stamp.commit : null;
  if (!stamp || !version || !commit) {
    // Releases before the stamp wrote their version in the module.
    const old = parseInstallVersion(read(module, VERSION_MAX_BYTES) ?? '');
    return { ok: false, why: 'unreadable', message: `The Hermes install in ${checkout} does not say which release it is.`, ...(old ? { version: old } : {}) };
  }
  const refuse = (why: HermesInstallRefusal, message: string): HermesInstallRead => ({ ok: false, why, message, version });
  // Only a checkout Hermes updates by itself builds dependencies for another
  // home (hermes_cli/venv_sync.py prepare_launch); the desktop app's does not.
  // `.git` is a file: a git worktree, which no installer makes.
  if (stamp.updateMechanism === 'self' && read(path.join(checkout, '.git'), 4096) !== null) {
    return refuse('install-unclear', `The Hermes in ${checkout} is a git worktree, not an install.`);
  }
  if (stamp.updateMechanism !== 'self' || read(path.join(checkout, '.git', 'HEAD'), 4096) === null) {
    return refuse('desktop-app', `The Hermes in ${checkout} is not a command-line install.`);
  }
  if (headCommit(checkout, read) !== commit) return refuse('install-unclear', `The Hermes in ${checkout} changed after its last install or update.`);
  if (stamp.distance !== 0) return refuse('main-branch', `The Hermes in ${checkout} is not a release: it is past ${version}.`);
  const key = crypto.createHash('sha256').update(checkout, 'utf8').digest('hex').slice(0, 16);
  // Without its own record of this checkout, Hermes would take wmux's home for
  // the install's owner and rewrite its launchers (pm/environments.py
  // owning_home_root).
  const recordHome = [path.dirname(checkout), home].find((root) => read(path.join(root, 'installs', key, 'facts.json'), VERSION_MAX_BYTES) !== null);
  if (!recordHome) return refuse('install-unclear', `The Hermes in ${checkout} has not finished installing its dependencies.`);
  if (opts.ownHome) return { ok: true, install: { checkout, version, commit, key, recordHome } };
  // Launchers that name their Python through a link are rewritten too: Hermes
  // compares the spelling (_launchers.py _kept_shared_launcher).
  for (const name of ['hermes', 'hermes.exe', 'hermes.cmd']) {
    const text = read(path.join(checkout, '.hermes', 'bin', name), BIN_LAUNCHER_MAX_BYTES);
    if (text === null) continue;
    const dir = path.dirname(launcherPython(text) ?? '');
    if (!path.isAbsolute(dir) || throughLink(dir, { real })) return refuse('linked-path', `The Hermes in ${checkout} was installed through a linked folder.`);
  }
  return { ok: true, install: { checkout, version, commit, key, recordHome } };
}
