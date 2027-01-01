// ─── The files a bot agreed a code task may change ──────────────────────────
//
// A bot may start a task with `files` (shared/fanoutTaskGraph.ts). When main
// pushes that task's branch (main/worktask/agreedFiles.ts) it refuses a branch
// that changed anything else. This is the comparison of names, pure:
//
//   - a plain entry is a file, or a folder with everything under it;
//   - an entry with wildcards is matched for real (`*`, `?`, `[a-z]`, `**`,
//     `{a,b}`): `docs/*.md` is not `docs/a.png`. What it matches may be a
//     folder too, with everything under it. (The fan-out's own overlap check
//     and a nested adopt read only a pattern's fixed folder part, which would
//     let `*.md` stand for the whole repository.) Extended patterns such as
//     `@(a|b)` are not read; a bot's start with one is refused
//     (unreadEntry);
//   - an entry is tried as a literal path first, so `app/[id]/page.tsx` is
//     that file;
//   - names compare case-exactly unless the repository's `core.ignorecase`
//     says its file system does not, and in one Unicode form (NFC).
//
// Two kinds of file go with the work without being listed, because a
// repository's own rules ask for them and parallel tasks may not both list
// them: a lockfile beside a manifest the task changed within its list, and a
// new file in a changelog fragment folder the default branch already has (new
// as the default branch sees it: one the task's own start branch brought in is
// still new there).

import { FANOUT_SCOPE_MAX_ENTRIES, normalizeScopeEntry } from './fanoutTaskGraph';
import type { LedgerDispatch } from './ledger';

/** One changed path of a branch, as `git diff-tree --name-status` gives it. */
export interface ChangedPath { path: string; added: boolean }

/** Root folders that hold one changelog fragment per change. */
export const FRAGMENT_FOLDERS: readonly string[] = ['changelog.d', '.changeset', 'newsfragments'];

/** Lockfile name → the manifest it is generated from. */
const LOCKFILE_MANIFEST: Readonly<Record<string, string>> = {
  'package-lock.json': 'package.json', 'npm-shrinkwrap.json': 'package.json', 'yarn.lock': 'package.json', 'pnpm-lock.yaml': 'package.json',
  'bun.lock': 'package.json', 'bun.lockb': 'package.json', 'Cargo.lock': 'Cargo.toml', 'go.sum': 'go.mod', 'poetry.lock': 'pyproject.toml',
  'uv.lock': 'pyproject.toml', 'Gemfile.lock': 'Gemfile', 'composer.lock': 'composer.json',
};

/** Most patterns one entry's braces may stand for; past it the braces are
 *  read as written. */
const BRACE_MAX = 64;

type Token = '*' | ((c: string) => boolean);

/** `[...]` starting at `chars[at]`: its test and the index past it, or null
 *  when the bracket never closes. */
function charClass(chars: readonly string[], at: number): { test: (c: string) => boolean; next: number } | null {
  let i = at + 1;
  const negated = chars[i] === '!' || chars[i] === '^';
  if (negated) i++;
  const from = i;
  while (i < chars.length && (chars[i] !== ']' || i === from)) i++;
  if (i >= chars.length) return null;
  const set = chars.slice(from, i);
  const test = (c: string): boolean => {
    for (let k = 0; k < set.length; k++) {
      if (set[k + 1] === '-' && k + 2 < set.length) {
        if (c >= set[k] && c <= set[k + 2]) return !negated;
        k += 2;
      } else if (c === set[k]) return !negated;
    }
    return negated;
  };
  return { test, next: i + 1 };
}

function tokensOf(segment: string): Token[] {
  const chars = [...segment];
  const out: Token[] = [];
  for (let i = 0; i < chars.length;) {
    const c = chars[i];
    const cls = c === '[' ? charClass(chars, i) : null;
    if (cls) {
      out.push(cls.test);
      i = cls.next;
      continue;
    }
    out.push(c === '*' ? '*' : c === '?' ? () => true : (x) => x === c);
    i++;
  }
  return out;
}

/** Wildcard match with backtracking to the last star only: at worst
 *  pattern × text, never exponential. */
function starMatch<P, T>(pattern: readonly P[], text: readonly T[], isStar: (p: P) => boolean, one: (p: P, t: T) => boolean): boolean {
  let p = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (t < text.length) {
    if (p < pattern.length && isStar(pattern[p])) {
      star = p++;
      mark = t;
    } else if (p < pattern.length && one(pattern[p], text[t])) {
      p++;
      t++;
    } else if (star >= 0) {
      p = star + 1;
      t = ++mark;
    } else {
      return false;
    }
  }
  while (p < pattern.length && isStar(pattern[p])) p++;
  return p === pattern.length;
}

