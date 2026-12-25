// J2 — diff:read / diff:applyHunks main 핸들러 (스펙 §2·§3)
//
// diff:read: 태스크 worktree cwd에서 워킹트리 대조 diff를 읽어 파싱·numstat·
//   untracked 합성·타겟 스냅샷을 동봉해 반환(§2).
// diff:applyHunks: 스냅샷 드리프트 게이트 → dirty 거부 → per-hunk 프로브 →
//   선택 hunk 단일 패치 all-or-nothing apply(§3). 타겟 repo 단위 뮤텍스.
//   A source integrity gate runs between the drift gate and the dirty gate:
//   the selection is pinned to the read it was made against by per-file
//   fingerprint, so an adoption can only ever apply the diff the user saw
//   (plans/apply-hunks-toctou-design.md).
import { ipcMain } from 'electron';
import { readFile, lstat, realpath } from 'node:fs/promises';
import { createReadStream, existsSync } from 'node:fs';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { join, isAbsolute, normalize, dirname, parse } from 'node:path';
import { IPC } from '../../../shared/constants';
import { getExecEnv } from '../../../shared/execEnv';
import { wrapHandler } from '../wrapHandler';
import { getTaskLedger } from '../../deck/taskLedgerHost';
import { getFanOutGuards, isNestedFanoutTask } from '../../worktask/fanoutGuards';
import { git, type GitResult } from '../../git/git';
import { execInPaneFolder, readFilesInPaneFolder } from '../../metadata/paneFolderExec';
import { networkRepoRefusal } from '../../pty/networkRepo';
import { localSpelling, resolveAccessiblePath } from './fs.handler';
import { scanRepos } from '../../git/scanRepos';
import { metaDirForWorktree } from '../../worktask/TaskWorktreeManager';
import { WORKTASK_META_FILENAME } from '../../../shared/workTask';
import { defaultNestedParentPorts, resolveNestedParent, type ListedTask, type NestedParent, type NestedParentPorts } from '../../worktask/nestedParent';
import { withWorktreeLocks } from '../../worktask/worktreeLocks';
import { adoptCommitMessage } from '../../worktask/TaskAdoptService';
import { filesOutsideScope } from '../../../shared/fanoutTaskGraph';
import { scanDiff, spawnGitLines } from '../../git/secretScan';
import { secretGuardEnabled } from '../../git/secretGuardSetting';
import { describeScanFailure, describeSecretFindings } from '../../../shared/secretGuard';
import {
  parseUnifiedDiff,
  reassemblePatch,
  synthesizeNewFileDiff,
  fileFingerprintInput,
  DIFF_TOTAL_CAP_BYTES,
  DIFF_FILE_CAP_BYTES,
  type DiffFile,
  type DiffReadFile,
  type DiffReadResult,
  type DiffReadError,
  type DiffSummaryResult,
  type DiffStatusResult,
  type DiffNumstat,
  type DiffTargetSnapshot,
  type DiffApplyRequest,
  type DiffApplyResult,
  type HunkProbe,
  type SelectionRef,
} from '../../../shared/diffParse';

// git 실행 헬퍼는 main/git/git.ts로 승격 추출됨(동작 무변경) — worktree
// 핸들러와 공유. throw 대신 stdout/stderr/code 반환 계약은 그대로다.

// 타겟 repo 단위 직렬 큐(§3 R15 — J1 per-repo 뮤텍스 패턴 재사용).
// key = 타겟 repo 경로. J1 TaskWorktreeManager.withRepoLock과 동형이나
// 그 인스턴스는 FanOutService 내부라 additive 원칙상 동일 패턴을 복제.
const repoChains = new Map<string, Promise<unknown>>();
function withRepoLock<T>(repoKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = repoChains.get(repoKey) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  repoChains.set(
    repoKey,
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  return run;
}

// 워크트리 cwd → 본 repo 경로. 실패 시 null.
// F9: 취약한 문자열 조작 폴백(`.git` 접미 정규식 제거)을 폐기하고 git에 직접 물어본다.
//   common-dir(`<repo>/.git`)의 상위 디렉토리에서 `rev-parse --show-toplevel`을
//   실행하면 본 repo 루트를 정확히 얻는다(worktree cwd에서 직접 --show-toplevel은
//   worktree 자신을 반환하므로 타겟=본 repo 계약과 어긋난다 — 상위에서 실행).
async function resolveTargetRepo(worktreePath: string): Promise<string | null> {
  const r = await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], worktreePath);
  if (r.code !== 0) return null;
  const commonDir = r.stdout.trim();
  if (!commonDir) return null;
  // common-dir의 상위(`<repo>/.git` → `<repo>`)를 work tree로 삼아 toplevel을 도출.
  const top = await git(['-C', dirname(commonDir), 'rev-parse', '--show-toplevel'], worktreePath);
  if (top.code !== 0 || !top.stdout.trim()) return null;
  return localSpelling(top.stdout.trim(), worktreePath);
}

// `git status --porcelain -z`의 NUL 구획 출력을 레코드 단위로 파싱한다(F1 — quotepath).
//   - 각 레코드: "XY <space>path\0". core.quotepath=false + -z로 공백·한글·따옴표
//     파일명도 원문 그대로(따옴표·8진 이스케이프 없음).
//   - rename/copy(X 또는 Y가 'R'/'C')는 "XY newpath\0oldpath\0" — 뒤따르는 NUL
//     필드가 oldpath라 한 레코드가 2필드를 소비한다. status/xy는 newpath 기준.
interface StatusEntry {
  readonly xy: string; // 2자 상태 코드(예: " M", "??", "R ").
  readonly path: string; // newpath(표시·매칭 대상).
  readonly origPath: string | null; // rename/copy의 oldpath. 그 외 null.
}
function parsePorcelainZ(raw: string): StatusEntry[] {
  const fields = raw.split('\0');
  const out: StatusEntry[] = [];
  let i = 0;
  while (i < fields.length) {
    const rec = fields[i];
    i += 1;
    // 마지막 NUL 뒤의 빈 꼬리 원소는 건너뜀.
    if (rec.length < 4) continue;
    const xy = rec.slice(0, 2);
    const path = rec.slice(3); // "XY " 이후.
    // rename/copy는 다음 필드가 oldpath.
    const isRenameCopy = xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C';
    let origPath: string | null = null;
    if (isRenameCopy && i < fields.length) {
      origPath = fields[i];
      i += 1;
    }
    out.push({ xy, path, origPath });
  }
  return out;
}

// 타겟 스냅샷 수집(§2 드리프트 게이트 재료).
// `shown`: for a diff that is only shown, read as the counts beside a pane are.
async function collectSnapshot(targetRepoPath: string, shown = false): Promise<DiffTargetSnapshot> {
  const [head, branch, status] = await Promise.all([
    git(['rev-parse', 'HEAD'], targetRepoPath),
    git(['rev-parse', '--abbrev-ref', 'HEAD'], targetRepoPath),
    // F1: -z + quotepath=false로 특수문자 파일명을 원문 파싱. rename은 newpath만.
    shown
      ? readFiles(['status', '--porcelain', '-z', '--ignore-submodules=dirty'], targetRepoPath, true)
      : git(['-c', 'core.quotepath=false', 'status', '--porcelain', '-z'], targetRepoPath),
  ]);
  const dirty: string[] = [];
  for (const e of parsePorcelainZ(status.stdout)) {
    // rename/copy는 newpath(e.path)를 dirty 대상으로. dirty 게이트는 채택 타겟
    // 경로 집합과 매칭되므로 표시 경로 기준.
    dirty.push(e.path);
  }
  return {
    targetRepoPath,
    targetBranch: branch.stdout.trim(),
    targetHeadOid: head.stdout.trim(),
    targetDirtyFiles: dirty,
  };
}

