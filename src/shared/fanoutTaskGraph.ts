// ─── Fan-out task graph: per-task write scopes + dependencies ───────────────
//
// Two optional per-task fields, both index-aligned with the fan-out's titles:
//
//   files[k]     — the globs task k alone may edit. Two tasks of one fan-out
//                  may not claim overlapping scopes unless one waits for the
//                  other (directly or transitively); that is refused before
//                  anything spawns, since the point of a scope is that no
//                  other worker of the batch writes there.
//   dependsOn[k] — indices of tasks in the same fan-out that must be done
//                  before task k's worktree is created and its agent launched.
//
// Pure and shared: the pipe handler validates before it claims the key, and
// FanOutService validates again because the IPC path can send anything.

import { FANOUT_MAX_TASKS } from './workTask';

/** Bounds on a scope list — a scope is a short claim, not a file manifest. */
export const FANOUT_SCOPE_MAX_ENTRIES = 32;
export const FANOUT_SCOPE_ENTRY_MAX_CHARS = 256;

// Any segment holding pattern syntax ends the fixed prefix. That includes the
// extglob forms (`@(…)`, `+(…)`, `!(…)`, `|`): treating them as literal text
// would compare `@(a|b)` as a directory name and miss the overlap with `a/`.
const GLOB_CHARS = /[*?[\]{}()!+@|]/;
// `..` as a whole path element anywhere, including inside a brace or extglob
// alternative (`{../x,src}/**`).
const PARENT_ELEMENT = /(^|[/{,(|])\.\.($|[/},)|])/;

/** Normalize one scope entry to a repo-relative, `/`-separated pattern.
 *  `.` (or `./`, `**`) means the whole repository. */
export function normalizeScopeEntry(raw: string): { scope: string } | { error: string } {
  const s = raw.trim().replace(/\\/g, '/');
  if (s.length === 0) return { error: 'a scope entry is empty' };
  if (s.length > FANOUT_SCOPE_ENTRY_MAX_CHARS) {
    return { error: `a scope entry exceeds ${FANOUT_SCOPE_ENTRY_MAX_CHARS} characters` };
  }
  if (s.startsWith('/') || /^[A-Za-z]:/.test(s)) {
    return { error: `scope "${raw}" is absolute — use a path relative to the repository root` };
  }
  if (PARENT_ELEMENT.test(s)) return { error: `scope "${raw}" leaves the repository ('..')` };
  const parts = s.split('/').filter((p) => p.length > 0 && p !== '.');
  return { scope: parts.length === 0 ? '.' : parts.join('/') };
}

/** The directory segments before the first segment holding a wildcard. A
 *  literal path is all of its segments (a directory owns its descendants).
 *  Lower-cased: on a case-insensitive filesystem `Src/` and `src/` are one
 *  directory, so the comparison assumes they are. */
function fixedPrefix(scope: string, fold = true): string[] {
  if (scope === '.') return [];
  const out: string[] = [];
  for (const seg of (fold ? scope.toLowerCase() : scope).split('/')) {
    if (GLOB_CHARS.test(seg)) break;
    out.push(seg);
  }
  return out;
}

function isPrefix(a: string[], b: string[]): boolean {
  return a.length <= b.length && a.every((seg, i) => seg === b[i]);
}

/** The directory a parent scope entry owns outright: a literal path, or
 *  `<literal>/**`. null for any other pattern, which covers only itself. */
function ownedDir(scope: string, fold = true): string[] | null {
  const literal = scope.endsWith('/**') ? scope.slice(0, -3) : scope;
  if (literal === '**') return [];
  const prefix = fixedPrefix(literal, fold);
  return prefix.length === (literal === '.' ? 0 : literal.split('/').length) ? prefix : null;
}

/**
 * A nested task's write scope inside its parent's (#3021). Every child entry
 * must lie under a directory a parent entry owns (by path prefix), or equal a
 * parent entry. Entries are normalized first; one that leaves the repository
 * is refused. An empty child scope inherits the parent's, and a parent with
 * no scope (or `.`) allows any child scope. Pure.
 */
