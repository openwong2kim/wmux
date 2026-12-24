// J2 diff:read / diff:applyHunks 핸들러 테스트 (스펙 §2·§3·§6)
//
// 실제 git worktree를 만들어 read → applyHunks 전 경로를 검증한다.
// 커버: 워킹트리 대조(미커밋 포함)·untracked 합성·타겟 스냅샷·드리프트 거부·
// dirty 거부·per-hunk 프로브·경로 검증·all-or-nothing apply.
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  writeFileSync,
  rmSync,
  readFileSync,
  mkdirSync,
  symlinkSync,
  realpathSync,
  appendFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { copyDirSync } from '../../../../test-utils/copyDirSync';
import { disableGitMaintenance } from '../../../../test-utils/gitFixture';

// electron ipcMain을 캡처해 핸들러를 직접 호출한다.
const captured = new Map<string, (...args: unknown[]) => unknown>();
vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => {
      captured.set(channel, fn);
    }),
    removeHandler: vi.fn((channel: string) => captured.delete(channel)),
  },
}));

// Record every git invocation while still running the real thing — the adoption
// is all-or-nothing because it hands git one patch, and that is only observable
// in the argv (a per-file loop passes a combined --check just the same).
const gitCalls = vi.hoisted(() => ({ argv: [] as string[][] }));
vi.mock('../../../git/git', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../git/git')>();
  return {
    ...actual,
    git: (args: string[], cwd: string) => {
      gitCalls.argv.push(args);
      return actual.git(args, cwd);
    },
  };
});

// wrapHandler는 함수를 그대로 감싸므로 실제 구현을 통과시킨다.
import { registerDiffHandlers } from '../diff.handler';
import { IPC } from '../../../../shared/constants';
import { parseUnifiedDiff, type DiffApplyRequest } from '../../../../shared/diffParse';

function g(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

// Every case here builds a real repo plus a linked worktree and drives git
// through it. On GitHub's Windows runner that I/O does not reliably finish
// inside vitest's 5s default, so a correct test fails for being slow. Raise it
// once for the file rather than decorating each describe: the cost of the
// larger budget is only paid by a test that is genuinely stuck.
vi.setConfig({ testTimeout: 30_000 });

/**
 * Remove a scenario's temp tree. Windows keeps the linked worktree's handles
 * open for a beat after the last git call returns — and Defender may still be
 * reading it — so a bare rmSync races the release and throws EBUSY out of
 * afterEach. That fails the run and masks whatever the test was actually
 * reporting. rmSync already retries exactly the EBUSY/EPERM/ENOTEMPTY family,
 * so this is a parameter rather than a hand-rolled backoff loop.
 */
function removeScenarioTree(base: string): void {
  rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

// A selection only adopts if it carries the adoption fingerprint of the file
// entry it was picked from, so build selections from the read they were made
// against — exactly like the renderer does.
type ReadLike = { files: Array<{ path: string; digest?: string }> };
function pick(
  r: ReadLike,
  path: string,
  hunkIndices: number[],
): DiffApplyRequest['selections'][number] {
  return { path, hunkIndices, digest: r.files.find((f) => f.path === path)?.digest ?? '' };
}

// 태스크 worktree 시나리오를 구성한다: 본 repo + linked worktree.
// worktree에 미커밋 변경 2파일 + untracked 1파일.
// Each git spawn costs 100 ms+ on the Windows runner, so every fixture repo is
// committed once (beforeAll) and each test gets a byte copy of it. A template
// is always a plain repo: a linked worktree records absolute paths on both
// sides, so it is added to the copy instead. The copied index carries the
// template's stat data, so it is refreshed once — otherwise git reads every
// tracked file as modified.
const IDENTITY_CONFIG = '[user]\n\temail = t@t\n\tname = t\n';
const NO_AUTOCRLF_CONFIG = '[core]\n\tautocrlf = false\n';

function makeTemplateDir(): string {
  return mkdtempSync(join(tmpdir(), 'wmux-diffh-tpl-'));
}

// init + config (written to .git/config directly) + one base commit of `files`.
function initTemplateRepo(repo: string, config: string, files: Record<string, string>): void {
  mkdirSync(repo, { recursive: true });
  g(repo, ['init', '-q', '-b', 'main']);
  disableGitMaintenance(repo);
  appendFileSync(join(repo, '.git', 'config'), config);
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(repo, rel, '..'), { recursive: true });
    writeFileSync(join(repo, rel), content);
  }
  g(repo, ['add', '-A']);
  g(repo, ['commit', '-q', '-m', 'base']);
}

function copyRepo(templateRepo: string, repo: string): void {
  copyDirSync(templateRepo, repo);
  g(repo, ['update-index', '-q', '--refresh']);
}

// Shared makeScenario template: a.txt + b.txt committed on main.
let scenarioTemplateBase: string;
let scenarioTemplateRepo: string;
let scenarioTemplateOid: string;
beforeAll(() => {
  scenarioTemplateBase = makeTemplateDir();
  scenarioTemplateRepo = join(scenarioTemplateBase, 'repo');
  initTemplateRepo(scenarioTemplateRepo, IDENTITY_CONFIG + NO_AUTOCRLF_CONFIG, {
    'a.txt': 'a1\na2\na3\na4\na5\n',
    'b.txt': 'b1\nb2\nb3\n',
  });
  scenarioTemplateOid = g(scenarioTemplateRepo, ['rev-parse', 'HEAD']).trim();
});
afterAll(() => removeScenarioTree(scenarioTemplateBase));

function makeScenario(): {
  repoRoot: string;
  worktreePath: string;
  targetHeadOid: string;
  cleanup: () => void;
} {
  const base = mkdtempSync(join(tmpdir(), 'wmux-diffh-'));
  const repoRoot = join(base, 'repo');
  copyRepo(scenarioTemplateRepo, repoRoot);
  const targetHeadOid = scenarioTemplateOid;

  // linked worktree 생성(태스크 브랜치).
  const worktreePath = join(base, 'wt');
  g(repoRoot, ['worktree', 'add', '-q', '-b', 'wtask/x', worktreePath, 'HEAD']);

  // 미커밋 변경: a.txt 수정, b.txt 수정, c.txt untracked 신규.
  writeFileSync(join(worktreePath, 'a.txt'), 'a1\nCHANGED2\na3\na4\na5\n');
  writeFileSync(join(worktreePath, 'b.txt'), 'b1\nBCHANGED\nb3\n');
  writeFileSync(join(worktreePath, 'c.txt'), 'new1\nnew2\n');

  return {
    repoRoot,
    worktreePath,
    targetHeadOid,
    cleanup: () => removeScenarioTree(base),
  };
}

// #1274: every suite in this file builds temp git repos and shells out to the real
// `git` binary (init/commit/worktree/diff/apply) per test, so runtime tracks
// process-spawn cost rather than code speed — and the numbers below are not
// comparable to each other, so state the conditions. Run alone and serially on
// macOS the whole file is ~35 s (cold) / ~11 s (warm) and the slowest single
// test is ~2.4 s cold. On windows-latest `validate`, where the file shares the
// runner with parallel vitest workers and Git-for-Windows process spawn costs
// an order of magnitude more, ONE test measured 10.2 s and blew vitest's 5 s
// per-test default — on a PR that never touched this code. The budget is sized
// for that CI-parallel worst case, not for the local serial figure.
const GIT_PROCESS_TIMEOUT_MS = 30_000;