// numstat 파싱(파일 트리 표시용). binary는 "-\t-\tpath".
function parseNumstat(raw: string): DiffNumstat[] {
  const out: DiffNumstat[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const [a, d, ...rest] = parts;
    const path = rest.join('\t');
    out.push({
      path,
      additions: a === '-' ? null : Number.parseInt(a, 10),
      deletions: d === '-' ? null : Number.parseInt(d, 10),
    });
  }
  return out;
}

// Adoption fingerprint of a parsed file entry. Hashing lives here rather than in
// shared/ so the renderer bundle stays free of node:crypto — the renderer only
// ever echoes the digest back, never computes one.
function fileDigest(file: DiffFile): string {
  return createHash('sha256').update(fileFingerprintInput(file), 'utf8').digest('hex');
}

// git의 잘 알려진 empty tree 오브젝트 — 첫 커밋 전(HEAD 없음) repo의 diff base.
const EMPTY_TREE_OID = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

// Diff algorithm, pinned on the argv instead of left to git's default (Myers)
// or to a `diff.algorithm` in the user's config. An explicit flag outranks
// config, so every reader of this panel sees the same hunks.
//
// Agent-authored diffs are movement-heavy — blocks relocated, helpers hoisted,
// imports reordered. Myers matches the shortest edit script, which on that
// shape tends to anchor on incidental repeated lines (`}`, blank lines) and
// split one logical move into several interleaved hunks. Histogram scores
// candidate anchors by rarity, so it lands on the distinctive lines and emits
// the same change as fewer, more readable hunks — which is what the reviewer
// checkboxes and adopts, one hunk at a time.
//
// Applied to the patch and to `--numstat` together so the file tree's +/-
// counts describe the same diff the panel renders.
const DIFF_ALGORITHM = '--histogram';

// T3 — the commit a fan-out task branched from, from its task.json stamp (the
// meta dir sits beside the worktree). Undefined for tasks that fell back to
// the owner's HEAD, for stamps written before T3, and for non-task worktrees.
async function readTaskBaseOid(worktreePath: string): Promise<string | undefined> {
  try {
    const raw = await readFile(join(metaDirForWorktree(worktreePath), WORKTASK_META_FILENAME), 'utf8');
    const oid = (JSON.parse(raw) as { baseOid?: unknown }).baseOid;
    return typeof oid === 'string' && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(oid) ? oid : undefined;
  } catch {
    return undefined;
  }
}

/** The task id a task worktree's meta stamp names, or null (#3021). Read from
 *  the stamp main wrote, never from the renderer. */
async function readTaskOfWorktree(worktreePath: string): Promise<{ taskId: string; title: string } | 'unreadable' | null> {
  let raw: string;
  try {
    raw = await readFile(join(metaDirForWorktree(worktreePath), WORKTASK_META_FILENAME), 'utf8');
  } catch (err) {
    // No stamp: not a fan-out task. Any other read error is not "no stamp".
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? null : 'unreadable';
  }
  try {
    const stamp = JSON.parse(raw) as { taskId?: unknown; title?: unknown };
    if (typeof stamp.taskId !== 'string' || stamp.taskId.length === 0) return 'unreadable';
    return { taskId: stamp.taskId, title: typeof stamp.title === 'string' ? stamp.title : '' };
  } catch {
    return 'unreadable';
  }
}

/** Where a nested task's diff lands (#3021): its parent task's worktree. */
export interface DiffNestedDeps {
  ports: NestedParentPorts;
  /** The daemon's task list for an owner workspace. */
  listTasks: (ownerWorkspaceId: string) => Promise<{ tasks: ListedTask[] } | { code: string; message: string }>;
}
let nestedDeps: DiffNestedDeps = {
  ports: defaultNestedParentPorts,
  listTasks: async () => ({ code: 'UNAVAILABLE', message: 'the daemon is not connected, so the task this one lands on cannot be read' }),
};
/** Tests only. */
export function setDiffNestedDepsForTests(deps: Partial<DiffNestedDeps> | null): void {
  nestedDeps = { ports: defaultNestedParentPorts, listTasks: nestedDeps.listTasks, ...deps };
}

type NestedTarget = NestedParent & { childTaskId: string; childTitle: string };
type DiffTarget = { path: string; nested?: NestedTarget } | { refusal: string } | null;

/**
 * The repository a task worktree's diff is read against and applied to. For a
 * task that another fan-out task started, once tasks may nest, that is the
 * parent task's worktree (null-safe: an unreadable lineage, a missing parent
 * or an unreachable daemon is a refusal, never the main checkout). For every
 * other worktree, the main checkout as before.
 */
async function resolveDiffTarget(worktreePath: string, readOnly: boolean): Promise<DiffTarget> {
  const plain = async (): Promise<DiffTarget> => {
    const p = await resolveTargetRepo(worktreePath);
    return p ? { path: p } : null;
  };
  const { ports, listTasks } = nestedDeps;
  if (!ports.enabled()) return plain();
  const stamp = await readTaskOfWorktree(worktreePath);
  if (!stamp) return plain();
  if (stamp === 'unreadable') {
    return { refusal: "This task's record in its worktree could not be read, so it is not known which branch its changes belong on." };
  }
  const { taskId } = stamp;
  let row;
  try {
    row = ports.rowOf(taskId);
  } catch (err) {
    return { refusal: `The task record could not be read (${(err as Error).message}).` };
  }
  // Only a fan-out writes the stamp, so a stamped task without a record is
  // not known to be a top-level one: refuse rather than guess the main checkout.
  if (!row) return { refusal: `Task '${taskId}' has no task record, so it is not known which branch its changes belong on.` };
  const found = await resolveNestedParent(ports, { parentWorkspaceId: row.ownerWorkspaceId, childTaskId: taskId, action: 'apply', listTasks, readOnly });
  if (found === null) return plain();
  if ('code' in found) return { refusal: capitalize(found.message) };
  return { path: found.parentWorktreePath, nested: { ...found, childTaskId: taskId, childTitle: stamp.title } };
}

/**
 * A nested task forked from its parent's HEAD (the stamp's base). If the
 * parent's branch no longer contains that commit (it was reset or rewritten),
 * the merge base falls back past commits the parent dropped and would offer
 * them as this task's change, so the diff is refused, as the adopt refuses.
 */
async function nestedForkRefusal(worktreePath: string, parentRepo: string): Promise<string | null> {
  const base = await readTaskBaseOid(worktreePath);
  if (!base) return null;
  const contained = await readCommits(['merge-base', '--is-ancestor', base, 'HEAD'], parentRepo);
  return contained.code === 0
    ? null
    : "The branch of the task that started this one no longer contains the commit this task started from (it was reset or rewritten), so its diff cannot be told apart from that task's own changes. Rebase this task onto that branch first.";
}

function capitalize(s: string): string {
  return s.length > 0 ? s[0].toUpperCase() + s.slice(1) + (s.endsWith('.') ? '' : '.') : s;
}

