// What rows/load.mjs needs and what can be tried alone, without wmux: large
// repositories, a `git` that writes down every start and end, and long lines
// that were slow to read (throwaway, Linux).
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const GIT = '/usr/bin/git';

// ---- the wrapper

/**
 * A `git` that logs and then runs the real one. Files in `dir`:
 *   git.log        S <time> <pid> <parent> <folder> <arguments> / E <time> <pid> <exit code>
 *   hold-add       seconds that every `git worktree add` waits before it starts
 *   hold-status    the same for the status wmux reads for a badge
 *   trace-<pid>    git's own account (trace2) of that `git worktree add`
 * bash, for a clock without a process of its own.
 */
export const wrapper = (dir) => `#!/bin/bash
# wmux changelog rows: load.mjs
D='${dir}'
a="$*"; a=\${a//[$'\\n\\t\\r']/ }
t=$EPOCHREALTIME
printf 'S\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "\${t/,/.}" $$ $PPID "$PWD" "$a" >> "$D/git.log"
s=''
case " $a " in
  *' worktree add '*) export GIT_TRACE2_EVENT="$D/trace-$$"; [ -s "$D/hold-add" ] && read -r s < "$D/hold-add" ;;
  *' status --porcelain=v2 '*) [ -s "$D/hold-status" ] && read -r s < "$D/hold-status" ;;
esac
[ -n "$s" ] && sleep "$s"
${GIT} "$@"
c=$?
t=$EPOCHREALTIME
printf 'E\\t%s\\t%s\\t%s\\n' "\${t/,/.}" $$ $c >> "$D/git.log"
exit $c
`;