describe('diff:read — 워킹트리 대조·untracked 합성·스냅샷', { timeout: GIT_PROCESS_TIMEOUT_MS }, () => {
  let scn: ReturnType<typeof makeScenario>;
  beforeEach(() => {
    captured.clear();
    registerDiffHandlers();
    scn = makeScenario();
  });
  afterEach(() => scn.cleanup());

  it('a diff to apply holds what a commit would, with the content filter of the repository', async () => {
    g(scn.repoRoot, ['config', 'filter.tidy.clean', 'sed -e /^out:/d']);
    writeFileSync(join(scn.repoRoot, '.git', 'info', 'attributes'), '*.txt filter=tidy\n');
    appendFileSync(join(scn.worktreePath, 'a.txt'), 'out: 1\n');
    const read = async (mode?: string) => (await captured.get(IPC.DIFF_READ)!({}, scn.worktreePath, scn.targetHeadOid, mode)) as ReadLike & {
      files: Array<{ hunks: Array<{ lines: string[] }> }>; numstat: Array<{ path: string; additions: number }>; snapshot: DiffApplyRequest['snapshot'];
    };
    const task = await read();
    expect(task.numstat.find((r) => r.path === 'a.txt')?.additions).toBe(1);
    expect(JSON.stringify(task.files)).not.toContain('out: 1');
    const applied = await captured.get(IPC.DIFF_APPLY_HUNKS)!({}, { snapshot: task.snapshot, selections: [pick(task, 'a.txt', [0])] }, scn.worktreePath);
    expect(applied).toMatchObject({ ok: true });
    expect(readFileSync(join(scn.repoRoot, 'a.txt'), 'utf8')).toBe('a1\nCHANGED2\na3\na4\na5\n');
    // One to look at counts like the badge beside the pane.
    expect((await read('workspace')).numstat.find((r) => r.path === 'a.txt')?.additions).toBe(2);
  });

  it('a diff to apply is measured from the common commit whatever the repository sets up', async () => {
    writeFileSync(join(scn.repoRoot, 'later.txt'), 'later\n');
    g(scn.repoRoot, ['add', 'later.txt']);
    g(scn.repoRoot, ['commit', '-q', '-m', 'later on main']);
    // A setting no `-c` can take back: such a repository has no counts.
    g(scn.repoRoot, ['config', 'lfs.extension.case.clean', 'cat']);
    const read = async (mode?: string) => (await captured.get(IPC.DIFF_READ)!({}, scn.worktreePath, '', mode)) as { ok: boolean; numstat?: Array<{ path: string }> };
    expect((await read('workspace')).ok).toBe(false);
    expect((await read()).numstat?.map((r) => r.path).sort()).toEqual(['a.txt', 'b.txt', 'c.txt']);
  });

  it('미커밋 3파일(수정2+untracked1)을 파일 트리·numstat로 반환', async () => {
    const read = captured.get(IPC.DIFF_READ)!;
    const res = (await read({}, scn.worktreePath, scn.targetHeadOid)) as {
      ok: boolean;
      files: Array<{ path: string; kind: string; hunkSelectable: boolean }>;
      numstat: Array<{ path: string }>;
      snapshot: { targetBranch: string; targetHeadOid: string; targetDirtyFiles: string[] };
    };
    expect(res.ok).toBe(true);
    const paths = res.files.map((f) => f.path).sort();
    expect(paths).toEqual(['a.txt', 'b.txt', 'c.txt']);
    // untracked c.txt는 add 분류.
    const c = res.files.find((f) => f.path === 'c.txt')!;
    expect(c.kind).toBe('add');
    expect(c.hunkSelectable).toBe(true);
    // 스냅샷: 타겟(본 repo)의 HEAD·브랜치.
    expect(res.snapshot.targetHeadOid).toBe(scn.targetHeadOid);
    expect(res.snapshot.targetBranch).toBe('main');
  });
});

// T3: a fan-out task branches from origin's default branch, which can be ahead
// of the owner's checkout. The task diff must compare against that base (read
// from the task.json stamp beside the worktree), or every upstream commit in
// between shows up as the worker's change.
describe('diff:read — T3 task base from the task.json stamp', { timeout: GIT_PROCESS_TIMEOUT_MS }, () => {
  let base: string;
  let worktreePath: string;
  let templateBase: string;
  let templateRepo: string;
  let upstreamOid: string;
  beforeAll(() => {
    templateBase = makeTemplateDir();
    templateRepo = join(templateBase, 'repo');
    initTemplateRepo(templateRepo, IDENTITY_CONFIG + NO_AUTOCRLF_CONFIG, { 'a.txt': 'a1\n' });
  });
  // A separate hook so no single hook's 10 s budget has to cover every spawn.
  beforeAll(() => {
    // "origin/main" moved on: an upstream commit the owner's main does not have.
    g(templateRepo, ['checkout', '-q', '-b', 'upstream']);
    writeFileSync(join(templateRepo, 'up.txt'), 'upstream\n');
    g(templateRepo, ['add', '-A']);
    g(templateRepo, ['commit', '-q', '-m', 'upstream']);
    upstreamOid = g(templateRepo, ['rev-parse', 'HEAD']).trim();
    g(templateRepo, ['checkout', '-q', 'main']);
  });
  afterAll(() => removeScenarioTree(templateBase));
  beforeEach(() => {
    captured.clear();
    registerDiffHandlers();
    base = mkdtempSync(join(tmpdir(), 'wmux-diffbase-'));
    const repoRoot = join(base, 'repo');
    copyRepo(templateRepo, repoRoot);
    // The task branched from the upstream commit and changed a.txt.
    worktreePath = join(base, 'worktrees', 'task-1');
    g(repoRoot, ['worktree', 'add', '-q', '--no-track', '-b', 'wtask/task-1', worktreePath, upstreamOid]);
    writeFileSync(join(worktreePath, 'a.txt'), 'a1\nworker\n');
    const metaDir = join(base, 'worktrees', '.meta', 'task-1');
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(
      join(metaDir, 'task.json'),
      JSON.stringify({ taskId: 'wtask-1', title: 't', createdAt: 1, baseOid: upstreamOid }),
    );
  });
  afterEach(() => removeScenarioTree(base));

  it('shows only the worker change, not the upstream commit the owner lacks', async () => {
    const read = captured.get(IPC.DIFF_READ)!;
    const res = (await read({}, worktreePath)) as { ok: boolean; files: Array<{ path: string }> };
    expect(res.ok).toBe(true);
    expect(res.files.map((f) => f.path)).toEqual(['a.txt']);
  });

  it('without a stamped base, falls back to the owner HEAD comparison (pre-T3 behaviour)', async () => {
    rmSync(join(base, 'worktrees', '.meta'), { recursive: true, force: true });
    const read = captured.get(IPC.DIFF_READ)!;
    const res = (await read({}, worktreePath)) as { ok: boolean; files: Array<{ path: string }> };
    expect(res.ok).toBe(true);
    expect(res.files.map((f) => f.path).sort()).toEqual(['a.txt', 'up.txt']);
  });
});