// The base a task's diff is measured against (diff:read task mode and
// diff:summary share it, so the row's counts describe the panel's diff).
async function taskMergeBase(worktreePath: string, targetRepoPath: string, targetHeadOid: string, nested = false): Promise<string> {
  // targetHeadOid 미지정 시 타겟 repo의 현 HEAD를 사용(렌더러가 미리 알 필요 없음).
  let headOid = targetHeadOid;
  if (!headOid) {
    const h = await git(['rev-parse', 'HEAD'], targetRepoPath);
    headOid = h.code === 0 ? h.stdout.trim() : '';
  }
  // T3: a task that branched from origin's default branch is compared against
  // that commit, not the owner's HEAD — a local main behind origin (or a
  // feature-branch checkout) would otherwise show every upstream commit in
  // between as the worker's change, and as an adoptable hunk.
  // A nested task (#3021) is measured from what it shares with its parent
  // task's HEAD, so the parent's own commits never show as its change.
  const baseOid = nested ? undefined : await readTaskBaseOid(worktreePath);
  // mergeBase = merge-base HEAD {targetHeadOid} — 단일 출처(§2 G8).
  const mb = await readCommits(['merge-base', 'HEAD', baseOid ?? headOid], worktreePath);
  return mb.code === 0 && mb.stdout.trim() ? mb.stdout.trim() : (baseOid ?? headOid);
}

/** Lines in a file (a final line without a newline counts) and whether it is
 *  binary (a NUL byte anywhere). Streamed, so a large file costs no memory. */
function countFileLines(path: string): Promise<{ lines: number; binary: boolean }> {
  return new Promise((resolve, reject) => {
    let lines = 0;
    let size = 0;
    let last = -1;
    let binary = false;
    const stream = createReadStream(path);
    stream.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      if (buf.length === 0) return;
      size += buf.length;
      if (buf.includes(0)) { binary = true; stream.destroy(); resolve({ lines: 0, binary: true }); return; }
      for (let i = 0; i < buf.length; i++) if (buf[i] === 10) lines += 1;
      last = buf[buf.length - 1];
    });
    stream.on('error', reject);
    stream.on('close', () => {
      if (binary) return;
      resolve({ lines: size > 0 && last !== 10 ? lines + 1 : lines, binary: false });
    });
  });
}

/**
 * diff:status — whether a worktree has uncommitted changes, for the Git page's
 * Worktrees tab: one `git status --porcelain` and a count of its entries. No
 * file is read and nothing is diffed, so a worktree full of large untracked
 * files costs the same as a clean one. Untracked files are asked for
 * explicitly: with the user's `status.showUntrackedFiles=no` a worktree
 * holding only new files would read as clean. `normal`, not `all`: a new
 * folder counts once and is not walked file by file.
 */
export async function readUncommittedCount(worktreePath: string): Promise<DiffStatusResult | DiffReadError> {
  const status = await readFiles(['status', '--porcelain', '--untracked-files=normal', '-z', '--ignore-submodules=dirty'], worktreePath);
  if (status.code !== 0) {
    return { ok: false, error: `git status failed: ${status.stderr.slice(0, 200)}`, code: 'status-fail' };
  }
  const files = parsePorcelainZ(status.stdout).length;
  if (files > 0) return { ok: true, files };
  // Not known to be clean where submodules are checked out.
  const modules = (await git(['rev-parse', '--git-path', 'modules'], worktreePath)).stdout.trim();
  const submodules = !modules || existsSync(isAbsolute(modules) ? modules : join(worktreePath, modules));
  return { ok: true, files, ...(submodules ? { submodules } : {}) };
}

/**
 * git() for counts and diffs that are only shown: read as the ones beside a
 * pane are (paneFolderExec.ts). `requested` for a folder the person asked for.
 */
async function readFiles(args: string[], cwd: string, requested = false, read = readFilesInPaneFolder): Promise<GitResult> {
  try {
    const { stdout } = await read('git', ['-c', 'core.fsmonitor=false', '-c', 'core.quotepath=false', ...args], { cwd, requested, timeout: 30_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024, env: getExecEnv() });
    return { stdout, stderr: '', code: 0 };
  } catch (err) {
    return { stdout: '', stderr: (err as { stderr?: string }).stderr || String(err), code: 1 };
  }
}
/** The same for the commit a diff is measured from: no file is read, nothing fetched. */
const readCommits = (args: string[], cwd: string): Promise<GitResult> => readFiles(args, cwd, true, execInPaneFolder);

/**
 * `git diff --numstat` against `base`. With the index left as it is, git also
 * lists a binary file that only got a new date: kept are those that `entries`
 * (git status) has or that were committed since `base`.
 */
async function readNumstat(cwd: string, base: string, entries: readonly StatusEntry[], requested = false): Promise<GitResult & { rows: DiffNumstat[] }> {
  const num = await readFiles(['diff', DIFF_ALGORITHM, '--numstat', '--ignore-submodules=dirty', base], cwd, requested);
  let rows = parseNumstat(num.stdout);
  if (rows.some((r) => r.additions === null)) {
    const committed = await readFiles(['diff', DIFF_ALGORITHM, '--numstat', base, 'HEAD'], cwd, requested);
    const changed = new Set([...entries, ...parseNumstat(committed.stdout)].map((e) => e.path));
    // A rename is listed as `old => new`, and a name with a quote mark in quotes.
    if (committed.code === 0) rows = rows.filter((r) => r.additions !== null || changed.has(r.path) || r.path.includes(' => ') || r.path.startsWith('"'));
  }
  return { ...num, rows };
}

/**
 * diff:summary — the counts for Fleet's Ready to review row. No patch text
 * and no size cap: `git diff --numstat` against the task merge base for
 * committed + tracked changes, plus each untracked file counted by streaming
 * it. When `knownStateKey` equals the worktree's current state key the counts
 * are skipped — a redraw or a re-render asks again for free.
 */
export async function readDiffSummary(worktreePath: string, knownStateKey: string): Promise<DiffSummaryResult | DiffReadError> {
  // First: a folder that is not read ends here.
  const status = await readFiles(['status', '--porcelain', '-uall', '-z', '--ignore-submodules=dirty'], worktreePath);
  if (status.code !== 0) {
    return { ok: false, error: `git status failed: ${status.stderr.slice(0, 200)}`, code: 'status-fail' };
  }
  const [target, head] = await Promise.all([resolveDiffTarget(worktreePath, true), git(['rev-parse', 'HEAD'], worktreePath)]);
  if (target && 'refusal' in target) return { ok: false, error: target.refusal, code: 'no-repo' };
  const targetRepoPath = target?.path;
  if (!targetRepoPath) {
    return { ok: false, error: 'Could not find the target repository — the task worktree may be damaged or removed.', code: 'no-repo' };
  }
  if (target?.nested) {
    const fork = await nestedForkRefusal(worktreePath, targetRepoPath);
    if (fork) return { ok: false, error: fork, code: 'no-repo' };
  }
  const entries = parsePorcelainZ(status.stdout);
  // State key: HEAD + status + each changed path's size/mtime (a second edit
  // to an already-modified file leaves the status line as it was).
  const hash = createHash('sha256').update(head.stdout.trim()).update('\0').update(status.stdout);
  // A nested task is measured against its parent's HEAD, which moves without
  // this worktree changing (#3021).
  if (target?.nested) {
    const parentHead = await git(['rev-parse', 'HEAD'], targetRepoPath);
    hash.update(`\0parent:${parentHead.stdout.trim()}`);
  }
  const stats = await Promise.all(entries.map((e) => lstat(join(worktreePath, e.path)).catch(() => null)));
  entries.forEach((e, i) => {
    const st = stats[i];
    hash.update(`\0${e.path}\0${st ? `${st.size}:${st.mtimeMs}` : 'x'}`);
  });
  const stateKey = hash.digest('hex');
  if (knownStateKey && knownStateKey === stateKey) return { ok: true, stateKey, unchanged: true };

  const mergeBase = await taskMergeBase(worktreePath, targetRepoPath, '', !!target?.nested);
  const num = await readNumstat(worktreePath, mergeBase, entries);
  if (num.code !== 0) {
    return { ok: false, error: `git diff --numstat failed: ${num.stderr.slice(0, 200)}`, code: 'numstat-fail' };
  }
  let files = 0;
  let additions = 0;
  let deletions = 0;
  let binary = 0;
  for (const n of num.rows) {
    files += 1;
    if (n.additions === null || n.deletions === null) binary += 1;
    additions += n.additions ?? 0;
    deletions += n.deletions ?? 0;
  }
  let untracked = 0;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.xy !== '??') continue;
    untracked += 1;
    files += 1;
    const st = stats[i];
    if (!st || !st.isFile()) { binary += 1; continue; }
    try {
      const counted = await countFileLines(join(worktreePath, e.path));
      if (counted.binary) binary += 1;
      else additions += counted.lines;
    } catch {
      binary += 1;
    }
  }
  return { ok: true, stateKey, files, additions, deletions, untracked, binary };
}