/** `{a,b}` written out (nested ones too), or the pattern as it is when that
 *  gives more than BRACE_MAX. */
function expandBraces(pattern: string): string[] {
  const done: string[] = [];
  const todo = [pattern];
  while (todo.length > 0) {
    const s = todo.pop() as string;
    // The first innermost group: nothing it holds is a group itself.
    const m = /\{([^{}]*,[^{}]*)\}/.exec(s);
    if (!m) done.push(s);
    else for (const alt of m[1].split(',')) todo.push(s.slice(0, m.index) + alt + s.slice(m.index + m[0].length));
    if (done.length + todo.length > BRACE_MAX) return [pattern];
  }
  return done;
}

/** Why the push could not read an entry the way it was meant, or null. */
export function unreadEntry(entry: string): string | null {
  if (/[@+!*?]\(/.test(entry)) return `${shownPath(entry)} uses an extended pattern; write it with braces, like src/{api,ui}`;
  // Left as it is although it holds a group.
  if (/\{[^{}]*,[^{}]*\}/.test(entry) && expandBraces(entry)[0] === entry) return `the braces in ${shownPath(entry)} stand for more than ${BRACE_MAX} patterns`;
  return null;
}

/** A test for one normalized entry. */
function entryTest(entry: string): (file: string) => boolean {
  if (entry === '.' || entry === '**') return () => true;
  const literal = (file: string): boolean => file === entry || file.startsWith(`${entry}/`);
  if (!/[*?[{]/.test(entry)) return literal;
  const patterns = expandBraces(entry).map((p) => p.split('/').filter(Boolean).map((seg) => (seg === '**' ? seg : { text: seg, tokens: tokensOf(seg) })));
  return (file) => {
    if (literal(file)) return true;
    const segs = file.split('/').map((text) => ({ text, chars: [...text] }));
    return patterns.some((pattern) => {
      // A match of the path, or of a folder above it.
      for (let n = 1; n <= segs.length; n++) {
        if (starMatch(pattern, segs.slice(0, n), (p) => p === '**',
          (p, s) => p !== '**' && (p.text === s.text || starMatch(p.tokens, s.chars, (t) => t === '*', (t, c) => t !== '*' && t(c))))) return true;
      }
      return false;
    });
  };
}

/** The changed paths outside `agreed`, lockfiles of agreed manifests left out. */
export function pathsOutsideAgreed(agreed: readonly string[], changed: readonly ChangedPath[], ignoreCase: boolean): ChangedPath[] {
  const form = (s: string): string => (ignoreCase ? s.normalize('NFC').toLowerCase() : s.normalize('NFC'));
  // An entry that cannot be read admits nothing.
  const tests = agreed.flatMap((raw) => {
    const n = normalizeScopeEntry(raw);
    return 'error' in n ? [] : [entryTest(form(n.scope))];
  });
  const inside = new Set(changed.filter((c) => tests.some((t) => t(form(c.path)))).map((c) => c.path));
  return changed.filter(({ path }) => {
    if (inside.has(path)) return false;
    const cut = path.lastIndexOf('/') + 1;
    const name = path.slice(cut);
    return !Object.hasOwn(LOCKFILE_MANIFEST, name) || !inside.has(path.slice(0, cut) + LOCKFILE_MANIFEST[name]);
  });
}

/** The fragment folder a new file sits directly in, or null. */
export function fragmentFolderOf(c: ChangedPath): string | null {
  if (!c.added) return null;
  const cut = c.path.lastIndexOf('/');
  const folder = c.path.slice(0, Math.max(0, cut));
  return FRAGMENT_FOLDERS.includes(folder) ? folder : null;
}

/** `diff-tree -z --name-status --no-renames` output → its paths. */
export function parseNameStatusZ(stdout: string): ChangedPath[] {
  const parts = stdout.split('\0');
  const out: ChangedPath[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) out.push({ path: parts[i + 1], added: parts[i] === 'A' });
  return out;
}

/** A path from the worker's repository as one short printable word. */
export function shownPath(p: string): string {
  const cut = p.length > 160 ? `${p.slice(0, 157)}...` : p;
  // eslint-disable-next-line no-control-regex
  return /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069]/.test(cut) ? JSON.stringify(cut).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`) : cut;
}

/** How a list is read, in examples: what the worker is told (taskGraphNote)
 *  and what the push does are held to the same ones by a test. */
export const AGREED_FILES_EXAMPLES: readonly { entry: string; covers: readonly string[]; not: readonly string[] }[] = [
  { entry: 'src/app', covers: ['src/app/a.ts', 'src/app/ui/b.ts'], not: ['src/app2/a.ts'] },
  { entry: 'docs/*.md', covers: ['docs/a.md'], not: ['docs/img/a.md', 'docs/a.png'] },
  { entry: 'src/**/*.css', covers: ['src/a.css', 'src/ui/b.css'], not: ['src/a.ts'] },
];

/** The examples as the worker's prompt gives them. */
export const AGREED_FILES_READING = `How such a list is read: ${AGREED_FILES_EXAMPLES
  .map((e) => `\`${e.entry}\` covers ${e.covers.join(' and ')}, not ${e.not.join(' or ')}`).join('; ')}. `
  + 'A folder an entry names or matches is covered with everything in it, and a renamed file counts under both names.';

/** Added for a task whose push is held to its list. */
export const AGREED_FILES_PUSH_NOTE = ' wmux pushes your branch only while it changes nothing else; a lockfile beside a manifest you changed, and a new changelog fragment, need no entry.';

/** Every path a task may change: its agreed list and what was added since.
 *  Empty: the task was given no list. */
export function allowedFilesOf(d: Pick<LedgerDispatch, 'files' | 'filesAdded'> | undefined): string[] {
  if (!d?.files?.length) return [];
  return [...new Set([...d.files, ...(d.filesAdded ?? []).flatMap((a) => a.files)])];
}

/** Whether only the owner's yes to a message lets it add files: they read the
 *  list on a card. A row rebuilt from the task's stamp does not say, so it
 *  counts as read. */
export function ownerReadFiles(d: Pick<LedgerDispatch, 'filesShown' | 'reconciled'> | undefined): boolean {
  return d?.filesShown === true || d?.reconciled === true;
}

/** What `files` add to the task's list, or why it cannot hold them. Pure. */
export function filesToAdd(d: Pick<LedgerDispatch, 'files' | 'filesAdded'>, files: readonly string[]): string[] | { error: string } {
  const had = allowedFilesOf(d);
  const fresh = files.filter((f) => !had.includes(f));
  return fresh.length > 0 && had.length + fresh.length > FANOUT_SCOPE_MAX_ENTRIES ? { error: `a task's list holds at most ${FANOUT_SCOPE_MAX_ENTRIES} entries; name a folder instead` } : fresh;
}

/** The line a bot's message to its worker adds files with. */
export const ADD_FILES_PREFIX = 'add files: ';

/** Names no repository has: an entry that covers one covers any. */
const ANY_NAME: readonly string[] = ['zqxj', 'zqxj.zqxj', 'zqxj/zqxj', '.zqxj/zqxj.zqxj'];

/** Split on the commas outside braces. */
function splitPaths(s: string): string[] {
  const out = [''];
  let depth = 0;
  for (const c of s) {
    if (c === '{') depth++;
    else if (c === '}') depth--;
    if (c === ',' && depth <= 0) out.push('');
    else out[out.length - 1] += c;
  }
  return out.map((p) => p.trim());
}

/** The paths a message adds with its `add files: a, b` line: null when it has
 *  no such line, `error` when it has one that is not exactly that. */
export function parseAddFiles(text: string): { files: string[] } | { error: string } | null {
  const said = text.split(/\r?\n/).filter((l) => /add files?[ \t]{0,8}:/i.test(l));
  if (said.length === 0) return null;
  if (said.length > 1) return { error: 'the message has more than one such line' };
  const line = said[0];
  if (!line.startsWith(ADD_FILES_PREFIX)) return { error: 'it has to be a line of its own that starts with "add files: "' };
  const files: string[] = [];
  for (const raw of splitPaths(line.slice(ADD_FILES_PREFIX.length))) {
    if (/[\s`'"<>]|\p{C}/u.test(raw)) return { error: `${shownPath(raw)} is not a plain path; separate paths with commas, with no quotes or spaces in them` };
    // A comma inside `[a,b]` was read as one between paths.
    if (/\[[^\]]*$|^[^[]*\]/.test(raw)) return { error: `the brackets in ${shownPath(raw)} do not close; write {a,b} for a choice` };
    const n = normalizeScopeEntry(raw);
    if ('error' in n) return n;
    const unread = unreadEntry(n.scope);
    if (unread) return { error: unread };
    const covers = entryTest(n.scope);
    if (ANY_NAME.some(covers)) return { error: `${shownPath(n.scope)} covers the whole repository` };
    if (!files.includes(n.scope)) files.push(n.scope);
  }
  if (files.length > FANOUT_SCOPE_MAX_ENTRIES) return { error: `it names more than ${FANOUT_SCOPE_MAX_ENTRIES} paths` };
  return { files };
}