describe('diff:applyHunks — 채택 all-or-nothing', { timeout: GIT_PROCESS_TIMEOUT_MS }, () => {
  let scn: ReturnType<typeof makeScenario>;
  beforeEach(() => {
    captured.clear();
    registerDiffHandlers();
    scn = makeScenario();
  });
  afterEach(() => scn.cleanup());

  async function readFiles() {
    const read = captured.get(IPC.DIFF_READ)!;
    return (await read({}, scn.worktreePath, scn.targetHeadOid)) as {
      ok: boolean;
      files: Array<{ path: string; digest: string; hunks: unknown[] }>;
      snapshot: DiffApplyRequest['snapshot'];
    };
  }

  it('선택 hunk(a.txt)만 타겟 워킹트리에 반영 — 독립 오라클 검증', async () => {
    const r = await readFiles();
    const apply = captured.get(IPC.DIFF_APPLY_HUNKS)!;
    const req: DiffApplyRequest = {
      taskId: 't1',
      snapshot: r.snapshot,
      selections: [pick(r, 'a.txt', [0])],
    };
    const res = (await apply({}, req, scn.worktreePath)) as { ok: boolean; appliedFiles?: string[] };
    expect(res.ok).toBe(true);
    // 독립 오라클: 타겟 a.txt에 변경 반영, b.txt·c.txt는 미반영.
    expect(readFileSync(join(scn.repoRoot, 'a.txt'), 'utf8')).toBe('a1\nCHANGED2\na3\na4\na5\n');
    expect(readFileSync(join(scn.repoRoot, 'b.txt'), 'utf8')).toBe('b1\nb2\nb3\n');
    // c.txt는 타겟에 생성 안 됨.
    let cExists = true;
    try {
      readFileSync(join(scn.repoRoot, 'c.txt'));
    } catch {
      cExists = false;
    }
    expect(cExists).toBe(false);
  });

  it('untracked new-file(c.txt) 채택 — 타겟에 파일 생성', async () => {
    const r = await readFiles();
    const apply = captured.get(IPC.DIFF_APPLY_HUNKS)!;
    const req: DiffApplyRequest = {
      taskId: 't1',
      snapshot: r.snapshot,
      selections: [pick(r, 'c.txt', [0])],
    };
    const res = (await apply({}, req, scn.worktreePath)) as { ok: boolean };
    expect(res.ok).toBe(true);
    expect(readFileSync(join(scn.repoRoot, 'c.txt'), 'utf8')).toBe('new1\nnew2\n');
  });

  it('드리프트 게이트 — 타겟 HEAD 이동 시 거부', async () => {
    const r = await readFiles();
    // 타겟(본 repo)에서 새 커밋 → HEAD 이동.
    writeFileSync(join(scn.repoRoot, 'drift.txt'), 'drift\n');
    g(scn.repoRoot, ['add', '-A']);
    g(scn.repoRoot, ['commit', '-q', '-m', 'drift']);
    const apply = captured.get(IPC.DIFF_APPLY_HUNKS)!;
    const req: DiffApplyRequest = {
      taskId: 't1',
      snapshot: r.snapshot, // 옛 스냅샷.
      selections: [pick(r, 'a.txt', [0])],
    };
    const res = (await apply({}, req, scn.worktreePath)) as { ok: boolean; code?: string };
    expect(res.ok).toBe(false);
    expect(res.code).toBe('drift');
  });

  it('dirty 거부 — 대상 파일이 타겟에서 미커밋 상태면 거부', async () => {
    // 타겟 a.txt를 dirty로 만든다.
    writeFileSync(join(scn.repoRoot, 'a.txt'), 'a1\na2\na3\na4\na5\nDIRTY\n');
    const r = await readFiles();
    const apply = captured.get(IPC.DIFF_APPLY_HUNKS)!;
    const req: DiffApplyRequest = {
      taskId: 't1',
      snapshot: r.snapshot,
      selections: [pick(r, 'a.txt', [0])],
    };
    const res = (await apply({}, req, scn.worktreePath)) as { ok: boolean; code?: string; error?: string };
    expect(res.ok).toBe(false);
    expect(res.code).toBe('dirty');
    // The panel shows this reason verbatim, so it must be English (#1461).
    expect(res.error).toContain('a.txt');
    expect(res.error).not.toMatch(/[\u3131-\uD79D]/);
  });

  it('이미 적용된 hunk — reverse 프로브가 alreadyApplied 표시(거부 아님, best-effort)', async () => {
    // 먼저 a.txt hunk를 타겟에 적용.
    const r1 = await readFiles();
    const apply = captured.get(IPC.DIFF_APPLY_HUNKS)!;
    await apply({}, { taskId: 't', snapshot: r1.snapshot, selections: [pick(r1, 'a.txt', [0])] }, scn.worktreePath);
    // 스냅샷 갱신 후 재적용 시도 → --check 실패·--reverse 성공 → probe 코드.
    const r2 = await readFiles();
    const res = (await apply(
      {},
      { taskId: 't', snapshot: r2.snapshot, selections: [pick(r2, 'a.txt', [0])] },
      scn.worktreePath,
    )) as { ok: boolean; code?: string; failedProbes?: Array<{ alreadyApplied: boolean }> };
    // dirty(방금 적용으로 a.txt가 dirty)로 거부되거나 probe로 걸림 — 둘 다 안전.
    expect(res.ok).toBe(false);
    expect(['dirty', 'probe']).toContain(res.code);
  });

  it('다중 파일 채택 — 단일 패치로 a.txt+b.txt 동시 반영', async () => {
    const r = await readFiles();
    const apply = captured.get(IPC.DIFF_APPLY_HUNKS)!;
    const req: DiffApplyRequest = {
      taskId: 't1',
      snapshot: r.snapshot,
      selections: [pick(r, 'a.txt', [0]), pick(r, 'b.txt', [0])],
    };
    const res = (await apply({}, req, scn.worktreePath)) as { ok: boolean };
    expect(res.ok).toBe(true);
    expect(readFileSync(join(scn.repoRoot, 'a.txt'), 'utf8')).toBe('a1\nCHANGED2\na3\na4\na5\n');
    expect(readFileSync(join(scn.repoRoot, 'b.txt'), 'utf8')).toBe('b1\nBCHANGED\nb3\n');
  });

  it('독립 오라클 정합 — 적용 후 타겟 diff == 선택 hunk 재직렬화', async () => {
    const r = await readFiles();
    const apply = captured.get(IPC.DIFF_APPLY_HUNKS)!;
    await apply(
      {},
      { taskId: 't', snapshot: r.snapshot, selections: [pick(r, 'a.txt', [0])] },
      scn.worktreePath,
    );
    // 타겟의 현 diff를 파싱 → a.txt 한 파일·한 hunk여야 한다.
    const targetDiff = g(scn.repoRoot, ['diff']);
    const parsed = parseUnifiedDiff(targetDiff);
    expect(parsed.files.map((f) => f.path)).toEqual(['a.txt']);
  });
});

// ── The rendered diff must come from git's own engine ────────────────────────
// A user-level `diff.external` or a textconv driver rewrites `git diff` output
// while --numstat keeps reporting the real counts, so the panel would show a
// file with +/- and no hunks, or hunks that cannot be applied. Note neither
// configured command is ever spawned once the flags are in place — these tests
// assert the flags took effect, not the tools' behaviour.
describe('diff:read — external diff drivers cannot replace the patch', { timeout: GIT_PROCESS_TIMEOUT_MS }, () => {
  let scn: ReturnType<typeof makeScenario>;
  beforeEach(() => {
    captured.clear();
    registerDiffHandlers();
    scn = makeScenario();
  });
  afterEach(() => scn.cleanup());

  it('parses hunks normally with diff.external configured (tree and hunks agree)', async () => {
    // Repo-level config is shared with the linked worktree the diff is read in.
    g(scn.repoRoot, ['config', 'diff.external', 'echo EXTERNAL_TOOL_OUTPUT']);
    const read = captured.get(IPC.DIFF_READ)!;
    const res = (await read({}, scn.worktreePath, scn.targetHeadOid)) as {
      ok: boolean;
      files: Array<{ path: string; hunks: unknown[] }>;
      numstat: Array<{ path: string }>;
    };
    expect(res.ok).toBe(true);
    // --numstat never consults diff.external, so it is the control: whatever it
    // lists must also have parsed hunks.
    expect(res.numstat.map((n) => n.path)).toContain('a.txt');
    const a = res.files.find((f) => f.path === 'a.txt');
    expect(a).toBeDefined();
    expect(a!.hunks.length).toBeGreaterThan(0);
  });

  it('reads the real content under a textconv driver, and adopts it', async () => {
    // Bind a content-rewriting textconv driver to a.txt in the worktree only.
    writeFileSync(join(scn.worktreePath, '.gitattributes'), 'a.txt diff=upper\n');
    g(scn.repoRoot, ['config', 'diff.upper.textconv', 'tr a-z A-Z <']);
    const read = captured.get(IPC.DIFF_READ)!;
    const r = (await read({}, scn.worktreePath, scn.targetHeadOid)) as {
      ok: boolean;
      files: Array<{ path: string; digest: string; hunks: Array<{ bodyLines: string[] }> }>;
      snapshot: DiffApplyRequest['snapshot'];
    };
    expect(r.ok).toBe(true);
    const a = r.files.find((f) => f.path === 'a.txt')!;
    // The converted diff would read '-A2 +CHANGED2' and apply to nothing.
    expect(a.hunks[0].bodyLines.join('\n')).toContain('-a2');
    const apply = captured.get(IPC.DIFF_APPLY_HUNKS)!;
    const res = (await apply(
      {},
      { taskId: 't', snapshot: r.snapshot, selections: [pick(r, 'a.txt', [0])] },
      scn.worktreePath,
    )) as { ok: boolean; error?: string };
    expect(res.ok).toBe(true);
    expect(readFileSync(join(scn.repoRoot, 'a.txt'), 'utf8')).toBe('a1\nCHANGED2\na3\na4\na5\n');
  });
});