// diff:read 구현.
//
// mode:
//  - 'task'(기본): J2 태스크 산출물 diff. worktree를 본 repo로 매핑
//    (resolveTargetRepo)한 뒤 merge-base 대조 — 태스크 브랜치의 산출물을
//    본 repo 기준으로 채택하기 위한 의미.
//  - 'workspace': 워크스페이스 diff. cwd repo/worktree 자신의 미커밋 변경만
//    (`git diff HEAD` + untracked). 본 repo로 매핑하지 않는다 — 그러면 linked
//    worktree의 브랜치 커밋 전체가 diff로 새어 나온다(Codex P2). 첫 커밋 전
//    repo는 HEAD가 없으므로 empty-tree 대비로 전 파일을 added로 보여준다.
export async function readDiff(
  worktreePath: string,
  targetHeadOid: string,
  mode: 'task' | 'workspace' | 'since' = 'task',
): Promise<DiffReadResult | DiffReadError> {
  // workspace 모드: 대상 repo = 자기 자신(cwd toplevel). resolveTargetRepo로
  // 본 repo 매핑을 하지 않는다. 'since' reads the same folder, measured from
  // `targetHeadOid` (a commit it had checked out earlier) instead of HEAD.
  const target: DiffTarget =
    mode !== 'task'
      ? await (async () => {
          const r = await git(['rev-parse', '--show-toplevel'], worktreePath);
          const local = r.code === 0 && r.stdout.trim() ? localSpelling(r.stdout.trim(), worktreePath) : null;
          return local ? { path: local } : null;
        })()
      : await resolveDiffTarget(worktreePath, true);
  if (target && 'refusal' in target) return { ok: false, error: target.refusal, code: 'no-repo' };
  const targetRepoPath = target?.path;
  const nestedTarget = target?.nested;
  if (!targetRepoPath) {
    return { ok: false, error: 'Could not find the target repository — the task worktree may be damaged or removed.', code: 'no-repo' };
  }
  if (nestedTarget) {
    const fork = await nestedForkRefusal(worktreePath, targetRepoPath);
    if (fork) return { ok: false, error: fork, code: 'no-repo' };
  }

  // F8: targetHeadOid 인자 가드 — 지정 시 SHA-1 hex(7~40자)만 허용.
  //   빈 문자열(미지정)은 아래에서 타겟 HEAD로 도출하므로 통과. 인자 주입을
  //   merge-base·git 명령에 그대로 넘기기 전에 형식을 명시 검증한다.
  if (targetHeadOid && !/^[0-9a-fA-F]{7,40}$/.test(targetHeadOid)) {
    return { ok: false, error: 'Invalid targetHeadOid — expected a 7 to 40 character hex commit id.', code: 'bad-oid' };
  }

  let mergeBase: string;
  if (mode === 'since') {
    // Committed and uncommitted changes since that commit, while it is still
    // in HEAD's history; after a rebase or reset it is not, and the changes
    // are measured from HEAD as in workspace mode.
    const anc = targetHeadOid ? await git(['merge-base', '--is-ancestor', targetHeadOid, 'HEAD'], targetRepoPath) : null;
    const h = await git(['rev-parse', anc?.code === 0 ? targetHeadOid : 'HEAD'], targetRepoPath);
    mergeBase = h.code === 0 && h.stdout.trim() ? h.stdout.trim() : EMPTY_TREE_OID;
  } else if (mode === 'workspace') {
    // 미커밋만: base = 자기 HEAD. 첫 커밋 전이면 empty-tree(전 파일 added).
    const h = await git(['rev-parse', 'HEAD'], targetRepoPath);
    mergeBase = h.code === 0 && h.stdout.trim() ? h.stdout.trim() : EMPTY_TREE_OID;
  } else {
    mergeBase = await taskMergeBase(worktreePath, targetRepoPath, targetHeadOid, !!nestedTarget);
  }

  // 1-arg 워킹트리 대조(미커밋 포함). untracked 제외 — 별도 합성.
  // The patch has to come from git's own engine, whatever the user configured:
  //  - `diff.external` (difftastic and friends) replaces the output entirely,
  //    so parseUnifiedDiff sees zero files while --numstat below — which never
  //    consults it — still reports counts. The tree would show +/- against a
  //    file with no hunks at all, with nothing saying why.
  //  - textconv is on by default for `git diff` and rewrites the content, so
  //    the diff shown is one that cannot be applied to anything.
  // Both split what the user sees from what would be adopted. --numstat
  // deliberately gets neither flag: measured to be unaffected by both (a
  // line-doubling textconv driver still reports the raw counts).
  // A task's diff is applied as it is shown, so its files are read with every
  // setting of the repository, as git reads them for a commit.
  const shown = mode !== 'task';
  const patch = ['--no-ext-diff', '--no-textconv', DIFF_ALGORITHM];
  const diffRes = shown
    ? await readFiles(['diff', ...patch, '--ignore-submodules=dirty', mergeBase], worktreePath, true)
    : await git(['diff', ...patch, mergeBase], worktreePath);
  if (diffRes.code !== 0) {
    return { ok: false, error: `git diff failed: ${diffRes.stderr.slice(0, 200)}`, code: 'diff-fail' };
  }

  // untracked 수집 → 정식 new-file 헤더 합성(§2 R4).
  // F1: -z + quotepath=false로 특수문자 untracked 파일명을 원문 파싱.
  const utRes = shown
    ? await readFiles(['status', '--porcelain', '-uall', '-z', '--ignore-submodules=dirty'], worktreePath, true)
    : await git(['-c', 'core.quotepath=false', 'status', '--porcelain', '-uall', '-z'], worktreePath);
  const untracked: string[] = [];
  const entries = parsePorcelainZ(utRes.stdout);
  for (const e of entries) {
    if (e.xy === '??') untracked.push(e.path);
  }
  const counted = shown
    ? (await readNumstat(worktreePath, mergeBase, entries, true)).rows
    : parseNumstat((await git(['diff', DIFF_ALGORITHM, '--numstat', mergeBase], worktreePath)).stdout);

  let diffText = diffRes.stdout;
  const truncated: string[] = [];
  const unsupported: string[] = [];
  const extraNumstat: DiffNumstat[] = [];

  for (const rel of untracked) {
    try {
      const full = join(worktreePath, rel);
      // F3: readFile 전 lstat — symlink는 follow하면 repo 밖 파일을 diff에 노출한다.
      // 정규 파일만 합성. symlink·FIFO·소켓·디바이스 등은 채택 불가("unsupported").
      const ls = await lstat(full);
      if (!ls.isFile()) {
        unsupported.push(rel);
        extraNumstat.push({ path: rel, additions: null, deletions: null });
        continue;
      }
      const stat = await readFile(full);
      if (stat.length > DIFF_FILE_CAP_BYTES) {
        truncated.push(rel);
        extraNumstat.push({ path: rel, additions: null, deletions: null });
        continue;
      }
      // 바이너리 휴리스틱: NUL 바이트 존재.
      if (stat.includes(0)) {
        truncated.push(rel);
        extraNumstat.push({ path: rel, additions: null, deletions: null });
        continue;
      }
      const content = stat.toString('utf8');
      diffText += synthesizeNewFileDiff(rel, content);
      const lineCount = content.length === 0 ? 0 : content.replace(/\n$/, '').split('\n').length;
      extraNumstat.push({ path: rel, additions: lineCount, deletions: 0 });
    } catch {
      // 읽기 실패(레이스로 삭제 등) — 조용히 건너뜀.
    }
  }

  // 총량 캡(§2). 초과 시 파싱은 하되 큰 파일은 표시 전용 마킹.
  if (Buffer.byteLength(diffText, 'utf8') > DIFF_TOTAL_CAP_BYTES) {
    return {
      ok: false,
      error: 'The diff is larger than 2 MB, so it cannot be shown or adopted here. Split the work into smaller commits and reopen the diff.',
      code: 'too-large',
    };
  }

  const parsed = parseUnifiedDiff(diffText);
  // 파일당 캡 초과 파일을 truncated로(파싱은 유지하되 안내).
  const files: DiffReadFile[] = [];
  for (const f of parsed.files) {
    const size = f.headerBlock.length + f.hunks.reduce((s, h) => s + h.bodyLines.join('\n').length, 0);
    const isTruncated = size > DIFF_FILE_CAP_BYTES;
    if (isTruncated && !truncated.includes(f.path)) truncated.push(f.path);
    // F7: 캡 초과 파일은 hunkSelectable=false로 강등(applyHunks의 2중 거부와 짝).
    //   표시 diff는 잘리지 않았어도 재직렬화 신뢰 범위를 넘으므로 채택 대상에서 제외.
    const final = isTruncated && f.hunkSelectable ? { ...f, hunkSelectable: false } : f;
    // Fingerprint the entry as it is handed to the renderer — the demotion above
    // is part of what the user saw, so it has to be part of what we pin.
    files.push({ ...final, digest: fileDigest(final) });
  }

  const collected = await collectSnapshot(targetRepoPath, shown);
  // A nested task's diff names the task branch it applies onto (#3021).
  const snapshot = nestedTarget
    ? { ...collected, nestedParent: { title: nestedTarget.parentTitle, branch: nestedTarget.parentBranch } }
    : collected;
  const numstat = [...counted, ...extraNumstat];

  return { ok: true, files, numstat, snapshot, truncated, unsupported };
}