export function childScopeWithin(parent: readonly string[], child: readonly string[]): { files: string[] } | { error: string } {
  const norm = (list: readonly string[]): string[] | { error: string } => {
    const out: string[] = [];
    for (const raw of list) {
      const n = normalizeScopeEntry(raw);
      if ('error' in n) return n;
      if (!out.includes(n.scope)) out.push(n.scope);
    }
    return out;
  };
  const p = norm(parent);
  if (!Array.isArray(p)) return p;
  const c = norm(child);
  if (!Array.isArray(c)) return c;
  if (c.length === 0) return { files: p };
  if (p.length === 0) return { files: c };
  const owned = p.map((pe) => ownedDir(pe, false));
  for (const entry of c) {
    // Containment keeps case: on a case-sensitive checkout `SRC` is a sibling
    // of `src`, not inside it (overlap detection stays case-folded).
    const inside = p.some((pe, i) => pe === entry || (owned[i] !== null && isPrefix(owned[i] as string[], fixedPrefix(entry, false))));
    if (!inside) return { error: `scope "${entry}" is outside the calling task's own scope (${p.join(', ')})` };
  }
  return { files: c };
}

/**
 * The changed files a nested task's adopt finds outside its stored scope
 * (#3021). Files are literal repo-relative paths as git names them, never
 * patterns, so `app/[id]/page.tsx` is just a path. A file is inside when it
 * equals an entry or lies under the directory an entry owns, compared
 * case-exactly. A pattern entry admits what lies under its fixed directory
 * part: the scope is cooperative, and the fan-out start already checked it.
 * An empty scope, or one holding `.`, admits everything. Pure.
 */
export function filesOutsideScope(scope: readonly string[], files: readonly string[]): string[] {
  const entries: string[] = [];
  for (const raw of scope) {
    const n = normalizeScopeEntry(raw);
    if ('error' in n) continue;
    entries.push(n.scope);
  }
  // A declared scope none of whose entries can be read is not "no scope":
  // nothing is known to be inside it, so every file is outside.
  if (entries.length === 0) return scope.length === 0 ? [] : [...files];
  if (entries.includes('.') || entries.includes('**')) return [];
  const owned = entries.map((e) => ownedDir(e, false) ?? fixedPrefix(e, false));
  return files.filter((file) => {
    const segs = file.split('/');
    return !entries.some((e, i) => e === file || isPrefix(owned[i], segs));
  });
}

/**
 * Conservative overlap test: two scopes overlap when one fixed prefix is equal
 * to or an ancestor of the other. Real glob intersection is not decided —
 * `src/*.ts` and `src/*.md` count as overlapping — so a false "overlap" is
 * possible and a missed one is not.
 */
export function scopesOverlap(a: string, b: string): boolean {
  const pa = fixedPrefix(a);
  const pb = fixedPrefix(b);
  return isPrefix(pa, pb) || isPrefix(pb, pa);
}

export interface FanoutTaskGraph {
  /** Normalized scopes per task ([] = no scope declared). */
  files: string[][];
  /** Deduplicated dependency indices per task ([] = none). */
  dependsOn: number[][];
}

/**
 * Validate both fields against a task count. Absent fields validate as empty.
 * Errors name the task by its 0-based index — the same index the caller used.
 */