// ── TOCTOU: an adoption may only apply the diff the user actually saw ────────
// The handler re-reads the source diff at apply time, so anything that changed
// the worktree in between used to be adopted silently — the wrong hunk, or only
// the part of the selection that still resolved. Every case below must reject
// the whole request and leave the target byte-identical.
describe('diff:applyHunks — source integrity gate', { timeout: GIT_PROCESS_TIMEOUT_MS }, () => {
  let scn: ReturnType<typeof makeScenario>;
  const BASE_A = 'a1\na2\na3\na4\na5\n';
  const BASE_B = 'b1\nb2\nb3\n';

  beforeEach(() => {
    captured.clear();
    registerDiffHandlers();
    scn = makeScenario();
  });
  afterEach(() => scn.cleanup());

  async function readFiles() {
    const read = captured.get(IPC.DIFF_READ)!;
    return (await read({}, scn.worktreePath, scn.targetHeadOid)) as {
      ok: boolean;
      files: Array<{ path: string; digest: string; hunks: unknown[] }>;
      snapshot: DiffApplyRequest['snapshot'];
    };
  }

  it('a file edited between read and apply is rejected, not adopted at its new content', async () => {
    const r = await readFiles();
    // The task agent keeps writing while the human reviews.
    writeFileSync(join(scn.worktreePath, 'a.txt'), 'a1\nAGENT_WROTE_THIS_LATER\na3\na4\na5\n');
    const apply = captured.get(IPC.DIFF_APPLY_HUNKS)!;
    const res = (await apply(
      {},
      { taskId: 't', snapshot: r.snapshot, selections: [pick(r, 'a.txt', [0])] },
      scn.worktreePath,
    )) as { ok: boolean; code?: string; error?: string };
    expect(res.ok).toBe(false);
    expect(res.code).toBe('stale');
    expect(res.error).toContain('a.txt');
    // The target keeps the base content — neither the reviewed nor the newer text.
    expect(readFileSync(join(scn.repoRoot, 'a.txt'), 'utf8')).toBe(BASE_A);
  });

  it('a selected path that left the diff rejects the whole request (no partial adoption)', async () => {
    const r = await readFiles();
    // b.txt goes back to its base content, so it drops out of the diff entirely.
    writeFileSync(join(scn.worktreePath, 'b.txt'), BASE_B);
    const apply = captured.get(IPC.DIFF_APPLY_HUNKS)!;
    const res = (await apply(
      {},
      {
        taskId: 't',
        snapshot: r.snapshot,
        selections: [pick(r, 'a.txt', [0]), pick(r, 'b.txt', [0])],
      },
      scn.worktreePath,
    )) as {
      ok: boolean;
      code?: string;
      error?: string;
      staleSelections?: Array<{ path: string; hunkIndex: number }>;
    };
    expect(res.ok).toBe(false);
    expect(res.code).toBe('stale');
    expect(res.error).toContain('b.txt');
    // The still-valid half of the selection must NOT have been applied.
    expect(readFileSync(join(scn.repoRoot, 'a.txt'), 'utf8')).toBe(BASE_A);
    // The refused hunk is named so the panel can flag it.
    expect(res.staleSelections).toEqual([{ path: 'b.txt', hunkIndex: 0 }]);
  });

  it('a stale refusal reports no probe verdicts for hunks it never probed', async () => {
    const r = await readFiles();
    // a.txt drifts; b.txt is untouched and would still apply cleanly.
    writeFileSync(join(scn.worktreePath, 'a.txt'), 'a1\nAGENT_WROTE_THIS_LATER\na3\na4\na5\n');
    const apply = captured.get(IPC.DIFF_APPLY_HUNKS)!;
    const res = (await apply(
      {},
      {
        taskId: 't',
        snapshot: r.snapshot,
        selections: [pick(r, 'a.txt', [0]), pick(r, 'b.txt', [0])],
      },
      scn.worktreePath,
    )) as {
      ok: boolean;
      code?: string;
      failedProbes?: unknown;
      staleSelections?: Array<{ path: string; hunkIndex: number }>;
    };
    expect(res.ok).toBe(false);
    expect(res.code).toBe('stale');
    // No probe ran, so the response must not assert applicability for anything.
    expect(res.failedProbes).toBeUndefined();
    expect(JSON.stringify(res)).not.toContain('applicable');
    // It still names which selection it refused, and only that one.
    expect(res.staleSelections).toEqual([{ path: 'a.txt', hunkIndex: 0 }]);
  });

  it('a hunk index that no longer resolves is rejected, not silently dropped', async () => {
    const r = await readFiles();
    const apply = captured.get(IPC.DIFF_APPLY_HUNKS)!;
    const res = (await apply(
      {},
      { taskId: 't', snapshot: r.snapshot, selections: [pick(r, 'a.txt', [0, 5])] },
      scn.worktreePath,
    )) as { ok: boolean; code?: string; error?: string };
    expect(res.ok).toBe(false);
    expect(res.code).toBe('stale');
    expect(res.error).toContain('hunk 5');
    expect(readFileSync(join(scn.repoRoot, 'a.txt'), 'utf8')).toBe(BASE_A);
  });

  it('a selection carrying no fingerprint is refused (fail closed)', async () => {
    const r = await readFiles();
    const apply = captured.get(IPC.DIFF_APPLY_HUNKS)!;
    const res = (await apply(
      {},
      {
        taskId: 't',
        snapshot: r.snapshot,
        // A request shaped like the pre-gate contract.
        selections: [{ path: 'a.txt', hunkIndices: [0] }] as unknown as DiffApplyRequest['selections'],
      },
      scn.worktreePath,
    )) as { ok: boolean; code?: string; error?: string };
    expect(res.ok).toBe(false);
    // A caller that omits the fingerprint is a protocol defect, not drift.
    expect(res.code).toBe('malformed');
    expect(res.error).toContain('no source fingerprint');
    expect(readFileSync(join(scn.repoRoot, 'a.txt'), 'utf8')).toBe(BASE_A);
  });

  it('a missing fingerprint is reported apart from a fingerprint that no longer matches', async () => {
    const r = await readFiles();
    const apply = captured.get(IPC.DIFF_APPLY_HUNKS)!;
    type Res = { ok: boolean; code?: string; error?: string };
    // (a) no fingerprint at all — the caller lost the selection data.
    const missing = (await apply(
      {},
      {
        taskId: 't',
        snapshot: r.snapshot,
        selections: [{ path: 'a.txt', hunkIndices: [0] }] as unknown as DiffApplyRequest['selections'],
      },
      scn.worktreePath,
    )) as Res;
    // (b) a fingerprint that was valid when the user ticked, then the file moved.
    writeFileSync(join(scn.worktreePath, 'a.txt'), 'a1\nAGENT_WROTE_THIS_LATER\na3\na4\na5\n');
    const mismatch = (await apply(
      {},
      { taskId: 't', snapshot: r.snapshot, selections: [pick(r, 'a.txt', [0])] },
      scn.worktreePath,
    )) as Res;

    expect(missing.ok).toBe(false);
    expect(mismatch.ok).toBe(false);
    // Distinguishable by code, and the caller-defect message never blames the
    // user's review for going stale.
    expect(missing.code).toBe('malformed');
    expect(mismatch.code).toBe('stale');
    expect(missing.code).not.toBe(mismatch.code);
    expect(missing.error).not.toContain('since you reviewed');
    expect(missing.error).not.toContain('Reload the diff');
    expect(mismatch.error).toContain('since you reviewed');
  });

  it('a multi-file adoption reaches git as one patch, so a mid-way failure cannot half-apply', async () => {
    const r = await readFiles();
    const apply = captured.get(IPC.DIFF_APPLY_HUNKS)!;
    gitCalls.argv.length = 0;
    const res = (await apply(
      {},
      {
        taskId: 't',
        snapshot: r.snapshot,
        selections: [pick(r, 'a.txt', [0]), pick(r, 'b.txt', [0])],
      },
      scn.worktreePath,
    )) as { ok: boolean };
    expect(res.ok).toBe(true);
    // --check probes may be many; the write must be exactly one invocation.
    const writes = gitCalls.argv.filter(
      (a) => a[0] === 'apply' && !a.includes('--check') && !a.includes('--reverse'),
    );
    expect(writes.length).toBe(1);
  });

  it('one inapplicable file in the selection leaves the applicable one untouched', async () => {
    // The target commits a conflicting change to b.txt first, so b.txt is clean
    // there (dirty gate passes) but the reviewed hunk's context no longer
    // matches. Committing before the read keeps the snapshot's HEAD current, so
    // the drift gate passes too — the request has to die at apply time.
    writeFileSync(join(scn.repoRoot, 'b.txt'), 'BTARGET\nb2\nb3\n');
    g(scn.repoRoot, ['add', '-A']);
    g(scn.repoRoot, ['commit', '-q', '-m', 'target moves b.txt']);
    const r = await readFiles();
    const apply = captured.get(IPC.DIFF_APPLY_HUNKS)!;
    const res = (await apply(
      {},
      {
        taskId: 't',
        snapshot: r.snapshot,
        selections: [pick(r, 'a.txt', [0]), pick(r, 'b.txt', [0])],
      },
      scn.worktreePath,
    )) as { ok: boolean; code?: string };
    expect(res.ok).toBe(false);
    // All-or-nothing is a property of the apply, not just of the combined
    // --check: a.txt is applicable on its own and must still be untouched.
    expect(readFileSync(join(scn.repoRoot, 'a.txt'), 'utf8')).toBe(BASE_A);
    expect(readFileSync(join(scn.repoRoot, 'b.txt'), 'utf8')).toBe('BTARGET\nb2\nb3\n');
  });
});