/** The wrapper's log, read on from where it was. Times in ms; `e` is null while it runs (or was killed). */
export class GitLog {
  runs = [];
  #open = new Map();
  #at = 0;
  #rest = '';
  constructor(file) { this.file = file; }
  read() {
    let fd;
    try { fd = fs.openSync(this.file, 'r'); } catch { return this.runs; }
    try {
      const buf = Buffer.alloc(1 << 20);
      for (let n; (n = fs.readSync(fd, buf, 0, buf.length, this.#at)) > 0; this.#at += n) this.#rest += buf.toString('latin1', 0, n);
    } finally { fs.closeSync(fd); }
    const lines = this.#rest.split('\n');
    this.#rest = lines.pop();
    for (const l of lines) {
      const [mark, time, pid, a, cwd, args] = l.split('\t');
      const t = Number(time) * 1000;
      if (mark === 'S') { const r = { s: t, e: null, pid: +pid, ppid: +a, cwd, args, code: null }; this.runs.push(r); this.#open.set(r.pid, r); }
      if (mark === 'E') { const r = this.#open.get(+pid); if (r) { r.e = t; r.code = +a; this.#open.delete(+pid); } }
    }
    return this.runs;
  }
}
/** The reads for a badge. */
export const isBadge = (r) => / status --porcelain=v2 | diff HEAD --shortstat/.test(` ${r.args} `);
/** All that wmux surely runs by itself: badges, and the files two worktrees both change. */
export const isOwn = (r) => isBadge(r) || / status --porcelain=v1 | merge-tree /.test(` ${r.args} `);
/** The largest number that ran at one time. */
export function peak(runs) {
  const steps = runs.flatMap((r) => [[r.s, 1], [r.e ?? r.s, -1]]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let now = 0; let most = 0;
  for (const [, d] of steps) { now += d; most = Math.max(most, now); }
  return most;
}
/** How many writers a `git worktree add` started, by git's own account; 0 when it wrote the files itself. */
export function writers(dir, run) {
  try { return fs.readFileSync(path.join(dir, `trace-${run.pid}`), 'utf8').split('\n').filter((l) => /"child_start"/.test(l) && /checkout--worker/.test(l)).length; } catch { return null; }
}

// ---- large repositories

/** A bare repository with one commit of `files` small files on main. */
export function makeBare(git, dir, files, env) {
  const parts = [`commit refs/heads/main\ncommitter Test <test@example.invalid> 1700000000 +0000\ndata 5\nfiles\n`];
  for (let n = 0; n < files; n++) {
    const text = `// file ${n}\n`.repeat(12 + (n % 9));
    parts.push(`M 100644 inline ${fileName(n)}\ndata ${text.length}\n${text}\n`);
  }
  return git(path.dirname(dir), 'init', '-q', '--bare', '-b', 'main', dir).then(() => new Promise((resolve, reject) => {
    const child = execFile(GIT, ['fast-import', '--quiet'], { cwd: dir, env, timeout: 120_000 }, (err, _so, se) => (err ? reject(new Error(`fast-import: ${se || err.message}`)) : resolve()));
    child.stdin.on('error', () => {});
    child.stdin.end(parts.join(''));
  }));
}
export const fileName = (n) => `src/m${Math.floor(n / 100) % 20}/d${Math.floor(n / 100)}/f${n % 100}.ts`;

/** Every file of the commit is there with its own content, by git's checksums and not by its index. */
export async function whole(git, dir) {
  const tree = (await git(dir, 'ls-tree', '-r', '-z', 'HEAD')).split('\0').filter(Boolean).map((l) => /^\d+ blob ([0-9a-f]+)\t(.*)$/s.exec(l)).filter(Boolean);
  const names = new Set();
  const bad = [];
  for (const [, oid, name] of tree) {
    names.add(name);
    let text;
    try { text = fs.readFileSync(path.join(dir, name)); } catch { bad.push(`${name} is missing`); continue; }
    if (crypto.createHash('sha1').update(`blob ${text.length}\0`).update(text).digest('hex') !== oid) bad.push(`${name} differs`);
  }
  const extra = fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((d) => !d.isDirectory()).map((d) => path.relative(dir, path.join(d.parentPath ?? d.path, d.name))).filter((n) => n !== '.git' && !n.startsWith('.git/') && !names.has(n));
  return { files: tree.length, bad, extra };
}

// ---- long lines

/** Longest part of a line that wmux keeps to read (AgentDetector MAX_BUFFER). */
const KEPT = 16 * 1024;
/** The part that is slow, short enough to be kept whole with what follows the line. */
const SLOW = 15_000;
const run = (head, one, end) => head + one.repeat(SLOW - head.length - end.length) + end;
/**
 * Lines that begin as an agent's own row does and then go on with what the old
 * pattern could divide in many ways. `was`: the pattern as it was in 4.20.0
 * (screenRules/identity.ts and spinner.ts before #4077). `times`: how often it
 * read one line: a banner is looked for in the line as printed and in its text.
 */
export const SLOW_LINES = [
  { name: 'aider banner', part: run('aider v1.1.', '1', '!'), was: /^aider v\d+\.\d+\.\d+(?:[\w.+-]*)?$/i, times: 2 },
  { name: 'Antigravity banner', part: run('Antigravity CLI 1.1.', '1', '!'), was: /^Antigravity\s*CLI\s+\d+\.\d+\.\d+(?:[\w.+-]*)?$/, times: 2 },
  { name: 'Qwen banner', part: run('>_ Qwen Code (v1.1.', '1', '!'), was: /^>_\s*Qwen\s*Code\s*\(v\d+\.\d+\.\d+[\w.+-]*\)$/, times: 2 },
  // Read only in a pane that is Qwen's.
  { name: 'Qwen status row', part: run('⠸ (1s ', '·', ' esc to cancel'), was: /(?<=\(\d+[smh]\b[^()]*)·\s*esc\s*to\s*cancel\)$/, times: 1, qwen: true },
];
/** The whole line, `size` characters. wmux keeps its last 16384: that cut falls into the spaces, which it does not count. */
export function longLine({ part }, size = 1 << 20) {
  const gap = ' '.repeat(KEPT - SLOW + 200);
  return 'output without a break '.repeat(Math.ceil(size / 23)).slice(0, size - gap.length - part.length) + gap + part;
}
/** What reading each line cost with the old pattern, on this machine, in ms. */
export const oldCost = () => SLOW_LINES.map(({ name, part, was, times }) => { was.test(part.slice(0, 500)); const t = performance.now(); was.test(part); return { name, ms: Math.round((performance.now() - t) * times) }; });