// 패치 내부 경로 검증(§3 R16): a/ b/ 정규화 후 .. 거부·절대경로 거부.
function patchPathsSafe(patch: string): boolean {
  for (const line of patch.split('\n')) {
    let p: string | null = null;
    if (line.startsWith('--- ') || line.startsWith('+++ ')) {
      p = line.slice(4).split('\t')[0];
    } else if (line.startsWith('diff --git ')) {
      // "diff --git a/x b/y" — 두 경로 모두 검사.
      const m = line.match(/^diff --git (\S+) (\S+)$/);
      if (m) {
        for (const raw of [m[1], m[2]]) {
          const s = raw.replace(/^[ab]\//, '');
          if (s !== '/dev/null' && (isAbsolute(s) || normalize(s).startsWith('..'))) return false;
        }
      }
      continue;
    }
    if (p === null) continue;
    if (p === '/dev/null') continue;
    const s = p.replace(/^[ab]\//, '');
    if (isAbsolute(s) || normalize(s).startsWith('..')) return false;
  }
  return true;
}

// diff:applyHunks 구현.
/**
 * A task another fan-out task started (#3021) is not applied from here: its
 * work belongs on the branch of the task that started it, and applying here
 * would write it into the main checkout. null for any other task, or when
 * the task has no ledger row. A lineage store that cannot be read refuses.
 */
export function nestedApplyRefusal(
  taskId: string | undefined,
  rowOf: (taskId: string) => { ownerWorkspaceId: string; dispatch?: { depth?: number } } | null = (id) => getTaskLedger().get(id),
  ownerOf: (workspaceId: string) => string | null = (ws) => getFanOutGuards().fanoutOwnerOf(ws),
): DiffApplyResult | null {
  if (!taskId) return null;
  try {
    if (!isNestedFanoutTask(rowOf(taskId), ownerOf)) return null;
  } catch (err) {
    return { ok: false, error: `Could not check whether this task was started by another task (${(err as Error).message}).`, code: 'apply' };
  }
  return { ok: false, error: 'This task was started by another fan-out task, so its changes are not applied here while fan-out tasks are held to one level.', code: 'apply' };
}

/**
 * A nested apply's commit (#3021), built before the parent's worktree is
 * touched: the parent's HEAD plus the picked patch in a temporary index, so
 * the commit holds exactly the picked hunks (nothing staged or saved there
 * meanwhile), and the secret scan reads the very tree that is committed.
 */
async function prepareNestedCommit(repo: string, patchPath: string, headOid: string, nested: NestedTarget): Promise<{ oid: string } | DiffApplyResult> {
  const dir = await mkdtemp(join(tmpdir(), 'wmux-apply-index-'));
  try {
    const index = join(dir, 'index');
    const run = spawnGitLines(repo, { GIT_INDEX_FILE: index });
    const staged = (await run(['read-tree', headOid], () => undefined)) && (await run(['apply', '--cached', patchPath], () => undefined));
    if (!staged) return { ok: false, error: 'Not applied: the picked hunks could not be laid onto the branch it lands on.', code: 'commit' };
    if (secretGuardEnabled()) {
      const scan = await scanDiff(run, ['--cached']);
      if (!scan.ok) return { ok: false, error: `Not applied: ${describeScanFailure('applied')}`, code: 'secret' };
      if (scan.findings.length) return { ok: false, error: `Not applied: ${describeSecretFindings(scan.findings, 'applied')}`, code: 'secret' };
    }
    const lines: string[] = [];
    const wrote = await run(['write-tree'], (l) => lines.push(l));
    const tree = lines[0]?.trim();
    if (!wrote || !tree) return { ok: false, error: 'Not applied: the commit could not be built.', code: 'commit' };
    const message = adoptCommitMessage(nested.childTaskId, nested.childTitle).replace(/^adopt: /, 'apply: picked changes from ');
    const made = await git(['commit-tree', tree, '-p', headOid, '-m', message], repo);
    const oid = made.stdout.trim();
    if (made.code !== 0 || !oid) return { ok: false, error: `Not applied: the commit could not be built: ${made.stderr.slice(0, 200)}`, code: 'commit' };
    return { oid };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Land a prepared nested commit once its hunks are in the parent's worktree:
 * move the parent's branch from the HEAD that was checked to the commit (a
 * compare-and-swap on the branch named, never "whatever is checked out"), then
 * bring the index of the applied paths up to it. If the branch cannot be
 * moved, the applied hunks are reversed out of the worktree, and a reversal
 * that fails is reported as such.
 */
async function landNestedCommit(repo: string, patchPath: string, paths: readonly string[], oid: string, headOid: string, nested: NestedTarget): Promise<DiffApplyResult> {
  const branchRef = `refs/heads/${nested.parentBranch}`;
  const putBack = async (why: string): Promise<DiffApplyResult> => {
    const reversed = await git(['apply', '-R', patchPath], repo);
    return reversed.code === 0
      ? { ok: false, error: `${why}, so the applied hunks were taken back out. Nothing was committed.`, code: 'commit' }
      : { ok: false, error: `${why}, and the applied hunks could not be taken back out of ${nested.parentTitle}'s worktree (${reversed.stderr.slice(0, 160)}). Nothing was committed; ${paths.join(', ')} there still need to be restored by hand.`, code: 'commit' };
  };
  const on = await git(['symbolic-ref', '-q', 'HEAD'], repo);
  if (on.code !== 0 || on.stdout.trim() !== branchRef) return putBack(`${nested.parentTitle}'s worktree left its task branch ${nested.parentBranch} meanwhile`);
  const moved = await git(['update-ref', branchRef, oid, headOid], repo);
  if (moved.code !== 0) return putBack(`${nested.parentBranch} moved meanwhile`);
  // HEAD now names the commit; its paths are what this index should hold.
  await git(['reset', '-q', '--', ...paths.map((p) => `:(literal)${p}`)], repo);
  return {
    ok: true,
    appliedFiles: paths,
    commit: oid.slice(0, 7),
    committedOnto: { title: nested.parentTitle, branch: nested.parentBranch },
  };
}

async function applyHunks(req: DiffApplyRequest, worktreePath: string): Promise<DiffApplyResult> {
  const target = await resolveDiffTarget(worktreePath, false);
  if (target && 'refusal' in target) return { ok: false, error: target.refusal, code: 'apply' };
  const targetRepoPath = target?.path;
  if (!targetRepoPath) {
    return { ok: false, error: 'Could not find the target repository.', code: 'apply' };
  }
  const nested = target?.nested;
  // A nested apply writes the parent task's worktree, as the agent's adopt
  // does, so both serialize on the same worktree locks (#3021).
  const locked = <T>(fn: () => Promise<T>): Promise<T> =>
    nested ? withWorktreeLocks([targetRepoPath, worktreePath], fn) : withRepoLock(targetRepoPath, fn);

  return locked(async (): Promise<DiffApplyResult> => {
    // A request that waited for the locks: the parent may have been closed
    // (or its folder kept) meanwhile, so it is looked up again.
    if (nested) {
      const again = await resolveDiffTarget(worktreePath, false);
      if (!again || 'refusal' in again || !again.nested || again.path !== targetRepoPath) {
        return { ok: false, error: again && 'refusal' in again ? again.refusal : 'The task this one lands on changed while this waited; reload the diff.', code: 'apply' };
      }
    }
    // ① 드리프트 게이트(§2·§3): 스냅샷의 HEAD/브랜치가 현재와 일치해야 함.
    const cur = await collectSnapshot(targetRepoPath);
    if (
      cur.targetHeadOid !== req.snapshot.targetHeadOid ||
      cur.targetBranch !== req.snapshot.targetBranch
    ) {
      return { ok: false, error: 'The target moved since this diff was read — reload the diff.', code: 'drift' };
    }

    // 선택 파일의 diff를 재계산(태스크 worktree 기준). read와 동일 소스.
    const read = await readDiff(worktreePath, req.snapshot.targetHeadOid);
    if (!read.ok) return { ok: false, error: read.error, code: 'apply' };

    // ①′ Source integrity gate: an adoption may only apply the diff the user
    //     actually saw. The selection was made against a read that happened
    //     before this one, so every entry is matched back to the fresh read by
    //     path *and* by adoption fingerprint, and every hunk index is checked to
    //     still exist. A selected path that vanished or a hunk index that no
    //     longer resolves is a rejection reason, never a silent skip — dropping
    //     either one would apply a subset of what the user ticked. All reasons
    //     are collected so the message can name every one of them, and any
    //     single one rejects the whole request (no partial adoption).
    const freshByPath = new Map<string, DiffReadFile>();
    for (const f of read.files) freshByPath.set(f.path, f);
    //     Two kinds of rejection come out of this loop and they are never mixed:
    //     a request that no diff read could have produced (missing fingerprint,
    //     a path or hunk listed twice, a path with no hunks) is a caller defect
    //     and is reported as 'malformed' — telling the user their review went
    //     stale would be false, and reloading would not fix it. Everything else
    //     is genuine source drift and is reported as 'stale'.
    const staleReasons: string[] = [];
    const malformedReasons: string[] = [];
    // Refused selections are named so the panel can flag them. They are NOT
    // probed here, so nothing is recorded about whether they would apply.
    const staleSelections: SelectionRef[] = [];
    const selMap = new Map<string, readonly number[]>();
    for (const s of req.selections) {
      const idxs = Array.isArray(s.hunkIndices) ? s.hunkIndices : [];
      const flagStale = (): void => {
        for (const i of idxs) staleSelections.push({ path: s.path, hunkIndex: i });
      };
      if (selMap.has(s.path)) {
        malformedReasons.push(`${s.path}: selected twice in one request`);
        continue;
      }
      if (idxs.length === 0) {
        malformedReasons.push(`${s.path}: no hunks selected`);
        continue;
      }
      if (new Set(idxs).size !== idxs.length) {
        malformedReasons.push(`${s.path}: the same hunk is selected twice`);
        continue;
      }
      if (typeof s.digest !== 'string' || s.digest.length === 0) {
        malformedReasons.push(`${s.path}: selection carries no source fingerprint`);
        continue;
      }
      const fresh = freshByPath.get(s.path);
      if (!fresh) {
        staleReasons.push(`${s.path}: no longer in this diff`);
        flagStale();
        continue;
      }
      if (s.digest !== fresh.digest) {
        staleReasons.push(`${s.path}: changed since you reviewed it`);
        flagStale();
        continue;
      }
      const gone = idxs.filter(
        (i) => !Number.isInteger(i) || i < 0 || i >= fresh.hunks.length,
      );
      if (gone.length > 0) {
        staleReasons.push(`${s.path}: hunk ${gone.join(', ')} no longer exists`);
        flagStale();
        continue;
      }
      selMap.set(s.path, idxs);
    }
    // A malformed request is untrustworthy as a whole, so it outranks staleness.
    if (malformedReasons.length > 0) {
      return {
        ok: false,
        error:
          'Adoption rejected — the selection sent with this request is invalid: ' +
          `${malformedReasons.join('; ')}. Close and reopen the diff, then select again.`,
        code: 'malformed',
      };
    }
    if (staleReasons.length > 0) {
      return {
        ok: false,
        error:
          'Adoption rejected — the selection no longer matches the diff you reviewed: ' +
          `${staleReasons.join('; ')}. Reload the diff and reselect.`,
        code: 'stale',
        staleSelections,
      };
    }

    // 선택 파일 매핑 + 채택 가능성 검증.
    const selectedFiles: Array<{ file: DiffFile; hunkIndices: readonly number[] }> = [];
    const truncatedSet = new Set(read.truncated);
    for (const f of read.files) {
      const idxs = selMap.get(f.path);
      if (!idxs) continue;
      // F7 2중 거부: 캡 초과(truncated) 파일은 hunkSelectable=false로도 걸리지만,
      // truncated 집합으로 명시 거부해 재직렬화 신뢰 범위를 넘는 채택을 이중 차단.
      if (truncatedSet.has(f.path)) {
        return {
          ok: false,
          error: `${f.path}: too large to adopt — shown for reading only.`,
          code: 'unsupported',
        };
      }
      if (!f.hunkSelectable) {
        return {
          ok: false,
          error: `${f.path}: renames, binary files and mode changes cannot be adopted.`,
          code: 'unsupported',
        };
      }
      selectedFiles.push({ file: f, hunkIndices: idxs });
    }
    if (selectedFiles.length === 0) {
      return { ok: false, error: 'No hunks selected.', code: 'apply' };
    }

    // #3021 — onto a parent task's branch: the same rules as the agent's adopt.
    if (nested) {
      if (cur.targetBranch !== nested.parentBranch) {
        return { ok: false, error: `${nested.parentTitle}'s worktree is not on its task branch ${nested.parentBranch} (it is on ${cur.targetBranch || 'a detached HEAD'}); switch it back, then apply again.`, code: 'apply' };
      }
      if (cur.targetDirtyFiles.length > 0) {
        return { ok: false, error: `${nested.parentTitle}'s worktree has uncommitted changes; commit them there first, then apply again.`, code: 'dirty' };
      }
      const outside = filesOutsideScope(nested.scope, selectedFiles.map((sf) => sf.file.path));
      if (outside.length > 0) {
        return { ok: false, error: `Not applied: ${outside.slice(0, 5).join(', ')} ${outside.length === 1 ? 'is' : 'are'} outside the scope this task was started with (${nested.scope.join(', ')}).`, code: 'scope' };
      }
    }

    // ② dirty 거부(§3): 대상 파일이 현재 dirty면 거부.
    const dirtySet = new Set(cur.targetDirtyFiles);
    for (const sf of selectedFiles) {
      if (dirtySet.has(sf.file.path)) {
        return {
          ok: false,
          error: `${sf.file.path}: has uncommitted changes in the target — commit or discard them there, then adopt again.`,
          code: 'dirty',
        };
      }
    }

    const patch = reassemblePatch(selectedFiles);
    if (!patchPathsSafe(patch)) {
      return { ok: false, error: 'Patch rejected — it contains a path outside the repository (.. or an absolute path).', code: 'path' };
    }

    // ③ 프로브(§3, F2 재정의): per-hunk 개별 프로브는 UI 힌트 전용이고,
    //    적용 게이트는 "선택 hunk 결합 패치 1회 --check"로 분리한다.
    //    - 개별 --check는 의존 hunk(앞 hunk가 있어야 뒤 hunk가 붙는 경우)를
    //      false-negative로 오판하므로 게이트로 쓰지 않는다.
    //    - alreadyApplied(--reverse --check 성공) hunk는 게이트 전에 명시 실패로
    //      반환한다: 결합 apply가 전체 거부될 때 "이미 적용된 hunk가 원인"임을
    //      은닉하지 않고, 사용자에게 해당 hunk 선택 해제를 유도한다.
    const probes: HunkProbe[] = [];
    const dir = await mkdtemp(join(tmpdir(), 'wmux-diff-'));
    try {
      for (const sf of selectedFiles) {
        for (const idx of sf.hunkIndices) {
          const single = reassemblePatch([{ file: sf.file, hunkIndices: [idx] }]);
          const pPath = join(dir, `probe-${Math.random().toString(36).slice(2)}.diff`);
          await writeFile(pPath, single);
          const check = await git(['apply', '--check', pPath], targetRepoPath);
          const reverse = await git(['apply', '--reverse', '--check', pPath], targetRepoPath);
          probes.push({
            path: sf.file.path,
            hunkIndex: idx,
            applicable: check.code === 0,
            alreadyApplied: reverse.code === 0,
          });
        }
      }

      // alreadyApplied hunk는 게이트 통과 전 명시 실패(선택 해제 유도).
      const already = probes.filter((p) => p.alreadyApplied);
      if (already.length > 0) {
        return {
          ok: false,
          error: 'Some hunks are already applied in the target — deselect them and retry.',
          code: 'probe',
          failedProbes: already,
        };
      }

      // 적용 게이트: 선택 hunk 결합 패치 1회 --check(의존 hunk 통과, all-or-nothing).
      const patchPath = join(dir, 'apply.diff');
      await writeFile(patchPath, patch);
      const gate = await git(['apply', '--check', patchPath], targetRepoPath);
      if (gate.code !== 0) {
        // 결합 --check 실패: 개별 프로브에서 applicable=false인 hunk를 UI 힌트로
        // 동봉(어느 hunk가 문제인지 사용자에게 표시). 힌트가 없으면(전부 개별로는
        // 붙는데 결합에서만 실패) 전체 실패만 보고.
        const notApplicable = probes.filter((p) => !p.applicable);
        return {
          ok: false,
          error: `The selected hunks do not apply together (target unchanged): ${gate.stderr.slice(0, 200)}`,
          code: 'probe',
          failedProbes: notApplicable.length > 0 ? notApplicable : probes,
        };
      }

      let prepared: { oid: string } | null = null;
      if (nested) {
        const made = await prepareNestedCommit(targetRepoPath, patchPath, cur.targetHeadOid, nested);
        if ('ok' in made) return made;
        prepared = made;
        // A pane may have started a turn while this waited for its locks.
        const busy = nested.busyNow();
        if (busy) return { ok: false, error: capitalize(busy), code: 'apply' };
      }

      // ④ 단일 패치 all-or-nothing apply(§3). --unsafe-paths 금지.
      const applied = await git(['apply', patchPath], targetRepoPath);
      if (applied.code !== 0) {
        return {
          ok: false,
          error: `git apply failed (target unchanged): ${applied.stderr.slice(0, 200)}`,
          code: 'apply',
        };
      }
      const appliedFiles = selectedFiles.map((s) => s.file.path);
      // Awaited here: the patch file is removed in `finally`.
      if (nested && prepared) return await landNestedCommit(targetRepoPath, patchPath, appliedFiles, prepared.oid, cur.targetHeadOid, nested);
      return { ok: true, appliedFiles };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
}

export function registerDiffHandlers(opts: { listTasks?: DiffNestedDeps['listTasks'] } = {}): () => void {
  if (opts.listTasks) nestedDeps = { ...nestedDeps, listTasks: opts.listTasks };
  ipcMain.removeHandler(IPC.DIFF_READ);
  ipcMain.handle(
    IPC.DIFF_READ,
    wrapHandler(
      IPC.DIFF_READ,
      async (
        _event: Electron.IpcMainInvokeEvent,
        worktreePath: unknown,
        targetHeadOid: unknown,
        mode: unknown,
      ): Promise<DiffReadResult | DiffReadError> => {
        if (typeof worktreePath !== 'string' || !worktreePath) {
          return { ok: false, error: 'worktreePath is required.', code: 'bad-args' };
        }
        // F2 (#615): confine the renderer path before it reaches `git -C`.
        const safeWt = await resolveAccessiblePath(worktreePath);
        if (!safeWt) return { ok: false, error: 'worktreePath is required.', code: 'bad-args' };
        // targetHeadOid는 선택 — 미지정 시 타겟 repo HEAD로 도출.
        const head = typeof targetHeadOid === 'string' ? targetHeadOid : '';
        // mode 미지정/오값은 'task'(기존 계약). 'workspace'·'since'만 명시 분기.
        return readDiff(safeWt, head, mode === 'workspace' || mode === 'since' ? mode : 'task');
      },
    ),
  );

  ipcMain.removeHandler(IPC.DIFF_SUMMARY);
  ipcMain.handle(
    IPC.DIFF_SUMMARY,
    wrapHandler(
      IPC.DIFF_SUMMARY,
      async (
        _event: Electron.IpcMainInvokeEvent,
        worktreePath: unknown,
        knownStateKey: unknown,
      ): Promise<DiffSummaryResult | DiffReadError> => {
        if (typeof worktreePath !== 'string' || !worktreePath) {
          return { ok: false, error: 'worktreePath is required.', code: 'bad-args' };
        }
        // F2 (#615): confine the renderer path before it reaches `git -C`.
        const safeWt = await resolveAccessiblePath(worktreePath);
        if (!safeWt) return { ok: false, error: 'worktreePath is required.', code: 'bad-args' };
        return readDiffSummary(safeWt, typeof knownStateKey === 'string' ? knownStateKey : '');
      },
    ),
  );

  ipcMain.removeHandler(IPC.DIFF_STATUS);
  ipcMain.handle(
    IPC.DIFF_STATUS,
    wrapHandler(IPC.DIFF_STATUS, async (_event: Electron.IpcMainInvokeEvent, worktreePath: unknown): Promise<DiffStatusResult | DiffReadError> => {
      if (typeof worktreePath !== 'string' || !worktreePath) {
        return { ok: false, error: 'worktreePath is required.', code: 'bad-args' };
      }
      // F2 (#615): confine the renderer path before it reaches `git -C`.
      const safeWt = await resolveAccessiblePath(worktreePath);
      if (!safeWt) return { ok: false, error: 'worktreePath is required.', code: 'bad-args' };
      return readUncommittedCount(safeWt);
    }),
  );

  // 워크스페이스 diff 진입점 — cwd(서브디렉토리 가능)를 자기 worktree toplevel로
  // 정규화한다. diff:read의 worktreePath 계약(untracked 합성이 repo-root 상대경로를
  // join)이 toplevel을 전제하므로, 렌더러는 이 결과를 diffRepoPath로 영속한다.
  // linked worktree cwd면 그 worktree의 toplevel을 반환한다(본 repo 아님 —
  // 이후 diff:read의 resolveTargetRepo가 본 repo 대조를 알아서 수행).
  ipcMain.removeHandler(IPC.DIFF_RESOLVE_REPO);
  ipcMain.handle(
    IPC.DIFF_RESOLVE_REPO,
    wrapHandler(
      IPC.DIFF_RESOLVE_REPO,
      async (
        _event: Electron.IpcMainInvokeEvent,
        cwd: unknown,
        requested: unknown,
      ): Promise<{ ok: true; repoPath: string } | { ok: false; unread?: true }> => {
        if (typeof cwd !== 'string' || !cwd) return { ok: false };
        // F2 (#615): confine the renderer path before it reaches `git -C`.
        const safeCwd = await resolveAccessiblePath(cwd);
        if (!safeCwd) return { ok: false };
        // The file tree asks this by itself whenever the pane changes folder,
        // so a repository at a network address is not read, as for the badge. A
        // bare one, which has no files to show, is none.
        if (requested !== true && await networkRepoRefusal(safeCwd)) return { ok: false, unread: true };
        const r = await git(['-c', 'safe.bareRepository=explicit', 'rev-parse', '--show-toplevel'], safeCwd);
        // git answers a mapped drive's folder as its share: spelled from the drive again.
        const top = r.code === 0 && r.stdout.trim() ? localSpelling(r.stdout.trim(), safeCwd) : null;
        return top ? { ok: true, repoPath: top } : { ok: false };
      },
    ),
  );

  // The repos in a folder's subfolders, for a workspace whose folder is not a
  // repo itself (#2438). Each is its worktree toplevel, as diff:resolveRepo
  // answers it, so the Git page resolves them like any other workspace repo.
  ipcMain.removeHandler(IPC.DIFF_SCAN_REPOS);
  ipcMain.handle(
    IPC.DIFF_SCAN_REPOS,
    wrapHandler(
      IPC.DIFF_SCAN_REPOS,
      async (
        _event: Electron.IpcMainInvokeEvent,
        cwd: unknown,
      ): Promise<{ ok: true; repoPaths: string[] } | { ok: false }> => {
        if (typeof cwd !== 'string' || !cwd) return { ok: false };
        // F2 (#615): confine the renderer path before it is walked.
        const safeCwd = await resolveAccessiblePath(cwd);
        if (!safeCwd) return { ok: false };
        // Home and a drive or filesystem root are where a shell starts, not a
        // workspace of repos: walking them would list every clone on the disk.
        // safeCwd is a real path, so home is compared as its real path too
        // (fs/promises realpath is the native resolver: links, junctions and
        // 8.3 short names resolve to one spelling).
        const fold = (p: string) => (process.platform === 'win32' ? normalize(p).toLowerCase() : normalize(p));
        const home = await realpath(homedir()).catch(() => homedir());
        if (safeCwd === parse(safeCwd).root || fold(safeCwd) === fold(home)) {
          return { ok: true, repoPaths: [] };
        }
        const repoPaths = await scanRepos(
          safeCwd,
          async (dir) => {
            if (await networkRepoRefusal(dir)) return null;
            const r = await git(['rev-parse', '--show-toplevel'], dir);
            return r.code === 0 && r.stdout.trim() ? localSpelling(r.stdout.trim(), dir) : null;
          },
          // Each folder below the root passes the same confinement check
          // before it is read or handed to git.
          resolveAccessiblePath,
        );
        return { ok: true, repoPaths };
      },
    ),
  );

  ipcMain.removeHandler(IPC.DIFF_APPLY_HUNKS);
  ipcMain.handle(
    IPC.DIFF_APPLY_HUNKS,
    wrapHandler(
      IPC.DIFF_APPLY_HUNKS,
      async (
        _event: Electron.IpcMainInvokeEvent,
        req: unknown,
        worktreePath: unknown,
      ): Promise<DiffApplyResult> => {
        if (typeof worktreePath !== 'string' || !worktreePath) {
          return { ok: false, error: 'worktreePath is required.', code: 'apply' };
        }
        // F2 (#615): confine the renderer path before git/file writes touch it.
        const safeWt = await resolveAccessiblePath(worktreePath);
        if (!safeWt) return { ok: false, error: 'worktreePath is required.', code: 'apply' };
        const r = req as DiffApplyRequest;
        if (!r || !r.snapshot || !Array.isArray(r.selections)) {
          return { ok: false, error: 'Malformed applyHunks request.', code: 'apply' };
        }
        // While tasks are held to one level, a nested task is refused; the
        // task is named by main's own stamp first, the request second.
        if (!nestedDeps.ports.enabled()) {
          const stamped = await readTaskOfWorktree(safeWt);
          const nested = nestedApplyRefusal(stamped && stamped !== 'unreadable' ? stamped.taskId : r.taskId);
          if (nested) return nested;
        }
        return applyHunks(r, safeWt);
      },
    ),
  );

  return () => {
    ipcMain.removeHandler(IPC.DIFF_READ);
    ipcMain.removeHandler(IPC.DIFF_SUMMARY);
    ipcMain.removeHandler(IPC.DIFF_STATUS);
    ipcMain.removeHandler(IPC.DIFF_RESOLVE_REPO);
    ipcMain.removeHandler(IPC.DIFF_SCAN_REPOS);
    ipcMain.removeHandler(IPC.DIFF_APPLY_HUNKS);
  };
}