// ── F1: quotepath 경로 파싱(공백·한글·따옴표·rename) ─────────────────────────
describe('diff:read/applyHunks — F1 특수문자 파일명(-z quotepath=false)', { timeout: GIT_PROCESS_TIMEOUT_MS }, () => {
  let scn: ReturnType<typeof makeScenario>;
  beforeEach(() => {
    captured.clear();
    registerDiffHandlers();
    scn = makeScenario();
  });
  afterEach(() => scn.cleanup());

  it('공백·한글 파일명의 dirty가 스냅샷·untracked에 원문으로 매칭', async () => {
    // 타겟(본 repo)에 공백/한글 파일을 dirty로 — 스냅샷 dirtyFiles 원문 매칭 확인.
    writeFileSync(join(scn.repoRoot, 'a.txt'), 'a1\na2\na3\na4\na5\nDIRTY\n');
    // worktree에 공백·한글 untracked 신규 파일 — readFile 합성 성공 확인.
    writeFileSync(join(scn.worktreePath, 'hello world.txt'), 'w1\nw2\n');
    writeFileSync(join(scn.worktreePath, '한글 파일.txt'), 'k1\nk2\n');

    const read = captured.get(IPC.DIFF_READ)!;
    const res = (await read({}, scn.worktreePath, scn.targetHeadOid)) as {
      ok: boolean;
      files: Array<{ path: string; kind: string }>;
      snapshot: { targetDirtyFiles: string[] };
    };
    expect(res.ok).toBe(true);
    // dirty 스냅샷은 슬래시 이스케이프 없이 원문 'a.txt'.
    expect(res.snapshot.targetDirtyFiles).toContain('a.txt');
    // 공백·한글 untracked가 원문 경로로 파싱·합성됨(add).
    const paths = res.files.map((f) => f.path);
    expect(paths).toContain('hello world.txt');
    expect(paths).toContain('한글 파일.txt');
    const kf = res.files.find((f) => f.path === '한글 파일.txt')!;
    expect(kf.kind).toBe('add');
  });

  it('rename R 레코드는 newpath만 dirty로(NUL 2필드 처리)', async () => {
    // 타겟에서 tracked 파일을 rename → status -z가 "R  new\\0old\\0" 2필드.
    g(scn.repoRoot, ['mv', 'b.txt', 'b renamed.txt']);
    const read = captured.get(IPC.DIFF_READ)!;
    const res = (await read({}, scn.worktreePath, scn.targetHeadOid)) as {
      ok: boolean;
      snapshot: { targetDirtyFiles: string[] };
    };
    expect(res.ok).toBe(true);
    // newpath는 dirty에 포함, oldpath(b.txt)는 별도 필드라 dirty로 오인되지 않음.
    expect(res.snapshot.targetDirtyFiles).toContain('b renamed.txt');
    expect(res.snapshot.targetDirtyFiles).not.toContain('b.txt');
  });
});

// ── F2: 프로브 의미론 — 의존 hunk 결합 성공·alreadyApplied 명시 거부 ──────────
describe('diff:applyHunks — F2 결합 게이트·alreadyApplied 거부', { timeout: GIT_PROCESS_TIMEOUT_MS }, () => {
  let scn: ReturnType<typeof makeScenario>;
  beforeEach(() => {
    captured.clear();
    registerDiffHandlers();
    scn = makeScenario();
  });
  afterEach(() => scn.cleanup());

  it('의존 hunk 2개(같은 파일 인접 변경)를 결합 게이트로 함께 적용 성공', async () => {
    // a.txt에 서로 가까운 두 변경 → 한 hunk 또는 두 hunk. 두 hunk면 결합 적용.
    writeFileSync(
      join(scn.worktreePath, 'a.txt'),
      'A1\na2\na3\na4\nA5\n', // 1행·5행 변경(멀어서 2 hunk 가능성).
    );
    const read = captured.get(IPC.DIFF_READ)!;
    const r = (await read({}, scn.worktreePath, scn.targetHeadOid)) as {
      ok: boolean;
      files: Array<{ path: string; digest: string; hunks: unknown[] }>;
      snapshot: DiffApplyRequest['snapshot'];
    };
    const af = r.files.find((f) => f.path === 'a.txt')!;
    const allIdx = af.hunks.map((_, i) => i);
    const apply = captured.get(IPC.DIFF_APPLY_HUNKS)!;
    const res = (await apply(
      {},
      { taskId: 't', snapshot: r.snapshot, selections: [pick(r, 'a.txt', allIdx)] },
      scn.worktreePath,
    )) as { ok: boolean };
    expect(res.ok).toBe(true);
    expect(readFileSync(join(scn.repoRoot, 'a.txt'), 'utf8')).toBe('A1\na2\na3\na4\nA5\n');
  });

  it('alreadyApplied hunk 포함 선택은 probe 코드로 명시 거부', async () => {
    // 타겟에 a.txt hunk를 먼저 직접 적용(git 경유) → dirty가 아니라 커밋해 clean 유지.
    const read = captured.get(IPC.DIFF_READ)!;
    const r1 = (await read({}, scn.worktreePath, scn.targetHeadOid)) as {
      ok: boolean;
      files: Array<{ path: string; digest: string }>;
      snapshot: DiffApplyRequest['snapshot'];
    };
    const apply = captured.get(IPC.DIFF_APPLY_HUNKS)!;
    // 1차 적용 후 타겟에서 커밋 → a.txt가 clean(=dirty 아님)이면서 변경은 반영됨.
    await apply(
      {},
      { taskId: 't', snapshot: r1.snapshot, selections: [pick(r1, 'a.txt', [0])] },
      scn.worktreePath,
    );
    g(scn.repoRoot, ['add', '-A']);
    g(scn.repoRoot, ['commit', '-q', '-m', 'adopt a']);
    // 타겟 HEAD가 이동했으므로 worktree의 mergeBase도 이동 — 재열람 후 재시도.
    const r2 = (await read({}, scn.worktreePath, '')) as {
      ok: boolean;
      files: Array<{ path: string; digest: string; hunks: unknown[] }>;
      snapshot: DiffApplyRequest['snapshot'];
    };
    // a.txt가 여전히 worktree diff에 있으면(이미 반영돼 없을 수도) alreadyApplied 경로 확인.
    const af = r2.files.find((f) => f.path === 'a.txt');
    if (!af || af.hunks.length === 0) {
      // 타겟에 이미 반영돼 worktree diff에서 사라진 경우 — 이 케이스는 검증 대상 아님.
      return;
    }
    const res = (await apply(
      {},
      { taskId: 't', snapshot: r2.snapshot, selections: [pick(r2, 'a.txt', [0])] },
      scn.worktreePath,
    )) as { ok: boolean; code?: string; failedProbes?: Array<{ alreadyApplied: boolean }> };
    expect(res.ok).toBe(false);
    // dirty(방금 적용 잔여) 또는 probe(alreadyApplied) — 둘 다 안전한 명시 거부.
    expect(['dirty', 'probe']).toContain(res.code);
  });
});