export function validateFanoutTaskGraph(
  rawFiles: unknown,
  rawDependsOn: unknown,
  taskCount: number,
): FanoutTaskGraph | { error: string } {
  const files: string[][] = Array.from({ length: taskCount }, () => []);
  const dependsOn: number[][] = Array.from({ length: taskCount }, () => []);

  // Dependencies first: an ordered pair of tasks may share a scope, so the
  // overlap check below needs the order.
  if (rawDependsOn !== undefined) {
    if (!Array.isArray(rawDependsOn)) return { error: 'dependsOn must be an array (one index list per task)' };
    if (rawDependsOn.length > taskCount) {
      return { error: `dependsOn has ${rawDependsOn.length} entries but there are ${taskCount} tasks` };
    }
    for (const [k, list] of rawDependsOn.entries()) {
      if (list === undefined || list === null) continue;
      if (!Array.isArray(list) || list.length > FANOUT_MAX_TASKS) {
        return { error: `dependsOn[${k}] must be an array of task indices` };
      }
      const seen = new Set<number>();
      for (const d of list) {
        if (typeof d !== 'number' || !Number.isInteger(d) || d < 0 || d >= taskCount) {
          return { error: `dependsOn[${k}] has ${JSON.stringify(d)}, not a task index in 0..${taskCount - 1}` };
        }
        if (d === k) return { error: `dependsOn[${k}] names the task itself` };
        seen.add(d);
      }
      dependsOn[k] = [...seen].sort((a, b) => a - b);
    }
    // Cycle check: depth-first, a node met again while still on the stack.
    const state = new Array<0 | 1 | 2>(taskCount).fill(0);
    const visit = (k: number): number | null => {
      if (state[k] === 1) return k;
      if (state[k] === 2) return null;
      state[k] = 1;
      for (const d of dependsOn[k]) {
        const hit = visit(d);
        if (hit !== null) return hit;
      }
      state[k] = 2;
      return null;
    };
    for (let k = 0; k < taskCount; k++) {
      const hit = visit(k);
      if (hit !== null) return { error: `dependsOn has a cycle through task ${hit}` };
    }
  }

  if (rawFiles !== undefined) {
    // Given at all → given for every task. A missing or empty entry would be a
    // task with no scope running beside scoped ones, which is exactly the
    // unguarded writer a scope exists to rule out.
    if (!Array.isArray(rawFiles) || rawFiles.length !== taskCount) {
      return { error: `files must have one non-empty glob list per task (${taskCount}); use ["."] for a task that may edit anything` };
    }
    for (const [k, list] of rawFiles.entries()) {
      if (!Array.isArray(list) || list.length === 0) {
        return { error: `files[${k}] must be a non-empty array of globs; use ["."] for a task that may edit anything` };
      }
      if (list.length > FANOUT_SCOPE_MAX_ENTRIES) {
        return { error: `files[${k}] has more than ${FANOUT_SCOPE_MAX_ENTRIES} entries` };
      }
      const seen = new Set<string>();
      for (const entry of list) {
        if (typeof entry !== 'string') return { error: `files[${k}] must contain only strings` };
        const n = normalizeScopeEntry(entry);
        if ('error' in n) return { error: `files[${k}]: ${n.error}` };
        seen.add(n.scope);
      }
      files[k] = [...seen];
    }
    const before = ancestors(dependsOn);
    for (let i = 0; i < taskCount; i++) {
      for (let j = i + 1; j < taskCount; j++) {
        // One runs strictly after the other: they never write at the same time.
        if (before[i].has(j) || before[j].has(i)) continue;
        for (const a of files[i]) {
          const b = files[j].find((s) => scopesOverlap(a, s));
          if (b !== undefined) {
            return {
              error:
                `files[${i}] "${a}" overlaps files[${j}] "${b}" — two tasks of one fan-out that may run at the same time cannot share a write scope ` +
                '(scopes are compared by their fixed directory prefix; narrow them, or make one task depend on the other)',
            };
          }
        }
      }
    }
  }

  return { files, dependsOn };
}

/** For each task, every task it transitively waits for. Acyclic input. */
function ancestors(dependsOn: number[][]): Set<number>[] {
  const memo: (Set<number> | undefined)[] = new Array(dependsOn.length);
  const of = (k: number): Set<number> => {
    const hit = memo[k];
    if (hit) return hit;
    const out = new Set<number>();
    for (const d of dependsOn[k]) {
      out.add(d);
      for (const x of of(d)) out.add(x);
    }
    memo[k] = out;
    return out;
  };
  return dependsOn.map((_, k) => of(k));
}

/** True when any task declares a scope or a dependency. */
export function hasTaskGraph(g: FanoutTaskGraph): boolean {
  return g.files.some((f) => f.length > 0) || g.dependsOn.some((d) => d.length > 0);
}