// ── F3: untracked symlink 차단 ───────────────────────────────────────────────
describe('diff:read — F3 symlink untracked는 unsupported(repo 밖 노출 차단)', { timeout: GIT_PROCESS_TIMEOUT_MS }, () => {
  let scn: ReturnType<typeof makeScenario>;
  beforeEach(() => {
    captured.clear();
    registerDiffHandlers();
    scn = makeScenario();
  });
  afterEach(() => scn.cleanup());

  it('returns the unsupported label instead of synthesizing a symlink', async ({ skip }) => {
    // Create an untracked symlink pointing outside the worktree.
    const outside = join(scn.repoRoot, 'a.txt'); // Path outside the worktree.
    try {
      symlinkSync(outside, join(scn.worktreePath, 'link.txt'));
    } catch (error) {
      if (
        process.platform === 'win32' &&
        (error as NodeJS.ErrnoException).code === 'EPERM'
      ) {
        skip(
          'Windows symlink creation requires Developer Mode or administrator privileges',
        );
      }
      throw error;
    }
    const read = captured.get(IPC.DIFF_READ)!;
    const res = (await read({}, scn.worktreePath, scn.targetHeadOid)) as {
      ok: boolean;
      files: Array<{ path: string }>;
      unsupported: string[];
    };
    expect(res.ok).toBe(true);
    // symlink는 diff 파일 목록(합성)에 없고 unsupported에만.
    expect(res.unsupported).toContain('link.txt');
    expect(res.files.map((f) => f.path)).not.toContain('link.txt');
  });
});

// ── F4: delete diff의 dirty 게이트 경로 ──────────────────────────────────────
describe('diff:applyHunks — F4 delete 파일이 타겟에서 dirty면 거부', { timeout: GIT_PROCESS_TIMEOUT_MS }, () => {
  let scn: ReturnType<typeof makeScenario>;
  beforeEach(() => {
    captured.clear();
    registerDiffHandlers();
    scn = makeScenario();
  });
  afterEach(() => scn.cleanup());

  it('worktree에서 삭제된 파일이 타겟에서 dirty면 dirty 코드로 거부', async () => {
    // worktree에서 b.txt 삭제(delete diff 생성).
    rmSync(join(scn.worktreePath, 'b.txt'));
    // 타겟(본 repo)에서 b.txt를 dirty로.
    writeFileSync(join(scn.repoRoot, 'b.txt'), 'b1\nb2\nb3\nDIRTY\n');
    const read = captured.get(IPC.DIFF_READ)!;
    const r = (await read({}, scn.worktreePath, scn.targetHeadOid)) as {
      ok: boolean;
      files: Array<{ path: string; digest: string; kind: string; hunks: unknown[] }>;
      snapshot: DiffApplyRequest['snapshot'];
    };
    // delete 파일의 표시 경로가 실경로 b.txt(‘/dev/null’ 아님)여야 함(F4).
    const del = r.files.find((f) => f.path === 'b.txt');
    expect(del).toBeDefined();
    expect(del!.kind).toBe('delete');
    // dirty 스냅샷도 실경로 b.txt를 포함.
    const apply = captured.get(IPC.DIFF_APPLY_HUNKS)!;
    const res = (await apply(
      {},
      { taskId: 't', snapshot: r.snapshot, selections: [pick(r, 'b.txt', [0])] },
      scn.worktreePath,
    )) as { ok: boolean; code?: string };
    expect(res.ok).toBe(false);
    expect(res.code).toBe('dirty');
  });
});

// ── F7: truncated(캡 초과) 파일 채택 차단 ────────────────────────────────────
describe('diff:read/applyHunks — F7 캡 초과 파일 채택 불가', { timeout: GIT_PROCESS_TIMEOUT_MS }, () => {
  let scn: ReturnType<typeof makeScenario>;
  beforeEach(() => {
    captured.clear();
    registerDiffHandlers();
    scn = makeScenario();
  });
  afterEach(() => scn.cleanup());

  it('512KB 초과 변경 파일은 hunkSelectable=false·applyHunks에서 unsupported 거부', async () => {
    // a.txt를 512KB 넘게 키워 캡 초과 유발.
    const big = 'x'.repeat(600 * 1024) + '\n';
    writeFileSync(join(scn.worktreePath, 'a.txt'), big);
    const read = captured.get(IPC.DIFF_READ)!;
    const r = (await read({}, scn.worktreePath, scn.targetHeadOid)) as {
      ok: boolean;
      files: Array<{ path: string; digest: string; hunkSelectable: boolean; hunks: unknown[] }>;
      truncated: string[];
      snapshot: DiffApplyRequest['snapshot'];
    };
    expect(r.ok).toBe(true);
    expect(r.truncated).toContain('a.txt');
    const af = r.files.find((f) => f.path === 'a.txt')!;
    expect(af.hunkSelectable).toBe(false);
    // 2중 거부: applyHunks도 명시 거부(unsupported).
    const apply = captured.get(IPC.DIFF_APPLY_HUNKS)!;
    const res = (await apply(
      {},
      { taskId: 't', snapshot: r.snapshot, selections: [pick(r, 'a.txt', [0])] },
      scn.worktreePath,
    )) as { ok: boolean; code?: string };
    expect(res.ok).toBe(false);
    expect(res.code).toBe('unsupported');
  });
});

// ── F8: targetHeadOid 인자 가드 ──────────────────────────────────────────────
describe('diff:read — F8 targetHeadOid 형식 가드', { timeout: GIT_PROCESS_TIMEOUT_MS }, () => {
  let scn: ReturnType<typeof makeScenario>;
  beforeEach(() => {
    captured.clear();
    registerDiffHandlers();
    scn = makeScenario();
  });
  afterEach(() => scn.cleanup());

  it('비 hex targetHeadOid는 bad-oid로 명시 거부', async () => {
    const read = captured.get(IPC.DIFF_READ)!;
    const res = (await read({}, scn.worktreePath, 'not-a-sha; rm -rf /')) as {
      ok: boolean;
      code?: string;
      error?: string;
    };
    expect(res.ok).toBe(false);
    expect(res.code).toBe('bad-oid');
    expect(res.error).not.toMatch(/[\u3131-\uD79D]/);
  });
});

// ── 워크스페이스 diff 모드 — 일반 repo를 targetHeadOid 미지정으로 읽기 ─────────
// resolveTargetRepo→repo 자신, merge-base HEAD HEAD=HEAD → `git diff HEAD`
// (staged+unstaged) + untracked 합성. 백엔드 무변경으로 성립하는 계약을 고정한다.
describe('diff:read — 워크스페이스 모드(일반 repo, oid 미지정)', { timeout: GIT_PROCESS_TIMEOUT_MS }, () => {
  let base: string;
  let repo: string;
  let templateBase: string;

  beforeAll(() => {
    templateBase = makeTemplateDir();
    initTemplateRepo(join(templateBase, 'repo'), IDENTITY_CONFIG + NO_AUTOCRLF_CONFIG, {
      'a.txt': 'a1\na2\na3\n',
      // rename 테스트용 — rename 감지(유사도 50%+)가 성립할 만큼 라인 수를 확보.
      'keep.txt': 'k1\nk2\nk3\nk4\nk5\nk6\nk7\nk8\nk9\nk10\n',
    });
  });
  afterAll(() => removeScenarioTree(templateBase));
  beforeEach(() => {
    captured.clear();
    registerDiffHandlers();
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'wmux-diffws-')));
    repo = join(base, 'repo');
    copyRepo(join(templateBase, 'repo'), repo);
  });
  afterEach(() => removeScenarioTree(base));

  it('staged+unstaged+untracked를 모두 반환, 스냅샷은 repo 자신', async () => {
    // staged 변경 + unstaged 변경 + untracked 신규.
    writeFileSync(join(repo, 'a.txt'), 'a1\nSTAGED\na3\n');
    g(repo, ['add', 'a.txt']);
    writeFileSync(join(repo, 'a.txt'), 'a1\nSTAGED\nUNSTAGED\n');
    writeFileSync(join(repo, 'new.txt'), 'n1\n');

    const read = captured.get(IPC.DIFF_READ)!;
    const res = (await read({}, repo, '', 'workspace')) as {
      ok: boolean;
      files: Array<{ path: string; kind: string }>;
      snapshot: { targetRepoPath: string; targetBranch: string; targetHeadOid: string };
    };
    expect(res.ok).toBe(true);
    const paths = res.files.map((f) => f.path).sort();
    expect(paths).toEqual(['a.txt', 'new.txt']);
    expect(res.snapshot.targetBranch).toBe('main');
    expect(res.snapshot.targetHeadOid).toBe(g(repo, ['rev-parse', 'HEAD']).trim());
    // a.txt diff는 staged+unstaged 합산(HEAD 대조)이어야 한다.
    const a = res.files.find((f) => f.path === 'a.txt')!;
    expect(JSON.stringify(a)).toContain('STAGED');
    expect(JSON.stringify(a)).toContain('UNSTAGED');
  });

  it('clean 워킹트리 — 빈 파일 목록으로 성공', async () => {
    const read = captured.get(IPC.DIFF_READ)!;
    const res = (await read({}, repo, '', 'workspace')) as { ok: boolean; files: unknown[] };
    expect(res.ok).toBe(true);
    expect(res.files).toEqual([]);
  });

  it('linked worktree(workspace 모드) — 브랜치 커밋 제외, 미커밋만(Codex P2 회귀)', async () => {
    // repo에 커밋 1개 더 → main HEAD 이동. worktree는 별 브랜치에서 자체 커밋 1개.
    const wt = join(base, 'wt');
    g(repo, ['worktree', 'add', '-q', '-b', 'feat/x', wt, 'HEAD']);
    // 워크트리 브랜치에 committed 변경(이건 diff에 나오면 안 됨).
    writeFileSync(join(wt, 'committed.txt'), 'branch-only\n');
    g(wt, ['add', '-A']);
    g(wt, ['commit', '-q', '-m', 'branch commit']);
    // 워크트리에 미커밋 변경(이것만 나와야 함).
    writeFileSync(join(wt, 'a.txt'), 'a1\nUNCOMMITTED\na3\n');
    const read = captured.get(IPC.DIFF_READ)!;
    const res = (await read({}, wt, '', 'workspace')) as {
      ok: boolean;
      files: Array<{ path: string }>;
    };
    expect(res.ok).toBe(true);
    const paths = res.files.map((f) => f.path).sort();
    // committed.txt(브랜치 커밋)는 없어야 하고 a.txt(미커밋)만 있어야 한다.
    expect(paths).toEqual(['a.txt']);
    expect(paths).not.toContain('committed.txt');
  });

  it('since mode: the commits after the given head and the uncommitted changes; from HEAD once that head left the history', async () => {
    const before = g(repo, ['rev-parse', 'HEAD']).trim();
    writeFileSync(join(repo, 'committed.txt'), 'c1\nc2\n');
    g(repo, ['add', '-A']);
    g(repo, ['commit', '-q', '-m', 'after the handoff']);
    writeFileSync(join(repo, 'a.txt'), 'a1\nUNCOMMITTED\na3\n');
    const read = captured.get(IPC.DIFF_READ)!;
    const since = (await read({}, repo, before, 'since')) as { ok: boolean; numstat: Array<{ path: string; additions: number | null }> };
    expect(since.ok).toBe(true);
    expect(since.numstat.map((f) => f.path).sort()).toEqual(['a.txt', 'committed.txt']);
    expect(since.numstat.find((f) => f.path === 'committed.txt')?.additions).toBe(2);
    // A head that is not in HEAD's history (rewritten away): measured from HEAD.
    g(repo, ['commit', '-q', '--amend', '-m', 'rewritten']);
    const gone = g(repo, ['rev-parse', 'HEAD~0']).trim();
    g(repo, ['reset', '-q', '--hard', before]);
    writeFileSync(join(repo, 'a.txt'), 'a1\nAGAIN\na3\n');
    const fallback = (await read({}, repo, gone, 'since')) as { ok: boolean; numstat: Array<{ path: string }> };
    expect(fallback.ok).toBe(true);
    expect(fallback.numstat.map((f) => f.path)).toEqual(['a.txt']);
  });

  it('첫 커밋 전 repo(workspace 모드) — empty-tree 대비로 staged 파일을 added로', async () => {
    const fresh = join(base, 'fresh');
    mkdirSync(fresh);
    g(fresh, ['init', '-q', '-b', 'main']);
    appendFileSync(join(fresh, '.git', 'config'), IDENTITY_CONFIG);
    writeFileSync(join(fresh, 'first.txt'), 'hello\n');
    g(fresh, ['add', '-A']); // staged, 커밋은 아직 없음(HEAD 없음).
    const read = captured.get(IPC.DIFF_READ)!;
    const res = (await read({}, fresh, '', 'workspace')) as {
      ok: boolean;
      files: Array<{ path: string; kind: string }>;
    };
    expect(res.ok).toBe(true);
    expect(res.files.map((f) => f.path)).toContain('first.txt');
  });

  it('rename+수정 — 표시 경로가 newpath 기준, kind=rename', async () => {
    // 순수 rename(100% 유사)은 +++ 라인이 없어 path가 '(unknown)'로 강등되는 게
    // 기존 파서 계약 — 여기선 내용 수정을 동반한 현실적 rename을 고정한다.
    g(repo, ['mv', 'keep.txt', 'renamed.txt']);
    writeFileSync(join(repo, 'renamed.txt'), 'k1\nEDITED\nk3\nk4\nk5\nk6\nk7\nk8\nk9\nk10\n');
    const read = captured.get(IPC.DIFF_READ)!;
    const res = (await read({}, repo, '', 'workspace')) as {
      ok: boolean;
      files: Array<{ path: string; kind: string }>;
    };
    expect(res.ok).toBe(true);
    const renamed = res.files.find((f) => f.path === 'renamed.txt');
    expect(renamed).toBeDefined();
    expect(renamed!.kind).toBe('rename');
  });
});

// ── diff:resolveRepo — 팔레트 진입점의 cwd → worktree toplevel 정규화 ─────────
describe('diff:resolveRepo — cwd 정규화', { timeout: GIT_PROCESS_TIMEOUT_MS }, () => {
  let base: string;
  let repo: string;
  let templateBase: string;

  beforeAll(() => {
    templateBase = makeTemplateDir();
    initTemplateRepo(join(templateBase, 'repo'), IDENTITY_CONFIG, { 'sub/f.txt': 'x\n' });
  });
  afterAll(() => removeScenarioTree(templateBase));
  beforeEach(() => {
    captured.clear();
    registerDiffHandlers();
    // realpathSync.native로 8.3 단축폼(CI Windows의 RUNNER~1)을 롱폼으로 정규화 —
    // git rev-parse가 반환하는 canonical 경로와 문자열 비교가 어긋나지 않게.
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'wmux-diffrr-')));
    repo = join(base, 'repo');
    copyRepo(join(templateBase, 'repo'), repo);
  });
  afterEach(() => removeScenarioTree(base));

  it('서브디렉토리 cwd → repo toplevel 반환', async () => {
    const resolve = captured.get(IPC.DIFF_RESOLVE_REPO)!;
    const res = (await resolve({}, join(repo, 'sub'))) as { ok: boolean; repoPath?: string };
    expect(res.ok).toBe(true);
    // git은 슬래시 구분자 절대경로를 반환 — 경로 정규화 후 비교.
    expect(res.repoPath!.replaceAll('\\', '/').toLowerCase()).toBe(
      repo.replaceAll('\\', '/').toLowerCase(),
    );
  });

  it('linked worktree cwd → 그 worktree의 toplevel(본 repo 아님)', async () => {
    const wt = join(base, 'wt');
    g(repo, ['worktree', 'add', '-q', '-b', 'ws/x', wt, 'HEAD']);
    const resolve = captured.get(IPC.DIFF_RESOLVE_REPO)!;
    const res = (await resolve({}, join(wt, 'sub'))) as { ok: boolean; repoPath?: string };
    expect(res.ok).toBe(true);
    expect(res.repoPath!.replaceAll('\\', '/').toLowerCase()).toBe(
      wt.replaceAll('\\', '/').toLowerCase(),
    );
  });

  it('비-git cwd → ok:false', async () => {
    const outside = join(base, 'plain');
    mkdirSync(outside);
    const resolve = captured.get(IPC.DIFF_RESOLVE_REPO)!;
    const res = (await resolve({}, outside)) as { ok: boolean };
    expect(res.ok).toBe(false);
  });

  it('빈 인자 → ok:false', async () => {
    const resolve = captured.get(IPC.DIFF_RESOLVE_REPO)!;
    const res = (await resolve({}, '')) as { ok: boolean };
    expect(res.ok).toBe(false);
  });
});

// ── Guards for the README's adoption claim: hunks are picked individually, and
//    the all-or-nothing part is the apply of that selection (not the whole diff).
describe('diff:applyHunks — per-hunk selection granularity and selection-wide atomicity', { timeout: GIT_PROCESS_TIMEOUT_MS }, () => {
  // Local fixture: two files long enough that two distant edits each land in two
  // hunks. The shared makeScenario files are too short to split. `diff.context`
  // and `diff.interHunkContext` are pinned because the hunk split — and so the
  // index a selection refers to — depends on them, and a developer's global
  // gitconfig can widen both (a global `diff.context=10` merges these into one).
  const baseText = `${Array.from({ length: 20 }, (_, i) => `L${i + 1}`).join('\n')}\n`;
  let mhTemplateBase: string;
  beforeAll(() => {
    mhTemplateBase = makeTemplateDir();
    initTemplateRepo(
      join(mhTemplateBase, 'repo'),
      `${IDENTITY_CONFIG}${NO_AUTOCRLF_CONFIG}[diff]\n\tcontext = 3\n\tinterHunkContext = 0\n`,
      { 'long.txt': baseText, 'other.txt': baseText },
    );
  });
  afterAll(() => removeScenarioTree(mhTemplateBase));

  function makeMultiHunkScenario() {
    const base = mkdtempSync(join(tmpdir(), 'wmux-diffh-mh-'));
    const repoRoot = join(base, 'repo');
    copyRepo(join(mhTemplateBase, 'repo'), repoRoot);
    const worktreePath = join(base, 'wt');
    g(repoRoot, ['worktree', 'add', '-q', '-b', 'wtask/mh', worktreePath, 'HEAD']);
    writeFileSync(
      join(worktreePath, 'long.txt'),
      baseText.replace('L2\n', 'TOP\n').replace('L19\n', 'BOTTOM\n'),
    );
    writeFileSync(
      join(worktreePath, 'other.txt'),
      baseText.replace('L2\n', 'OTOP\n').replace('L19\n', 'OBOTTOM\n'),
    );
    return {
      repoRoot,
      worktreePath,
      baseText,
      cleanup: () => removeScenarioTree(base),
    };
  }

  let scn: ReturnType<typeof makeScenario>;
  beforeEach(() => {
    captured.clear();
    registerDiffHandlers();
    scn = makeScenario();
  });
  afterEach(() => scn.cleanup());

  it('한 파일의 hunk 부분 선택 — 선택한 hunk만 타겟에 반영, 나머지는 미반영', async () => {
    const mh = makeMultiHunkScenario();
    try {
      const read = captured.get(IPC.DIFF_READ)!;
      const r = (await read({}, mh.worktreePath, '')) as {
        ok: boolean;
        files: Array<{ path: string; hunks: unknown[] }>;
        snapshot: DiffApplyRequest['snapshot'];
      };
      expect(r.ok).toBe(true);
      const lf = r.files.find((f) => f.path === 'long.txt')!;
      expect(lf.hunks.length).toBe(2);

      // Adopt only the second hunk.
      const apply = captured.get(IPC.DIFF_APPLY_HUNKS)!;
      const res = (await apply(
        {},
        { taskId: 't', snapshot: r.snapshot, selections: [pick(r, 'long.txt', [1])] },
        mh.worktreePath,
      )) as { ok: boolean };
      expect(res.ok).toBe(true);

      const target = readFileSync(join(mh.repoRoot, 'long.txt'), 'utf8');
      expect(target).toBe(mh.baseText.replace('L19\n', 'BOTTOM\n'));
      // The unselected hunk in the same file did not come across.
      expect(target).not.toContain('TOP');
    } finally {
      mh.cleanup();
    }
  });

  it('선택 전체가 원자적 — 선택 중 한 파일이 적용 불가면 나머지 파일도 미반영', async () => {
    // Diverge b.txt in the target and commit it, so it is clean (the dirty gate
    // does not fire) but no longer matches the context the worktree hunk carries.
    writeFileSync(join(scn.repoRoot, 'b.txt'), 'b1\nDIVERGED\nb3\n');
    g(scn.repoRoot, ['add', '-A']);
    g(scn.repoRoot, ['commit', '-q', '-m', 'diverge b']);

    const read = captured.get(IPC.DIFF_READ)!;
    const r = (await read({}, scn.worktreePath, '')) as {
      ok: boolean;
      files: Array<{ path: string }>;
      snapshot: DiffApplyRequest['snapshot'];
    };
    expect(r.ok).toBe(true);
    expect(r.files.map((f) => f.path)).toContain('b.txt');

    const apply = captured.get(IPC.DIFF_APPLY_HUNKS)!;
    const res = (await apply(
      {},
      {
        taskId: 't',
        snapshot: r.snapshot,
        selections: [pick(r, 'a.txt', [0]), pick(r, 'b.txt', [0])],
      },
      scn.worktreePath,
    )) as {
      ok: boolean;
      code?: string;
      failedProbes?: Array<{ path: string; applicable: boolean; alreadyApplied: boolean }>;
    };
    expect(res.ok).toBe(false);
    // Rejected by the combined --check gate, not by drift (the snapshot was read
    // after the diverging commit) and not by the dirty gate (the target is clean).
    expect(res.code).toBe('probe');
    // `probe` is also the code for the alreadyApplied early return, so pin which
    // gate fired: b.txt is reported not-applicable, and it is not already applied.
    expect(res.failedProbes?.map((p) => p.path)).toEqual(['b.txt']);
    expect(res.failedProbes?.every((p) => !p.alreadyApplied)).toBe(true);
    // a.txt would have applied on its own — the whole selection is rejected,
    // so the target is left exactly as it was.
    expect(readFileSync(join(scn.repoRoot, 'a.txt'), 'utf8')).toBe('a1\na2\na3\na4\na5\n');
  });

  it('파일마다 다른 hunk를 하나씩 골라 한 번에 채택 — 두 타겟 파일 모두 선택분만 반영', async () => {
    // The "per file, across files" path: a strict subset in each of two files,
    // adopted together. Whole-file selections would not tell the two apart.
    const mh = makeMultiHunkScenario();
    try {
      const read = captured.get(IPC.DIFF_READ)!;
      const r = (await read({}, mh.worktreePath, '')) as {
        ok: boolean;
        files: Array<{ path: string; hunks: unknown[] }>;
        snapshot: DiffApplyRequest['snapshot'];
      };
      expect(r.ok).toBe(true);
      expect(r.files.find((f) => f.path === 'long.txt')!.hunks.length).toBe(2);
      expect(r.files.find((f) => f.path === 'other.txt')!.hunks.length).toBe(2);

      const apply = captured.get(IPC.DIFF_APPLY_HUNKS)!;
      const res = (await apply(
        {},
        {
          taskId: 't',
          snapshot: r.snapshot,
          selections: [
            pick(r, 'long.txt', [0]), // top edit only
            pick(r, 'other.txt', [1]), // bottom edit only
          ],
        },
        mh.worktreePath,
      )) as { ok: boolean };
      expect(res.ok).toBe(true);

      // Each file took its own selected hunk and nothing else — a per-file
      // selection carried across files, not one selection applied to both.
      expect(readFileSync(join(mh.repoRoot, 'long.txt'), 'utf8')).toBe(
        mh.baseText.replace('L2\n', 'TOP\n'),
      );
      expect(readFileSync(join(mh.repoRoot, 'other.txt'), 'utf8')).toBe(
        mh.baseText.replace('L19\n', 'OBOTTOM\n'),
      );
    } finally {
      mh.cleanup();
    }
  });
});
