// ─── FanOutService E2E (J1 §0 성공기준 — 정상·부분 실패·멱등) + 프리플라이트 거부 ──
//
// daemon/renderer/worktrees를 fake로 주입해 시퀀스(①~⑤)·보상·멱등을 단위 검증한다.
// worktree fs 실물은 TaskWorktreeManager 테스트가 담당하므로 여기선 plan만 시뮬레이션.

import { pickFromPool, type PreparedPool } from '../fanoutAccountPool';
import { DEFAULT_FANOUT_ACCOUNT_POOL_SETTINGS } from '../../../shared/fanoutAccountPool';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import {
  FanOutService,
  FANOUT_COPY_BLOCKED_WARNING,
  buildInitialCommand,
  workerLaunchCommand,
  firstRunStuckSummary,
  WORKER_DELIVERY_PREAMBLE,
  workerTaskIdentityNote,
} from '../FanOutService';
import {
  MODEL_ENV_MARKER,
  applyWorkerPermissionFlags,
  reattachModelEnvMarker,
  splitModelEnvMarker,
  workerLaunchFlags,
  workerModeRefusal,
} from '../../../shared/workerLaunch';
import { commandChoosesModel } from '../../../shared/orchestratorRole';
import { launchLineForShell, promptFileArgument } from '../../../shared/promptFileArgument';
import { FIRST_RUN_CLEAN_READS } from '../agentFirstRun';
import type { FanOutDaemonPort, FanOutRendererPort } from '../FanOutService';
import { TaskWorktreeManager, type TaskWorktreePlan } from '../TaskWorktreeManager';
import type { ProjectConfigState } from '../../../shared/wmuxProjectConfig';
import type { Connector } from '../../../shared/botConnector';
import { clearFanoutPortReservationsForTest } from '../fanoutEnvironment';
import { WorkspacePrepCards } from '../workspacePrepCards';
import { TaskLedger } from '../../../daemon/ledger/TaskLedger';
import { setTaskLedgerForTests } from '../../deck/taskLedgerHost';
import { FanOutGuards, setFanOutGuardsForTests } from '../fanoutGuards';
import { WORKER_SLOTS_FILENAME, WorkerSlots } from '../../factory/workerSlots';
import { workerSlotStores } from '../../../test-utils/workerSlotStores';

let metaRoot: string;
let lineage: FanOutGuards;
beforeEach(() => {
  metaRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-fanout-'));
  // The service stamps each task workspace's lineage; keep that out of the
  // real wmux dir.
  lineage = new FanOutGuards({ dir: metaRoot, countLiveTasks: () => 0, ledgerTaskOwner: () => null });
  setFanOutGuardsForTests(lineage);
});
afterEach(() => {
  setFanOutGuardsForTests(null);
  fs.rmSync(metaRoot, { recursive: true, force: true });
});

/** plan 팩토리 — metaDir을 실 temp로 잡아 프롬프트 파일 쓰기가 실제로 돈다. */
function makePlan(slug: string): TaskWorktreePlan {
  return {
    repoRoot: '/repo',
    repoHash: 'hash1',
    taskSlug: slug,
    worktreePath: path.join(metaRoot, 'wt', slug),
    branch: `wtask/${slug}`,
    metaDir: path.join(metaRoot, 'meta', slug),
  };
}

/** T3 — the commit the worktrees fake reports as origin's default branch. */
const BASE_OID = 'c'.repeat(40);

/** worktrees fake — preflight/createWorktree/removeWorktree 제어. */
function makeWorktreesFake(opts?: {
  preflightFail?: string;
  createFailOn?: (taskId: string) => boolean;
}) {
  return {
    preflight: vi.fn(async (_repo: string, _title: string, taskId: string) => {
      if (opts?.preflightFail && taskId.includes('preflight')) {
        return { ok: false as const, error: opts.preflightFail };
      }
      return { ok: true as const, plan: makePlan(taskId.slice(-8)) };
    }),
    createWorktree: vi.fn(async (plan: TaskWorktreePlan) => {
      // taskId를 slug로 역추적하기 어렵지만, createFailOn은 branch로 판정.
      if (opts?.createFailOn && opts.createFailOn(plan.branch)) {
        return { ok: false as const, error: 'forced create fail' };
      }
      return { ok: true as const, worktreePath: plan.worktreePath, branch: plan.branch };
    }),
    removeWorktree: vi.fn(async () => ({ ok: true as const })),
    deleteBranchIfAt: vi.fn(async () => ({ ok: true as const })),
    resolveBase: vi.fn(async () => ({ oid: BASE_OID, ref: 'refs/remotes/origin/main' })),
  } as any;
}

/** daemon fake — mission.start/update/invite/close 스크립트. */
function makeDaemonFake(opts?: {
  startFail?: boolean;
  updateFailOn?: (taskId: string) => boolean;
  inviteFail?: boolean;
}) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  let seq = 0;
  const port: FanOutDaemonPort = {
    rpc: vi.fn(async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      if (method === 'task.mission.start') {
        if (opts?.startFail) return { ok: false, error: { code: 'X', message: 'start fail' } };
        seq++;
        return { ok: true, taskId: `wtask-t-${seq}0000000`, channelId: `ch-${seq}` };
      }
      if (method === 'task.mission.update') {
        const tid = String(params['taskId'] ?? '');
        if (opts?.updateFailOn && opts.updateFailOn(tid)) return { ok: false, error: 'update fail' };
        return { ok: true, taskId: tid };
      }
      if (method === 'a2a.channel.invite') {
        if (opts?.inviteFail) return { ok: false, error: 'invite fail' };
        return { ok: true };
      }
      if (method === 'task.mission.close') return { ok: true, taskId: params['taskId'] };
      return { ok: true };
    }),
  };
  return { port, calls };
}

/** renderer fake — spawnWorkspace가 실제 workspaceId를 회수 반환. 반환한 ptyId도
 *  기록해 FanOutService가 그 id를 결과에 무변형 전달하는지 검증 가능케 한다(F11). */
function makeRendererFake(opts?: {
  spawnFailOn?: (name: string) => boolean;
  /** Stand in for the renderer's role-binding rewrite: what it ACTUALLY launched. */
  rewriteCommand?: (p: { initialCommand: string; role?: string }) => string;
}) {
  const spawned: Array<{
    name: string;
    cwd: string;
    initialCommand: string;
    /** T2 — per-task env (WMUX_TASK_PORT) main hands the renderer. */
    env?: Record<string, string>;
    /** Per-task orchestrator role main forwards for binding resolution. */
    role?: string;
    /** main's approved custom agents (FanOutRequest.customAgents). */
    customAgents?: unknown[];
    /** The approved binding for the task's role (FanOutRequest.roleBindings). */
    roleBinding?: unknown;
    returnedPtyId?: string;
  }> = [];
  let seq = 0;
  const port: FanOutRendererPort = {
    spawnWorkspace: vi.fn(async (p) => {
      if (opts?.spawnFailOn && opts.spawnFailOn(p.name)) {
        spawned.push({ ...p });
        return { error: 'spawn fail' };
      }
      seq++;
      const ptyId = `pty-${seq}`;
      spawned.push({ ...p, returnedPtyId: ptyId });
      const rewritten = opts?.rewriteCommand?.(p);
      return {
        workspaceId: `ws-task-${seq}`,
        ptyId,
        ...(rewritten ? { initialCommand: rewritten } : {}),
      };
    }),
  };
  return { port, spawned };
}

function baseReq(overrides?: Partial<Parameters<FanOutService['start']>[0]>) {
  return {
    idempotencyKey: 'fo-key-1',
    prompt: 'Do the thing across the codebase',
    titles: ['Task A', 'Task B'],
    repoPath: '/repo',
    agentCmd: 'claude',
    verifiedWorkspaceId: 'ws-ceo',
    ...overrides,
  };
}

// #1274: the two suites below are the only ones here that exec a real shell
// (`bash -c` / `sh -c`) to prove the launch string survives an alias-expanding
// shell. Locally those tests are 8-25 ms, but the work is real-process, so it
// scales with runner load: "uses a same-shell form" took 7.4 s on windows-latest
// and blew vitest's 5 s default on a PR that never touched this code. Explicit
// generous budget for the shell-spawning suites only.
const SHELL_SPAWN_TIMEOUT_MS = 30_000;

describe('buildInitialCommand (§4 D4)', { timeout: SHELL_SPAWN_TIMEOUT_MS }, () => {
  it('§7: promptPath 없으면 agentCmd만 그대로(빈 인자로 발사하지 않는다)', () => {
    expect(buildInitialCommand('claude', undefined)).toBe('claude');
    expect(buildInitialCommand('claude')).toBe('claude');
  });

  it('puts agy\'s -i right before the prompt argument (agy refuses a positional prompt)', () => {
    expect(buildInitialCommand('agy', '/m/p.md', 'linux')).toBe("agy -i \"$(cat '/m/p.md')\"");
    expect(buildInitialCommand('agy --model gemini-3.8-flash-high', '/m/p.md', 'linux')).toBe(
      "agy --model gemini-3.8-flash-high -i \"$(cat '/m/p.md')\"",
    );
    expect(buildInitialCommand('agy', 'C:\\m\\p.md', 'win32').startsWith('agy -i "$(Get-Content -Raw')).toBe(true);
    // Already flagged, promptless, or another CLI: unchanged.
    expect(buildInitialCommand('agy --print', '/m/p.md', 'linux')).toBe("agy --print \"$(cat '/m/p.md')\"");
    expect(buildInitialCommand('agy', undefined, 'linux')).toBe('agy');
    expect(buildInitialCommand('codex', '/m/p.md', 'linux')).toBe("codex \"$(cat '/m/p.md')\"");
  });

  it('POSIX 경로 치환 명령을 만든다(경로 단일따옴표 쿼팅)', () => {
    // process.platform이 win32가 아닌 CI/로컬 기준.
    if (process.platform !== 'win32') {
      expect(buildInitialCommand('claude', '/m/prompt.md')).toBe("claude \"$(cat '/m/prompt.md')\"");
    } else {
      expect(buildInitialCommand('claude', 'C:\\m\\prompt.md')).toContain('Get-Content -Raw -Encoding UTF8 -LiteralPath');
    }
  });

  it('셸 재해석 위험 경로(공백·단일따옴표·$·백틱)를 안전하게 쿼팅한다', () => {
    if (process.platform === 'win32') {
      // PowerShell: 단일따옴표 리터럴, 내부 `'`는 `''`.
      const cmd = buildInitialCommand('claude', "C:\\a b\\it's $x`.md");
      expect(cmd.startsWith("claude \"$(Get-Content -Raw -Encoding UTF8 -LiteralPath 'C:\\a b\\it''s $x`.md' | ")).toBe(
        true,
      );
      return;
    }
    // POSIX: 각 위험 경로가 단일따옴표 리터럴 안에 담기고 `'`만 닫고-이스케이프-열기.
    expect(buildInitialCommand('claude', '/a b/prompt.md')).toBe("claude \"$(cat '/a b/prompt.md')\"");
    expect(buildInitialCommand('claude', "/a/it's.md")).toBe("claude \"$(cat '/a/it'\\''s.md')\"");
    expect(buildInitialCommand('claude', '/a/$x`y.md')).toBe("claude \"$(cat '/a/$x`y.md')\"");
  });

  it('win32 (#1490): the prompt argument stays one quoted word the flag appender leaves intact', () => {
    // The quote character inside the PowerShell stage is spelled [char]34 / \x22:
    // a literal `"` would end the `"$(…)"` word early for the launch-line
    // tokenizers. The real-shell behaviour is FanOutService.powershell.runtime.test.ts.
    const cmd = buildInitialCommand('claude', "C:\\a b\\it's.md", 'win32');
    expect(cmd.startsWith('claude "$(')).toBe(true);
    expect(cmd.endsWith(')"')).toBe(true);
    expect(cmd.slice('claude "'.length, -1)).not.toContain('"');
    expect(applyWorkerPermissionFlags(cmd, 'auto')).toBe(`${cmd} ${workerLaunchFlags('auto')}`);
    expect(commandChoosesModel(cmd)).toBe(false);
  });

  it('win32 (#3574): a .cmd launcher is built like any other; its PowerShell pane gets the prompt file\'s path', () => {
    const cmd = buildInitialCommand('codex.cmd', 'C:\\w\\.meta\\t-1\\prompt.md', 'win32');
    expect(cmd).toBe(`codex.cmd ${promptFileArgument('C:\\w\\.meta\\t-1\\prompt.md', 'win32')}`);
    const line = `${launchLineForShell(cmd, 'powershell.exe', 'win32')} ${workerLaunchFlags('auto')}`;
    expect(line).toBe(`codex.cmd "Read your task from this file and follow it: C:/w/.meta/t-1/prompt.md" ${workerLaunchFlags('auto')}`);
    expect(launchLineForShell(buildInitialCommand('codex', 'C:\\w\\.meta\\t-1\\prompt.md', 'win32'), 'powershell.exe', 'win32')).toContain('Get-Content');
  });

  it('POSIX: 실제 sh -c 왕복에서 파일 내용이 argv로 실린다(재해석 없음)', () => {
    if (process.platform === 'win32') return;
    // 공백·$·백틱·단일따옴표를 모두 담은 경로에 프롬프트 파일을 쓰고,
    // buildInitialCommand의 `cat` 부분만 떼어 sh로 왕복해 argv 안전성을 확증한다.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wm f$`'-"));
    const promptFile = path.join(dir, "pr'ompt $x`.md");
    const body = 'PROMPT BODY WITH $VAR `backtick` and spaces';
    fs.writeFileSync(promptFile, body, 'utf8');
    try {
      // agentCmd를 printf로 두면 "$(cat '...')"가 printf의 argv로 실려 그대로 출력된다.
      // 셸이 경로를 재해석하면 cat이 실패하거나 다른 파일을 읽어 body와 어긋난다.
      const cmd = buildInitialCommand("printf '%s'", promptFile);
      const out = execFileSync('sh', ['-c', cmd], { encoding: 'utf8' });
      expect(out).toBe(body);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── F15: the worker's model is wmux's decision, not the login shell's ─────────

describe('workerLaunchCommand (F15)', { timeout: SHELL_SPAWN_TIMEOUT_MS }, () => {
  const POSIX = { platform: 'darwin' as NodeJS.Platform };

  it('neutralises a shell-exported ANTHROPIC_MODEL for a plain claude worker', () => {
    // The command is TYPED into the pane's interactive login shell, so ~/.zshrc
    // has already re-exported ANTHROPIC_MODEL by then; only a prefix on the line
    // itself runs late enough to win.
    const launch = workerLaunchCommand('claude', '/m/prompt.md', POSIX);
    expect(launch.command).toBe(`${MODEL_ENV_MARKER}claude "$(cat '/m/prompt.md')"`);
    expect(launch.neutralisedModelEnv).toBe(true);
  });

  it('uses a same-shell form, so an aliased claude still resolves', () => {
    // `env -u VAR claude` execs a BINARY: after `claude migrate-installer` many
    // machines have only `alias claude=~/.claude/local/claude` and that form dies
    // with "env: claude: No such file or directory".
    const cmd = workerLaunchCommand('claude', undefined, POSIX).command;
    expect(cmd.startsWith('env ')).toBe(false);
    expect(cmd).toContain('unset ANTHROPIC_MODEL; ');
  });

  // POSIX-only: this is the POSIX launch form, which a Windows pane never runs,
  // and spawning `bash` on windows-latest blew even a 30 s budget without saying
  // anything about the command. The string assertions above run everywhere.
  it.skipIf(process.platform === 'win32')('an alias-expanding bash runs the aliased claude', () => {
    // The alias-carrying shell really does expand the word after the `;` — an
    // `env -u` form would have looked for a BINARY that is not on PATH at all.
    const cmd = workerLaunchCommand('claude', undefined, POSIX).command;
    const script = ['shopt -s expand_aliases', "alias claude='printf ALIASED'", cmd].join('\n');
    expect(execFileSync('bash', ['-c', script], { encoding: 'utf8' })).toBe('ALIASED');
  });

  it('stands down when a gateway is routing claude (ANTHROPIC_BASE_URL set)', () => {
    // A gateway operator NEEDS their model name: unset it and claude asks the
    // gateway for a default claude-* model it does not serve. The test is in the
    // PANE's shell, not in main — main's process.env is not the environment that
    // has the problem (Finder-launched wmux inherits none of it).
    const cmd = workerLaunchCommand('claude', '/m/prompt.md', POSIX).command.replace(
      /claude "\$\(cat[^)]*\)"$/,
      'printf %s "${ANTHROPIC_MODEL-<unset>}"',
    );
    const withGateway = execFileSync('sh', ['-c', cmd], {
      encoding: 'utf8',
      env: { ...process.env, ANTHROPIC_BASE_URL: 'https://gw.example', ANTHROPIC_MODEL: 'glm-5.3' },
    });
    expect(withGateway).toBe('glm-5.3');
    const withoutGateway = execFileSync('sh', ['-c', cmd], {
      encoding: 'utf8',
      env: { ...process.env, ANTHROPIC_BASE_URL: '', ANTHROPIC_MODEL: 'glm-5.3' },
    });
    expect(withoutGateway).toBe('<unset>');
  });

  it('leaves the quoting of the prompt path byte-identical', () => {
    const nasty = "/a b/it's $x`y.md";
    const launch = workerLaunchCommand('claude', nasty, POSIX);
    expect(launch.command.endsWith(buildInitialCommand('claude', nasty, 'darwin'))).toBe(true);
    // …and the shell really hands the file body to argv, marker included.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-launch-'));
    try {
      const promptFile = path.join(dir, "a b/it's $x`y.md");
      fs.mkdirSync(path.dirname(promptFile), { recursive: true });
      const body = 'do the thing "$(rm -rf /)" `boom`';
      fs.writeFileSync(promptFile, body, 'utf8');
      const cmd = MODEL_ENV_MARKER + buildInitialCommand("printf '%s'", promptFile, 'darwin');
      expect(execFileSync('sh', ['-c', cmd], { encoding: 'utf8' })).toBe(body);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves a command that already chooses a model alone', () => {
    for (const cmd of ['claude --model opus', 'claude --model=opus', 'claude -m opus']) {
      const launch = workerLaunchCommand(cmd, '/m/prompt.md', POSIX);
      expect(launch.neutralisedModelEnv).toBe(false);
      expect(splitModelEnvMarker(launch.command).marker).toBe('');
    }
  });

  it('leaves a non-claude launcher alone — no other agent reads the variable', () => {
    const launch = workerLaunchCommand('codex', '/m/prompt.md', POSIX);
    expect(launch.command).toBe("codex \"$(cat '/m/prompt.md')\"");
    expect(launch.neutralisedModelEnv).toBe(false);
  });

  it('does NOT stand down for a roled task — main cannot see the binding', () => {
    // "has a role" is not "has a model": an unbound role, or one bound to an
    // agent with no model, injects no --model at all. The renderer decides,
    // where the binding actually resolves.
    const launch = workerLaunchCommand('claude', '/m/prompt.md', POSIX);
    expect(launch.neutralisedModelEnv).toBe(true);
  });

  it('refuses anything but a single simple command, and says why', () => {
    // A claude launch the marker would change the meaning of: `unset X; a && b`
    // leaves `b` running with the variable unset in a way nobody wrote.
    for (const cmd of ['claude && echo hi', 'claude | tee log', 'claude `hostname`']) {
      const launch = workerLaunchCommand(cmd, '/m/prompt.md', POSIX);
      expect(launch.neutralisedModelEnv).toBe(false);
      expect(splitModelEnvMarker(launch.command).marker).toBe('');
      expect(launch.note).toContain('simple command');
    }
    // …and a form whose first token is not the launcher at all never gets as
    // far as that question: the stem is `a` / `FOO=1` / `claude;`, none of which
    // is an agent wmux knows, so the command is left alone with nothing to say.
    for (const cmd of ['a | claude', 'FOO=1 claude', 'claude; echo hi']) {
      const launch = workerLaunchCommand(cmd, '/m/prompt.md', POSIX);
      expect(launch.neutralisedModelEnv).toBe(false);
      expect(splitModelEnvMarker(launch.command).marker).toBe('');
    }
  });

  it('says so instead of emitting a POSIX-only marker on win32', () => {
    const launch = workerLaunchCommand('claude', 'C:\\m\\prompt.md', { platform: 'win32' });
    expect(launch.neutralisedModelEnv).toBe(false);
    expect(launch.note).toContain('win32');
  });

  it('still works for the "environment only" launch with no prompt file', () => {
    expect(workerLaunchCommand('claude', undefined, POSIX).command).toBe(`${MODEL_ENV_MARKER}claude`);
  });
});

describe('firstRunStuckSummary (F15)', () => {
  it('names the model and the shell profile when nothing was neutralised', () => {
    const s = firstRunStuckSummary({ headline: 'selected-model error', reason: 'model', model: 'glm-5.3' });
    expect(s).toContain('glm-5.3');
    expect(s).toContain('/model <model>');
    expect(s).toContain('shell profile');
  });

  it('exonerates the shell profile when the launch already unset the variable', () => {
    const s = firstRunStuckSummary(
      { headline: 'selected-model error', reason: 'model', model: 'glm-5.3' },
      { neutralisedModelEnv: true },
    );
    expect(s).toContain('ANTHROPIC_BASE_URL');
    expect(s).not.toContain('shell profile');
  });

  it('names the agent whose trust dialog it is, once', () => {
    expect(firstRunStuckSummary({ headline: 'workspace trust dialog', reason: 'trust' })).toBe(
      "worker is waiting on Claude Code's workspace trust dialog; it needs a keypress in the pane",
    );
    expect(firstRunStuckSummary({ headline: 'folder trust dialog', reason: 'trust' }, { agent: 'gemini' })).toBe(
      "worker is waiting on Gemini CLI's folder trust dialog; it needs a keypress in the pane",
    );
    expect(firstRunStuckSummary({ headline: 'folder trust dialog', reason: 'trust' }, { agent: 'qwen' })).toBe(
      "worker is waiting on Qwen Code's folder trust dialog; it needs a keypress in the pane",
    );
  });

  it('still asks for a keypress on a menu the watch could not clear', () => {
    expect(firstRunStuckSummary({ headline: 'fullscreen renderer upsell', reason: 'unanswered' })).toContain(
      'keypress',
    );
  });
});

describe('T3 worktree base — one fetch per fan-out, OID pinned, warning surfaced', () => {
  it('resolves the base once for N tasks, hands every createWorktree the same OID, and stamps it', async () => {
    const worktrees = makeWorktreesFake();
    const daemon = makeDaemonFake();
    const svc = new FanOutService({ daemon: daemon.port, renderer: makeRendererFake().port, worktrees });
    const res = await svc.start(baseReq({ titles: ['a', 'b', 'c'] }));
    expect(res.ok).toBe(true);
    expect(worktrees.resolveBase).toHaveBeenCalledTimes(1);
    expect(worktrees.resolveBase).toHaveBeenCalledWith('/repo');
    expect(worktrees.createWorktree).toHaveBeenCalledTimes(3);
    for (const call of worktrees.createWorktree.mock.calls) {
      expect(call[1]).toBe(BASE_OID);
    }
    // The stamp is what task-mode diffs read the base from.
    for (const t of res.tasks) {
      const stamp = JSON.parse(fs.readFileSync(path.join(metaRoot, 'meta', t.taskId!.slice(-8), 'task.json'), 'utf8'));
      expect(stamp.baseOid).toBe(BASE_OID);
    }
    expect(res.warnings).toBeUndefined();
    expect(daemon.calls.some((c) => c.method === 'a2a.channel.post')).toBe(false);
  });

  it('a base warning rides a still-successful result and is posted to every mission channel', async () => {
    const worktrees = makeWorktreesFake();
    const warning = 'git fetch origin main failed (offline); tasks branched from the local HEAD';
    worktrees.resolveBase = vi.fn(async () => ({ warning }));
    const daemon = makeDaemonFake();
    const svc = new FanOutService({ daemon: daemon.port, renderer: makeRendererFake().port, worktrees });
    const res = await svc.start(baseReq());
    expect(res.ok).toBe(true);
    expect(res.warnings).toEqual([warning]);
    for (const call of worktrees.createWorktree.mock.calls) {
      expect(call[1]).toBeUndefined();
    }
    for (const t of res.tasks) {
      const stamp = JSON.parse(fs.readFileSync(path.join(metaRoot, 'meta', t.taskId!.slice(-8), 'task.json'), 'utf8'));
      expect(stamp.baseOid).toBeUndefined();
    }
    const posts = daemon.calls.filter((c) => c.method === 'a2a.channel.post');
    expect(posts.map((p) => p.params['channelId'])).toEqual(['ch-1', 'ch-2']);
    for (const p of posts) {
      expect(p.params['text']).toContain(warning);
      expect(p.params['verifiedWorkspaceId']).toBe('ws-ceo');
    }
  });

  it("names a reporting tool the launcher's own deny keeps from a task, with wmux's names only", async () => {
    // The renderer launched task 2 from a launcher that denies a reporting
    // tool (by its server's rule); task 1's launcher denies only shells.
    const launchers = ['claude --disallowedTools Bash', 'claude --disallowedTools mcp__wmux'];
    let n = 0;
    const renderer = makeRendererFake({
      // As the renderer does: the model marker (POSIX) comes off first and goes back on last.
      rewriteCommand: (p) => {
        const { marker, command } = splitModelEnvMarker(p.initialCommand);
        const applied = applyWorkerPermissionFlags(command.replace(/^claude/, launchers[n++]), 'auto');
        return reattachModelEnvMarker(marker, applied, undefined).command;
      },
    });
    const svc = new FanOutService({ daemon: makeDaemonFake().port, renderer: renderer.port, worktrees: makeWorktreesFake() });
    const res = await svc.start(baseReq());
    expect(res.ok).toBe(true);
    expect(res.warnings).toEqual([
      'task 2: its launch line denies mcp__wmux__ledger_update, mcp__wmux__task_push, mcp__wmux__task_fetch, mcp__wmux__channel_read, ' +
        'mcp__wmux__channel_unread, mcp__wmux__channel_ack, mcp__wmux__a2a_task_query, mcp__wmux__a2a_whoami, which a worker reports with; ' +
        'the deny stays, so this task may not report its progress or result',
    ]);
  });

  it("carries a launcher refusal into the fan-out result as the task's error", async () => {
    // As spawnWorkspace does (useRpcBridge): the refusal is read before the
    // flags are applied, and a refused task starts nothing.
    const daemon = makeDaemonFake();
    const port: FanOutRendererPort = {
      spawnWorkspace: vi.fn(async (p) => {
        const { command } = splitModelEnvMarker(p.initialCommand);
        const refusal = workerModeRefusal(command.replace(/^claude/, 'claude --disallowedTools Bash "Fix the tests"'), 'auto');
        return refusal ? { error: `fanout.spawnWorkspace: ${refusal}` } : { workspaceId: 'ws-task-1', ptyId: 'pty-1' };
      }),
    };
    const svc = new FanOutService({ daemon: daemon.port, renderer: port, worktrees: makeWorktreesFake() });
    const res = await svc.start(baseReq({ titles: ['only'] }));
    expect(res.ok).toBe(false);
    expect(res.tasks).toHaveLength(1);
    expect(res.tasks[0].ok).toBe(false);
    expect(res.tasks[0].error).toMatch(/^renderer spawn failed: fanout\.spawnWorkspace: the launch line has a word right after its --disallowedTools rules/);
    expect(res.tasks[0].error).toContain('Put the deny rules last on the launch line');
    expect(res.tasks[0].error).not.toContain('Fix the tests');
  });

  it('a base refused for submodules/LFS refuses the whole fan-out before any task exists', async () => {
    const worktrees = makeWorktreesFake();
    worktrees.resolveBase = vi.fn(async () => ({ error: 'the base refs/remotes/origin/main contains submodules' }));
    const daemon = makeDaemonFake();
    const svc = new FanOutService({ daemon: daemon.port, renderer: makeRendererFake().port, worktrees });
    const res = await svc.start(baseReq());
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/submodules/);
    expect(res.tasks).toEqual([]);
    expect(daemon.calls).toHaveLength(0);
  });

  it('a refused preflight never fetches', async () => {
    const worktrees = makeWorktreesFake({ preflightFail: 'not a git repository' });
    const svc = new FanOutService({ daemon: makeDaemonFake().port, renderer: makeRendererFake().port, worktrees });
    const res = await svc.start(baseReq());
    expect(res.ok).toBe(false);
    expect(worktrees.resolveBase).not.toHaveBeenCalled();
  });
});

describe('each task\'s launch generation (#2393)', () => {
  const slotStores = workerSlotStores();
  afterEach(() => slotStores.settle());

  function launches(dir: string): WorkerSlots {
    const s = new WorkerSlots(path.join(dir, 'factory', WORKER_SLOTS_FILENAME), () => [], () => undefined);
    slotStores.track(s);
    s.load();
    return s;
  }

  it('records each task\'s launch before its spawn, and its workspace stamp names the task', async () => {
    const slots = launches(metaRoot);
    const renderer = makeRendererFake();
    const svc = new FanOutService({ daemon: makeDaemonFake().port, renderer: renderer.port, worktrees: makeWorktreesFake(), launches: slots });
    const res = await svc.start(baseReq());
    for (const t of res.tasks) {
      expect(slots.launchOf(t.taskId as string)).toMatchObject({ gen: 1, state: 'launched', origin: 'owner', ownerWorkspaceId: 'ws-ceo' });
      expect(slots.paneOf(t.ptyId as string)).toEqual({ taskId: t.taskId, gen: 1, workspaceId: t.workspaceId });
      expect(lineage.taskOfWorkspace(t.workspaceId as string)).toEqual({ taskId: t.taskId, gen: 1 });
    }
    // Each spawn carries its launch to the pane's create.
    expect(renderer.spawned.map((p) => (p as { fanoutLaunch?: unknown }).fanoutLaunch)).toEqual(res.tasks.map((t) => ({ taskId: t.taskId, gen: 1 })));
  });

  it('books the account pool\'s pick in each launch record, hands it to mayLaunch, and a pick refusal launches nothing', async () => {
    const slots = launches(metaRoot);
    const seen: Array<{ index: number; accountId?: string } | undefined> = [];
    const picks = ['acc-a', 'default'];
    const svc = new FanOutService({ daemon: makeDaemonFake().port, renderer: makeRendererFake().port, worktrees: makeWorktreesFake(), launches: slots });
    const res = await svc.start(baseReq({
      accountPick: { prepare: async () => undefined, pick: ({ index }) => ({ accountId: picks[index] }) },
      mayLaunch: (task) => { seen.push(task); return null; },
    }));
    expect(res.tasks.map((t) => slots.launchOf(t.taskId as string)?.accountId)).toEqual(picks);
    expect(seen.map((t) => t?.accountId).sort()).toEqual([...picks].sort());

    const renderer = makeRendererFake();
    const refused = new FanOutService({ daemon: makeDaemonFake().port, renderer: renderer.port, worktrees: makeWorktreesFake(), launches: launches(fs.mkdtempSync(path.join(metaRoot, 'pool-'))) });
    const out = await refused.start(baseReq({ idempotencyKey: 'k-pool-refused', accountPick: { prepare: async () => undefined, pick: () => ({ refusal: 'fan-out account pool: every account of the pool is out of quota.' }) } }));
    expect(renderer.port.spawnWorkspace).not.toHaveBeenCalled();
    for (const t of out.tasks) expect(t.error).toMatch(/not launched: fan-out account pool/);
  });

  it('spreads one fan-out\'s workers evenly over the pool, each picked and booked at its launch', async () => {
    const slots = launches(metaRoot);
    const pool: PreparedPool = { settings: { ...DEFAULT_FANOUT_ACCOUNT_POOL_SETTINGS, enabled: true }, group: '', members: [{ id: 'acc-a', configDir: null }, { id: 'acc-b', configDir: null }] };
    const svc = new FanOutService({ daemon: makeDaemonFake().port, renderer: makeRendererFake().port, worktrees: makeWorktreesFake(), launches: slots });
    const res = await svc.start(baseReq({
      titles: ['t1', 't2', 't3', 't4'],
      accountPick: { prepare: async () => undefined, pick: () => {
        const p = pickFromPool(pool, { host: null, slots, holdFor: () => null, workerMayRun: () => true });
        return p.kind === 'pick' ? { accountId: p.accountId } : { refusal: 'none' };
      } },
    }));
    const counts = new Map<string, number>();
    for (const t of res.tasks) { const a = slots.launchOf(t.taskId as string)?.accountId as string; counts.set(a, (counts.get(a) ?? 0) + 1); }
    expect(Object.fromEntries(counts)).toEqual({ 'acc-a': 2, 'acc-b': 2 });
  });

  it('a respawn of a pool task resumes on its account, or is held while that account is out', async () => {
    const slots = launches(metaRoot);
    slots.beginLaunch({ taskId: 'wtask-p', origin: 'bot', botId: 'bot-0000000a', ownerWorkspaceId: 'ws-ceo', accountId: 'default' });
    const svc = new FanOutService({ daemon: makeDaemonFake().port, renderer: makeRendererFake().port, worktrees: makeWorktreesFake(), launches: slots });
    const input = { ownerWorkspaceId: 'ws-ceo', botId: 'bot-0000000a', taskId: 'wtask-p', title: 'p', cwd: metaRoot, command: 'claude --resume x', workerPermissionMode: 'manual' as const, tainted: false };
    expect('workspaceId' in (await svc.spawnBotTaskPane(input))).toBe(true);
    expect(slots.launchOf('wtask-p')).toMatchObject({ gen: 2, accountId: 'default' });
  });

  it('a launch that cannot be recorded is not spawned', async () => {
    const renderer = makeRendererFake();
    const svc = new FanOutService({
      daemon: makeDaemonFake().port,
      renderer: renderer.port,
      worktrees: makeWorktreesFake(),
      launches: { beginLaunch: () => { throw new Error('the task\'s launch could not be recorded: disk full'); }, launched: () => true, released: () => true },
    });
    const res = await svc.start(baseReq());
    expect(renderer.port.spawnWorkspace).not.toHaveBeenCalled();
    for (const t of res.tasks) expect(t.error).toMatch(/not launched: the task's launch could not be recorded/);
  });

  it('a respawn is the task\'s next generation; a failed one is released', async () => {
    const slots = launches(metaRoot);
    slots.beginLaunch({ taskId: 'wtask-x', origin: 'bot', botId: 'bot-0000000a', ownerWorkspaceId: 'ws-ceo' });
    const renderer = makeRendererFake();
    const svc = new FanOutService({ daemon: makeDaemonFake().port, renderer: renderer.port, worktrees: makeWorktreesFake(), launches: slots });
    const input = { ownerWorkspaceId: 'ws-ceo', botId: 'bot-0000000a', taskId: 'wtask-x', title: 'x', cwd: metaRoot, command: 'claude', workerPermissionMode: 'manual' as const, tainted: false };
    const r = await svc.spawnBotTaskPane(input);
    expect('workspaceId' in r && lineage.taskOfWorkspace(r.workspaceId)).toEqual({ taskId: 'wtask-x', gen: 2 });
    expect(slots.launchOf('wtask-x')).toMatchObject({ gen: 2, state: 'launched' });
    const failing = new FanOutService({ daemon: makeDaemonFake().port, renderer: makeRendererFake({ spawnFailOn: () => true }).port, worktrees: makeWorktreesFake(), launches: slots });
    expect('error' in (await failing.spawnBotTaskPane(input))).toBe(true);
    expect(slots.launchOf('wtask-x')).toMatchObject({ gen: 3, state: 'released' });
  });

  it('a respawned signed-in task\'s new stamp keeps its gateway connections', async () => {
    const slots = launches(metaRoot);
    slots.beginLaunch({ taskId: 'wtask-g', origin: 'bot', botId: 'bot-0000000a', ownerWorkspaceId: 'ws-ceo' });
    const svc = new FanOutService({ daemon: makeDaemonFake().port, renderer: makeRendererFake().port, worktrees: makeWorktreesFake(), launches: slots });
    const gmail = { id: 'con-0000000a', name: 'gmail', transport: 'http', remote: { url: 'https://mcp.example.com', headers: {} }, secrets: [], tools: { mode: 'all' }, scope: { kind: 'all' }, offFor: [], enabled: true, createdAt: 0, updatedAt: 0 } as unknown as Connector;
    const r = await svc.spawnBotTaskPane({ ownerWorkspaceId: 'ws-ceo', botId: 'bot-0000000a', taskId: 'wtask-g', title: 'g', cwd: metaRoot, command: 'claude', workerPermissionMode: 'manual', tainted: true, connectors: [gmail], gatewayConnectors: ['gmail'] });
    expect('workspaceId' in r && lineage.lineageFor([r.workspaceId])[r.workspaceId]?.origin).toMatchObject({ kind: 'bot', gatewayConnectors: ['gmail'] });
  });
});

describe('depth-1 lineage stamp', () => {
  it('asks the renderer to stamp each task workspace with its owner before launch, and confirms it main-side', async () => {
    const daemon = makeDaemonFake();
    const renderer = makeRendererFake();
    const svc = new FanOutService({ daemon: daemon.port, renderer: renderer.port, worktrees: makeWorktreesFake() });
    const res = await svc.start(baseReq());
    expect(res.ok).toBe(true);
    for (const p of renderer.spawned) expect((p as { fanoutTaskOf?: string }).fanoutTaskOf).toBe('ws-ceo');
    for (const t of res.tasks) expect(lineage.fanoutOwnerOf(t.workspaceId!)).toBe('ws-ceo');
  });

  it('hands every task the one origin resolved at request time — even when the first spawn fails', async () => {
    // The requester was resolved once, before the fan-out ran. Every spawn
    // carries exactly that origin: the service never asks the renderer to
    // re-resolve a ptyId, so a pane that closes mid-fan-out cannot move its
    // tasks to whichever pane holds that ptyId next.
    const origin = { kind: 'pane' as const, paneId: 'p74', surfaceId: 's74', label: 'w115-74' };
    const renderer = makeRendererFake({ spawnFailOn: (name) => name.endsWith('A') });
    const res = await new FanOutService({ daemon: makeDaemonFake().port, renderer: renderer.port, worktrees: makeWorktreesFake() })
      .start({ ...baseReq(), titles: ['A', 'B', 'C'], idempotencyKey: 'k-pane', caller: origin });
    expect(renderer.spawned).toHaveLength(3);
    for (const p of renderer.spawned) {
      expect((p as { fanoutOrigin?: unknown }).fanoutOrigin).toEqual(origin);
      expect(p).not.toHaveProperty('fanoutCaller');
    }
    // …and main's confirming re-mark stamps that same origin.
    for (const t of res.tasks.filter((x) => x.workspaceId)) {
      expect(lineage.lineageFor([t.workspaceId!])[t.workspaceId!].origin).toEqual(origin);
    }

    // No resolvable requester: no task carries one.
    const none = makeRendererFake();
    await new FanOutService({ daemon: makeDaemonFake().port, renderer: none.port, worktrees: makeWorktreesFake() })
      .start({ ...baseReq(), idempotencyKey: 'k-none' });
    for (const p of none.spawned) expect(p).not.toHaveProperty('fanoutOrigin');
  });

  it('stamps a GUI or orchestrator origin main-side without replacing a recorded one', async () => {

    const gui = makeRendererFake();
    const res = await new FanOutService({ daemon: makeDaemonFake().port, renderer: gui.port, worktrees: makeWorktreesFake() })
      .start({ ...baseReq(), idempotencyKey: 'k-gui', caller: { kind: 'gui' } });
    const ids = res.tasks.map((t) => t.workspaceId!);
    for (const id of ids) expect(lineage.lineageFor([id])[id].origin).toEqual({ kind: 'gui' });

    // A pane origin the renderer stamped first survives the service's re-mark.
    lineage.markTask('ws-pre', 'ws-ceo', { kind: 'pane', paneId: 'p74', label: 'w115-74' });
    lineage.markTask('ws-pre', 'ws-ceo', { kind: 'orchestrator' });
    expect(lineage.lineageFor(['ws-pre'])['ws-pre'].origin).toEqual({ kind: 'pane', paneId: 'p74', label: 'w115-74' });
  });

  it('hands the renderer the operator\'s worker permission mode for every task', async () => {
    const renderer = makeRendererFake();
    const svc = new FanOutService({
      daemon: makeDaemonFake().port,
      renderer: renderer.port,
      worktrees: makeWorktreesFake(),
      workerPermissionMode: () => 'acceptEdits',
    });
    await svc.start(baseReq());
    expect(renderer.spawned.map((p) => (p as { workerPermissionMode?: string }).workerPermissionMode)).toEqual([
      'acceptEdits',
      'acceptEdits',
    ]);
  });

  it('uses the mode the caller read (the one it audited), reading the store at most once per run', async () => {
    const renderer = makeRendererFake();
    const read = vi.fn(() => 'acceptEdits' as const);
    const svc = new FanOutService({
      daemon: makeDaemonFake().port,
      renderer: renderer.port,
      worktrees: makeWorktreesFake(),
      workerPermissionMode: read,
    });
    await svc.start(baseReq({ workerPermissionMode: 'bypassPermissions' }));
    expect(read).not.toHaveBeenCalled();
    expect(renderer.spawned.map((p) => (p as { workerPermissionMode?: string }).workerPermissionMode)).toEqual([
      'bypassPermissions',
      'bypassPermissions',
    ]);
    await svc.start(baseReq({ idempotencyKey: 'fo-key-2' }));
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('releases its in-flight live-cap booking one task at a time', async () => {
    const settled = vi.spyOn(lineage, 'taskSettled');
    const svc = new FanOutService({
      daemon: makeDaemonFake().port,
      renderer: makeRendererFake({ spawnFailOn: (name) => name.includes('Task B') }).port,
      worktrees: makeWorktreesFake(),
    });
    await svc.start(baseReq());
    // Once per task, the failed one included.
    expect(settled).toHaveBeenCalledTimes(2);
    // Each with its task, so the booking that task held is the one dropped.
    for (const [key, taskId] of settled.mock.calls) {
      expect(key).toBe('fo-key-1');
      expect(taskId).toMatch(/\S/);
    }
  });
});

describe('§0 E2E 정상 — N=2 전부 성공', () => {
  it('①~⑤ 시퀀스가 태스크당 한 번씩 돌고 물질화·invite가 성립한다', async () => {
    const daemon = makeDaemonFake();
    const renderer = makeRendererFake();
    const worktrees = makeWorktreesFake();
    const svc = new FanOutService({ daemon: daemon.port, renderer: renderer.port, worktrees });

    const res = await svc.start(baseReq());
    expect(res.ok).toBe(true);
    expect(res.tasks).toHaveLength(2);
    for (const t of res.tasks) {
      expect(t.ok).toBe(true);
      expect(t.taskId).toBeTruthy();
      expect(t.workspaceId).toBeTruthy();
      expect(t.channelDisconnected).toBe(false);
      // J3 §3·F11: spawn이 반환한 ptyId가 결과에 그대로 실린다(변형 없음). 이 ptyId는
      // pty.create의 세션 id와 동일하고 onExhausted가 그 sessionId로 발화하므로,
      // 여기서의 무변형 전달이 재발사 레지스트리 조회(ptyId===sessionId) 계약의 근거다.
      expect(t.ptyId).toBe(renderer.spawned[t.index]?.returnedPtyId);
      // F2: 재발사가 재전송할 initialCommand도 결과에 실린다(원문 프롬프트 아님).
      expect(t.initialCommand).toMatch(/prompt\.md/);
      // J3 §1 CL5: task.json 스탬프가 metaDir에 각인된다(GC 이후 역추적 정본).
      const slug = t.taskId!.slice(-8);
      const stampPath = path.join(metaRoot, 'meta', slug, 'task.json');
      expect(fs.existsSync(stampPath)).toBe(true);
      const stamp = JSON.parse(fs.readFileSync(stampPath, 'utf8')) as { taskId: string; title: string; createdAt: number };
      expect(stamp.taskId).toBe(t.taskId);
      expect(stamp.title).toBe(t.title);
      expect(typeof stamp.createdAt).toBe('number');
    }
    // mission.start·update 각 2회, invite 2회.
    const methods = daemon.calls.map((c) => c.method);
    expect(methods.filter((m) => m === 'task.mission.start')).toHaveLength(2);
    expect(methods.filter((m) => m === 'task.mission.update')).toHaveLength(2);
    expect(methods.filter((m) => m === 'a2a.channel.invite')).toHaveLength(2);
    // spawn cwd=worktreePath, initialCommand는 프롬프트 파일 경로 치환.
    expect(renderer.spawned).toHaveLength(2);
    for (const s of renderer.spawned) {
      expect(s.cwd.replace(/\\/g, '/')).toContain('/wt/');
      expect(s.initialCommand).toMatch(/prompt\.md/);
      // 프롬프트 파일이 실제로 worktree 밖 metaDir에 쓰였다. buildInitialCommand는
      // POSIX(cat '…')·win32(-LiteralPath '…') 둘 다 경로를 단일따옴표로 감싸므로
      // 선행 '/' 가정 없이 따옴표 안쪽만 뽑는다(win32는 'C:\…prompt.md'로 시작).
      const promptFile = s.initialCommand.match(/'([^']*prompt\.md)'/)?.[1];
      expect(promptFile && fs.existsSync(promptFile)).toBeTruthy();
      expect(promptFile?.replace(/\\/g, '/')).toContain('/meta/'); // worktree 밖
    }
  });

  it('태스크별 프롬프트가 공통 프롬프트와 결합돼 태스크마다 다른 prompt.md로 쓰인다', async () => {
    const renderer = makeRendererFake();
    const svc = new FanOutService({
      daemon: makeDaemonFake().port,
      renderer: renderer.port,
      worktrees: makeWorktreesFake(),
    });
    const res = await svc.start(
      baseReq({ prompt: 'SHARED CONTEXT', taskPrompts: ['do login page', 'do settings page'] }),
    );
    expect(res.ok).toBe(true);
    const bodies = renderer.spawned.map((s) => {
      const promptFile = s.initialCommand.match(/'([^']*prompt\.md)'/)?.[1];
      return fs.readFileSync(promptFile!, 'utf8');
    });
    // A3: 호출자 프롬프트는 그대로 앞에 오고, 배달 계약문이 뒤에 붙는다.
    const note = (k: number) => workerTaskIdentityNote(res.tasks[k].taskId!, res.tasks[k].channelId!);
    expect(bodies[0]).toBe('SHARED CONTEXT\n\ndo login page' + WORKER_DELIVERY_PREAMBLE + note(0));
    expect(bodies[1]).toBe('SHARED CONTEXT\n\ndo settings page' + WORKER_DELIVERY_PREAMBLE + note(1));
  });

  it('공통 프롬프트가 비어도 태스크별 프롬프트만으로 스폰된다', async () => {
    const renderer = makeRendererFake();
    const svc = new FanOutService({
      daemon: makeDaemonFake().port,
      renderer: renderer.port,
      worktrees: makeWorktreesFake(),
    });
    const res = await svc.start(baseReq({ prompt: '', taskPrompts: ['task A only', 'task B only'] }));
    expect(res.ok).toBe(true);
    const bodies = renderer.spawned.map((s) => {
      const promptFile = s.initialCommand.match(/'([^']*prompt\.md)'/)?.[1];
      return fs.readFileSync(promptFile!, 'utf8');
    });
    expect(bodies).toEqual([
      'task A only' + WORKER_DELIVERY_PREAMBLE + workerTaskIdentityNote(res.tasks[0].taskId!, res.tasks[0].channelId!),
      'task B only' + WORKER_DELIVERY_PREAMBLE + workerTaskIdentityNote(res.tasks[1].taskId!, res.tasks[1].channelId!),
    ]);
    // The worker is told its own task id: it never has to look the task up.
    expect(bodies[0]).toContain(`task_id\` **${res.tasks[0].taskId}**`);
  });

  it('a bot\'s worker is told how its branch is published: task_push, not git push', async () => {
    const renderer = makeRendererFake();
    const svc = new FanOutService({ daemon: makeDaemonFake().port, renderer: renderer.port, worktrees: makeWorktreesFake() });
    const res = await svc.start(baseReq({ prompt: 'fix', titles: ['Task A'], caller: { kind: 'bot', botId: 'bot-0a1b2c3d', tainted: false } }));
    expect(res.ok).toBe(true);
    const body = fs.readFileSync(renderer.spawned[0].initialCommand.match(/'([^']*prompt\.md)'/)![1], 'utf8');
    const branch = res.tasks[0].branch!;
    expect(branch).toBeTruthy();
    expect(body).toContain('publish it with the `task_push` tool');
    expect(body).toContain(`gh pr create --head ${branch}`);
    // Fresh main or a conflict: main fetches, the worker merges.
    expect(body).toContain('run the `task_fetch` tool');
    expect(body).toContain('`git merge origin/<default branch>`');
    expect(body).toContain('Never ask for credentials to fetch.');
    expect(body.endsWith(workerTaskIdentityNote(res.tasks[0].taskId!, res.tasks[0].channelId!, branch))).toBe(true);
    // A person's fan-out keeps the note it had.
    expect(workerTaskIdentityNote('wtask-x', 'ch-1')).not.toContain('task_push');
    expect(workerTaskIdentityNote('wtask-x', 'ch-1')).not.toContain('task_fetch');
    // A codex worker is told what its rules leave out.
    expect(workerTaskIdentityNote('wtask-x', 'ch-1', 'wtask/b', 'codex')).toContain('`gh api` and `git config` are not available');
    expect(workerTaskIdentityNote('wtask-x', 'ch-1', 'wtask/b', 'claude')).not.toContain('gh api');
  });

  it('A3: 배달 계약문이 워커 프롬프트에 실려, 유휴 후 지시가 어떻게 오는지 워커가 안다', async () => {
    const renderer = makeRendererFake();
    const svc = new FanOutService({
      daemon: makeDaemonFake().port,
      renderer: renderer.port,
      worktrees: makeWorktreesFake(),
    });
    const res = await svc.start(baseReq({ prompt: 'BUILD IT', taskPrompts: [''] }));
    expect(res.ok).toBe(true);
    const promptFile = renderer.spawned[0].initialCommand.match(/'([^']*prompt\.md)'/)?.[1];
    const body = fs.readFileSync(promptFile!, 'utf8');
    expect(body.startsWith('BUILD IT')).toBe(true);
    expect(body).toContain('send_message');
    // The preamble is LLM-facing: it must teach the LISTED delivery tool,
    // never the unlisted a2a_task_send alias (#1302).
    expect(body).not.toContain('a2a_task_send');
    expect(body).toContain('channel_unread');
    // 계약문의 핵심: 워크스페이스 단위 채널 포스트는 프롬프트에 붙지 않는다.
    expect(body).toMatch(/not.*pasted/i);
  });

  it('하위 mission 멱등키가 {fanout키}-{k}로 파생된다', async () => {
    const daemon = makeDaemonFake();
    const svc = new FanOutService({
      daemon: daemon.port,
      renderer: makeRendererFake().port,
      worktrees: makeWorktreesFake(),
    });
    await svc.start(baseReq({ idempotencyKey: 'FK' }));
    const startKeys = daemon.calls
      .filter((c) => c.method === 'task.mission.start')
      .map((c) => c.params['idempotencyKey']);
    expect(startKeys).toEqual(['FK-0', 'FK-1']);
  });
});

describe('§0 E2E 부분 실패 — 2번째 worktree add 실패', () => {
  it('1번째 성립·2번째 보상 close + 리포트에 성공1/실패1', async () => {
    const daemon = makeDaemonFake();
    const renderer = makeRendererFake();
    // 2번째 태스크의 branch로 create 실패 유도. slug는 taskId 말미라 예측이 어렵지만
    // createWorktree fake는 branch 인자를 받는다. 2번째 호출만 실패시키는 카운터 사용.
    let createCount = 0;
    const worktrees: any = makeWorktreesFake();
    worktrees.createWorktree = vi.fn(async (plan: TaskWorktreePlan) => {
      createCount++;
      if (createCount === 2) return { ok: false as const, error: 'add failed' };
      return { ok: true as const, worktreePath: plan.worktreePath, branch: plan.branch };
    });
    const svc = new FanOutService({ daemon: daemon.port, renderer: renderer.port, worktrees });

    const res = await svc.start(baseReq());
    expect(res.ok).toBe(false); // 부분 실패 = 전체 ok=false
    expect(res.tasks[0].ok).toBe(true);
    expect(res.tasks[1].ok).toBe(false);
    expect(res.tasks[1].error).toMatch(/add failed/);
    // 2번째는 보상 close가 호출됐다.
    const closes = daemon.calls.filter((c) => c.method === 'task.mission.close');
    expect(closes).toHaveLength(1);
    expect(closes[0].params['taskId']).toBe(res.tasks[1].taskId);
  });

  it('task.update 실패는 미물질화로 표시(보상 close 없음 — 스폰 성립분 보존)', async () => {
    const daemon = makeDaemonFake({ updateFailOn: (tid) => tid.includes('t-2') });
    const svc = new FanOutService({
      daemon: daemon.port,
      renderer: makeRendererFake().port,
      worktrees: makeWorktreesFake(),
      // Every attempt fails here; no real waits between the retries.
      wiringRetryDelaysMs: [0, 0],
    });
    const res = await svc.start(baseReq());
    expect(res.tasks[1].ok).toBe(false);
    expect(res.tasks[1].unmaterialized).toBe(true);
    // 미물질화는 보상 close를 하지 않는다(§2 크래시 창 계약 — 사람이 close).
    expect(daemon.calls.filter((c) => c.method === 'task.mission.close')).toHaveLength(0);
  });

  it('invite 실패는 비치명 — 태스크 성공 + channelDisconnected', async () => {
    const daemon = makeDaemonFake({ inviteFail: true });
    const svc = new FanOutService({
      daemon: daemon.port,
      renderer: makeRendererFake().port,
      worktrees: makeWorktreesFake(),
      wiringRetryDelaysMs: [0, 0],
    });
    const res = await svc.start(baseReq({ titles: ['Only'] }));
    expect(res.tasks[0].ok).toBe(true);
    expect(res.tasks[0].channelDisconnected).toBe(true);
  });
});

describe('§0 E2E 멱등 — 동일 키 재호출', () => {
  it('완료 키 재호출 = 신규 생성 0, 직전 결과 재반환', async () => {
    const daemon = makeDaemonFake();
    const svc = new FanOutService({
      daemon: daemon.port,
      renderer: makeRendererFake().port,
      worktrees: makeWorktreesFake(),
    });
    const first = await svc.start(baseReq({ idempotencyKey: 'DUP' }));
    const callsAfterFirst = daemon.calls.length;
    const second = await svc.start(baseReq({ idempotencyKey: 'DUP' }));
    expect(second).toEqual(first); // 직전 결과 동일 객체 반환
    expect(daemon.calls.length).toBe(callsAfterFirst); // 신규 RPC 0
  });

  it('in-flight 중복 호출은 거부', async () => {
    let releaseStart: () => void = () => undefined;
    const gate = new Promise<void>((r) => { releaseStart = r; });
    const daemon: FanOutDaemonPort = {
      rpc: vi.fn(async (method: string, params: Record<string, unknown>) => {
        if (method === 'task.mission.start') {
          await gate; // 첫 호출을 in-flight로 붙잡는다
          return { ok: true, taskId: 'wtask-t-1', channelId: 'ch-1' };
        }
        if (method === 'task.mission.update') return { ok: true, taskId: params['taskId'] };
        return { ok: true };
      }),
    };
    const svc = new FanOutService({
      daemon,
      renderer: makeRendererFake().port,
      worktrees: makeWorktreesFake(),
    });
    const p1 = svc.start(baseReq({ idempotencyKey: 'INF', titles: ['A'] }));
    // p1이 in-flight인 동안 두 번째 호출.
    const p2 = await svc.start(baseReq({ idempotencyKey: 'INF', titles: ['A'] }));
    expect(p2.ok).toBe(false);
    expect(p2.error).toMatch(/already in flight/);
    releaseStart();
    await p1;
  });
});

describe('프리플라이트 거부 — 태스크 생성 0', () => {
  it('부적격 repo면 mission.start가 한 번도 안 불린다', async () => {
    const daemon = makeDaemonFake();
    const worktrees = makeWorktreesFake({ preflightFail: 'not a git repository' });
    const svc = new FanOutService({
      daemon: daemon.port,
      renderer: makeRendererFake().port,
      worktrees,
    });
    const res = await svc.start(baseReq());
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/preflight/);
    expect(res.tasks).toHaveLength(0);
    expect(daemon.calls.filter((c) => c.method === 'task.mission.start')).toHaveLength(0);
  });

  it('titles[1]만 부적격(초장문 slug·브랜치 충돌)이면 태스크·채널 생성 0 (F3)', async () => {
    const daemon = makeDaemonFake();
    const renderer = makeRendererFake();
    // 전역 프리플라이트가 titles 전체를 본다: 2번째 title에서만 실패시킨다.
    const worktrees: any = makeWorktreesFake();
    let preCount = 0;
    worktrees.preflight = vi.fn(async (_repo: string, _title: string, taskId: string) => {
      // 전역 선검증 단계(taskId에 'preflight' 포함)에서 2번째 호출만 거부.
      if (taskId.includes('preflight')) {
        preCount++;
        if (preCount === 2) {
          return { ok: false as const, error: 'branch already exists: wtask/task-b' };
        }
      }
      return { ok: true as const, plan: makePlan(taskId.slice(-8)) };
    });
    const svc = new FanOutService({ daemon: daemon.port, renderer: renderer.port, worktrees });

    const res = await svc.start(baseReq({ titles: ['Task A', 'Task B'] }));
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/task 2/);
    expect(res.tasks).toHaveLength(0);
    // mission.start·채널 생성·spawn 전부 0(부적격이면 태스크 생성 0 계약).
    expect(daemon.calls.filter((c) => c.method === 'task.mission.start')).toHaveLength(0);
    expect(renderer.spawned).toHaveLength(0);
  });

  it('프롬프트 8KB 초과 거부', async () => {
    const svc = new FanOutService({
      daemon: makeDaemonFake().port,
      renderer: makeRendererFake().port,
      worktrees: makeWorktreesFake(),
    });
    const res = await svc.start(baseReq({ prompt: 'x'.repeat(9000) }));
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/exceeds/);
  });

  it('§7: 공통·개별 프롬프트가 둘 다 빈 태스크도 거부하지 않는다(환경만 조성)', async () => {
    const daemon = makeDaemonFake();
    const renderer = makeRendererFake();
    const svc = new FanOutService({ daemon: daemon.port, renderer: renderer.port, worktrees: makeWorktreesFake() });
    const res = await svc.start(baseReq({ prompt: '', taskPrompts: ['only A has one', ''] }));
    expect(res.ok).toBe(true);
    expect(daemon.calls.filter((c) => c.method === 'task.mission.start')).toHaveLength(2);
    // 태스크 2(프롬프트 없음)는 prompt.md 없이 agentCmd만 그대로 발사된다
    // (F15의 ANTHROPIC_MODEL 중화 접두사만 앞에 붙는다 — POSIX에서).
    const barePane = renderer.spawned.find((s) => !s.initialCommand.includes('prompt.md'));
    expect(splitModelEnvMarker(barePane?.initialCommand ?? '').command).toBe('claude');
  });

  it('§7: 프롬프트 없는 태스크는 prompt.md를 아예 쓰지 않는다', async () => {
    const renderer = makeRendererFake();
    const svc = new FanOutService({
      daemon: makeDaemonFake().port,
      renderer: renderer.port,
      worktrees: makeWorktreesFake(),
    });
    const res = await svc.start(baseReq({ prompt: '', titles: ['Task A'], taskPrompts: [''] }));
    expect(res.ok).toBe(true);
    expect(res.tasks[0]?.worktreePath).toBeTruthy();
    const metaDir = path.join(metaRoot, 'meta', res.tasks[0]!.taskId!.slice(-8));
    expect(fs.existsSync(path.join(metaDir, 'prompt.md'))).toBe(false);
    expect(fs.existsSync(path.join(metaDir, 'task.json'))).toBe(true);
  });

  it('공통+개별 결합이 8KB를 넘는 태스크가 있으면 전체 거부', async () => {
    const svc = new FanOutService({
      daemon: makeDaemonFake().port,
      renderer: makeRendererFake().port,
      worktrees: makeWorktreesFake(),
    });
    const res = await svc.start(
      baseReq({ prompt: 'x'.repeat(5000), taskPrompts: ['short', 'y'.repeat(5000)] }),
    );
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/task 2 prompt exceeds/);
  });

  it('N > 8 거부', async () => {
    const svc = new FanOutService({
      daemon: makeDaemonFake().port,
      renderer: makeRendererFake().port,
      worktrees: makeWorktreesFake(),
    });
    const res = await svc.start(baseReq({ titles: Array.from({ length: 9 }, (_, i) => `T${i}`) }));
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/exceeds the tasks-per-call limit of 8/);
  });
});

// ─── statusOf + the throw contract (the wire poll handle) ──────────────────
//
// The pipe surface cannot answer a fan-out synchronously (the MCP client's RPC
// deadline is 10s and one task's spawn alone is allowed 30s), so it accepts the
// call, runs it detached and lets the caller poll by re-sending the same key.
// That makes the key's terminal state load-bearing in a way it was not when
// only the GUI called this.
describe('statusOf — the idempotency key as a poll handle', () => {
  function svcWith(worktrees: ReturnType<typeof makeWorktreesFake>) {
    return new FanOutService({
      daemon: makeDaemonFake().port,
      renderer: makeRendererFake().port,
      worktrees,
    });
  }

  it('is unknown for a key that was never started', () => {
    expect(svcWith(makeWorktreesFake()).statusOf('never-seen')).toEqual({ state: 'unknown' });
  });

  it('is running while in flight and done once recorded', async () => {
    const svc = svcWith(makeWorktreesFake());
    const inFlight = svc.start(baseReq());
    expect(svc.statusOf('fo-key-1')).toEqual({ state: 'running' });
    const result = await inFlight;
    expect(svc.statusOf('fo-key-1')).toEqual({ state: 'done', result });
  });

  it('records a THROWN run as a failed result instead of releasing the key', async () => {
    // Critical for the wire: if a throw released the key, statusOf would answer
    // 'unknown' and the caller's next poll would RESTART a fan-out that may
    // already have spawned tasks. The key must terminate, not reopen.
    const worktrees = makeWorktreesFake();
    worktrees.preflight = vi.fn(async () => {
      throw new Error('boom');
    });
    const svc = svcWith(worktrees);

    const first = await svc.start(baseReq());
    expect(first.ok).toBe(false);
    expect(first.error).toMatch(/threw: boom/);

    const status = svc.statusOf('fo-key-1');
    expect(status).toEqual({ state: 'done', result: first });

    // The poll — same key again — returns the recorded failure and runs nothing.
    const preflightCalls = worktrees.preflight.mock.calls.length;
    const second = await svc.start(baseReq());
    expect(second).toBe(first);
    expect(worktrees.preflight.mock.calls.length).toBe(preflightCalls);
  });
});

describe('T2 per-repo fan-out environment (ports + setup hook)', () => {
  /** project fake — the trust-gated wmux.json reader FanOutService consumes. */
  function makeProjectFake(state: ProjectConfigState) {
    return { getState: vi.fn(async () => state) };
  }

  // Port reservations are module state shared by every fan-out in the process,
  // so each case starts from an empty ledger.
  beforeEach(() => {
    clearFanoutPortReservationsForTest();
  });

  it('hands each task a distinct WMUX_TASK_PORT from the declared range', async () => {
    const daemon = makeDaemonFake();
    const renderer = makeRendererFake();
    const worktrees = makeWorktreesFake();
    const svc = new FanOutService({
      daemon: daemon.port,
      renderer: renderer.port,
      worktrees,
      project: makeProjectFake({
        found: true,
        root: '/repo',
        trust: 'trusted',
        prepReviewed: true,
        config: { version: 1, fanout: { portRange: { min: 39100, max: 39120 } } },
      }),
    });

    const res = await svc.start(baseReq());
    expect(res.ok).toBe(true);
    const ports = res.tasks.map((t) => t.port);
    expect(ports.every((p) => typeof p === 'number')).toBe(true);
    expect(new Set(ports).size).toBe(2);
    // The same value reaches the pane's environment, not just the report.
    for (const [k, t] of res.tasks.entries()) {
      expect(renderer.spawned[k]?.env?.WMUX_TASK_PORT).toBe(String(t.port));
    }
  });

  it('never runs a setup hook under an approval that never showed it, and says so', async () => {
    const daemon = makeDaemonFake();
    const renderer = makeRendererFake();
    const worktrees = makeWorktreesFake();
    const marker = path.join(metaRoot, 'legacy-hook-ran');
    const svc = new FanOutService({
      daemon: daemon.port,
      renderer: renderer.port,
      worktrees,
      project: makeProjectFake({
        found: true,
        root: '/repo',
        trust: 'trusted',
        prepReviewed: false,
        config: { version: 1, fanout: { setup: `node -e "require('fs').writeFileSync('${marker}','x')"` } },
      }),
    });
    const res = await svc.start(baseReq());
    expect(res.setupSkipped).toBe('needs-review');
    expect(fs.existsSync(marker)).toBe(false);
    expect(res.tasks.every((t) => t.ok)).toBe(true);
  });

  it('never runs a setup hook from an untrusted wmux.json, and says so', async () => {
    const daemon = makeDaemonFake();
    const renderer = makeRendererFake();
    const worktrees = makeWorktreesFake();
    // A hook that would leave a marker file behind if it were ever executed.
    const marker = path.join(metaRoot, 'hook-ran');
    const svc = new FanOutService({
      daemon: daemon.port,
      renderer: renderer.port,
      worktrees,
      project: makeProjectFake({
        found: true,
        root: '/repo',
        trust: 'stale',
        config: { version: 1, fanout: { setup: `node -e "require('fs').writeFileSync('${marker}','x')"` } },
      }),
    });

    const res = await svc.start(baseReq());
    expect(res.ok).toBe(true);
    expect(res.setupSkipped).toBe('stale');
    expect(fs.existsSync(marker)).toBe(false);
    // The tasks themselves still spawn — an ungated hook is skipped, not fatal.
    expect(res.tasks.every((t) => t.ok)).toBe(true);
  });

  it('reports a malformed portRange instead of silently handing out no ports', async () => {
    const daemon = makeDaemonFake();
    const renderer = makeRendererFake();
    const svc = new FanOutService({
      daemon: daemon.port,
      renderer: renderer.port,
      worktrees: makeWorktreesFake(),
      // The schema rejected the range but KEPT the trusted setup declaration —
      // one typo must not disarm the other field.
      project: makeProjectFake({
        found: true,
        root: '/repo',
        trust: 'trusted',
        prepReviewed: true,
        config: { version: 1, fanout: { invalidFields: ['portRange'] } },
      }),
    });

    const res = await svc.start(baseReq());
    expect(res.ok).toBe(true);
    expect(res.portRangeInvalid).toBe(true);
    expect(res.tasks.every((t) => t.port === undefined)).toBe(true);
    // No port reaches the pane. The pane env is not EMPTY — a claude worker
    // always carries the A-1 first-run flag — so the assertion is about the
    // port key, not about the env being absent.
    expect(renderer.spawned.every((s) => s.env?.WMUX_TASK_PORT === undefined)).toBe(true);
  });

  it('fails ONLY the task whose setup hook failed, and gives it no port', async () => {
    const daemon = makeDaemonFake();
    const renderer = makeRendererFake();
    // A hook that fails the first time it runs and succeeds afterwards, so one
    // task's failure can be observed not to take the other one down.
    const sentinel = path.join(metaRoot, 'first-run');
    const hookScript = path.join(metaRoot, 'hook.js');
    fs.writeFileSync(
      hookScript,
      `const fs = require('fs');\n` +
        `if (!fs.existsSync(${JSON.stringify(sentinel)})) {\n` +
        `  fs.writeFileSync(${JSON.stringify(sentinel)}, '1');\n` +
        `  console.error('setup exploded');\n` +
        `  process.exit(1);\n` +
        `}\n`,
      'utf8',
    );
    // The hook runs IN the worktree, so this fake has to materialize the
    // directory git would have created.
    const worktrees = makeWorktreesFake();
    const create = worktrees.createWorktree;
    worktrees.createWorktree = vi.fn(async (plan: TaskWorktreePlan) => {
      fs.mkdirSync(plan.worktreePath, { recursive: true });
      return create(plan);
    });
    const svc = new FanOutService({
      daemon: daemon.port,
      renderer: renderer.port,
      worktrees,
      project: makeProjectFake({
        found: true,
        root: '/repo',
        trust: 'trusted',
        prepReviewed: true,
        config: {
          version: 1,
          fanout: { portRange: { min: 39200, max: 39220 }, setup: `node ${JSON.stringify(hookScript)}` },
        },
      }),
    });

    const res = await svc.start(baseReq());
    expect(res.ok).toBe(false);

    const [first, second] = res.tasks;
    expect(first.ok).toBe(false);
    expect(first.setupFailed).toBe(true);
    expect(first.error).toMatch(/setup exploded/);
    // It failed before the renderer was asked for a pane: rolled back (#2349).
    expect(first.preservedWorktree).toBeUndefined();
    expect(worktrees.removeWorktree).toHaveBeenCalledTimes(1);
    expect(worktrees.removeWorktree).toHaveBeenCalledWith('/repo', 'hash1', expect.any(String), undefined, { force: true });
    // No pane was ever opened for it, so it owns no port.
    expect(first.port).toBeUndefined();
    expect(renderer.spawned.some((s) => s.env?.WMUX_TASK_PORT === '39200')).toBe(false);

    // The next task ran its (now-succeeding) hook and spawned normally.
    expect(second.ok).toBe(true);
    expect(typeof second.port).toBe('number');
    expect(renderer.spawned).toHaveLength(1);
    // Compensation was scoped to the failed task only.
    const closed = daemon.calls.filter((c) => c.method === 'task.mission.close');
    expect(closed).toHaveLength(1);
    expect(closed[0]?.params.taskId).toBe(first.taskId);
  });
});

describe('new workspace preparation on fan-out worktrees', () => {
  function makeProjectFake(state: ProjectConfigState) {
    return { getState: vi.fn(async () => state) };
  }

  /** A real repository with an ignored `.env`, and a worktrees fake whose
   *  createWorktree runs a real `git worktree add` so the copy has somewhere to land. */
  function realRepo() {
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(metaRoot, 'src-')));
    const g = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'ignore' });
    g(repo, 'init', '-q');
    fs.writeFileSync(path.join(repo, '.gitignore'), '.env\n');
    g(repo, 'add', '.gitignore');
    g(repo, '-c', 'user.email=a@b.c', '-c', 'user.name=a', 'commit', '-q', '-m', 'init');
    fs.writeFileSync(path.join(repo, '.env'), 'SECRET=1\n');
    const worktrees = makeWorktreesFake();
    worktrees.preflight = vi.fn(async (_r: string, _t: string, taskId: string) => ({ ok: true as const, plan: { ...makePlan(taskId.slice(-8)), repoRoot: repo } }));
    worktrees.createWorktree = vi.fn(async (plan: TaskWorktreePlan) => {
      g(repo, 'worktree', 'add', '-q', plan.worktreePath, '-b', plan.branch);
      return { ok: true as const, worktreePath: plan.worktreePath, branch: plan.branch };
    });
    return { repo, worktrees };
  }

  it('does not copy config files into fan-out worktrees by default, and says so', async () => {
    const { repo, worktrees } = realRepo();
    const renderer = makeRendererFake();
    const svc = new FanOutService({
      daemon: makeDaemonFake().port,
      renderer: renderer.port,
      worktrees,
      project: makeProjectFake({ found: true, root: repo, trust: 'trusted', prepReviewed: true, config: { version: 1, fanout: { copy: ['.env'] } } }),
    });
    const res = await svc.start(baseReq({ repoPath: repo, titles: ['Task A'] }));
    expect(res.ok).toBe(true);
    expect(res.warnings).toContain(FANOUT_COPY_BLOCKED_WARNING);
    expect(res.tasks[0].configFiles).toBeUndefined();
    expect(fs.existsSync(path.join(res.tasks[0].worktreePath!, '.env'))).toBe(false);
  });

  it('copies them before the agent starts when copyIntoAutomated is on', async () => {
    const { repo, worktrees } = realRepo();
    const renderer = makeRendererFake();
    const svc = new FanOutService({
      daemon: makeDaemonFake().port,
      renderer: renderer.port,
      worktrees,
      project: makeProjectFake({ found: true, root: repo, trust: 'trusted', prepReviewed: true, config: { version: 1, fanout: { copy: ['.env', '.env.gone'], copyIntoAutomated: true } } }),
    });
    const res = await svc.start(baseReq({ repoPath: repo, titles: ['Task A'] }));
    expect(res.ok).toBe(true);
    expect(res.tasks[0].configFiles).toEqual({ copied: 1, missing: 1, present: 0, refused: 0 });
    expect(res.warnings).toContainEqual(expect.stringMatching(/^task 1: 1 of the repository's config files .* \(1 not found, 0 refused/));
    expect(fs.readFileSync(path.join(res.tasks[0].worktreePath!, '.env'), 'utf8')).toBe('SECRET=1\n');
    expect(renderer.spawned).toHaveLength(1);
  });

  it('copies into a worktree a person opened (start from an issue) without the toggle', async () => {
    const { repo, worktrees } = realRepo();
    const svc = new FanOutService({
      daemon: makeDaemonFake().port,
      renderer: makeRendererFake().port,
      worktrees,
      project: makeProjectFake({ found: true, root: repo, trust: 'trusted', prepReviewed: true, config: { version: 1, fanout: { copy: ['.env'] } } }),
    });
    const res = await svc.start(baseReq({ repoPath: repo, titles: ['issue-1'], prepOrigin: 'human' }));
    expect(res.ok).toBe(true);
    expect(res.warnings ?? []).not.toContain(FANOUT_COPY_BLOCKED_WARNING);
    expect(res.tasks[0].configFiles).toMatchObject({ copied: 1 });
  });

  it('a failed setup on a worktree a person opened starts no agent and reports the last output lines', async () => {
    const { repo, worktrees } = realRepo();
    const renderer = makeRendererFake();
    const svc = new FanOutService({
      daemon: makeDaemonFake().port,
      renderer: renderer.port,
      worktrees,
      project: makeProjectFake({ found: true, root: repo, trust: 'trusted', prepReviewed: true, config: { version: 1, fanout: { copy: ['.env'], setup: 'node -e "console.log(\'step one\'); process.exit(3)"' } } }),
    });
    const res = await svc.start(baseReq({ repoPath: repo, titles: ['issue-2'], prepOrigin: 'human' }));
    const [task] = res.tasks;
    expect(task.ok).toBe(false);
    expect(task.setupFailed).toBe(true);
    expect(task.setupOutputTail).toEqual(['step one']);
    // Rolled back (the same branch name is started again from the issue).
    expect(worktrees.removeWorktree).toHaveBeenCalledTimes(1);
    expect(renderer.spawned).toHaveLength(0);
  });

  it('runs and copies nothing under an approval that predates the setup and copy settings, and says why', async () => {
    const { repo, worktrees } = realRepo();
    const marker = path.join(metaRoot, 'setup-ran');
    const hook = path.join(metaRoot, 'mark.js');
    fs.writeFileSync(hook, `require('fs').writeFileSync(${JSON.stringify(marker)}, '1')`);
    const svc = new FanOutService({
      daemon: makeDaemonFake().port,
      renderer: makeRendererFake().port,
      worktrees,
      project: makeProjectFake({
        found: true, root: repo, trust: 'trusted', prepReviewed: false,
        config: { version: 1, fanout: { copy: ['.env'], copyIntoAutomated: true, setup: `node ${JSON.stringify(hook)}` } },
      }),
    });
    const res = await svc.start(baseReq({ repoPath: repo, titles: ['Task A'] }));
    expect(res.ok).toBe(true);
    expect(res.setupSkipped).toBe('needs-review');
    expect(fs.existsSync(path.join(res.tasks[0].worktreePath!, '.env'))).toBe(false);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('a failed setup rolls back its own branch even with no origin to branch from, so starting again works', async () => {
    // No origin: the base is unknown and the branch starts at HEAD (the case
    // where the rollback used to keep it, blocking the next start).
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(metaRoot, 'src-')));
    const g = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    g(repo, 'init', '-q');
    g(repo, '-c', 'user.email=a@b.c', '-c', 'user.name=a', 'commit', '-q', '--allow-empty', '-m', 'init');
    // A branch the person already had is never touched.
    g(repo, 'branch', 'mine');
    const mineAt = g(repo, 'rev-parse', 'refs/heads/mine');
    const mode = path.join(metaRoot, 'mode');
    fs.writeFileSync(mode, 'fail');
    const hook = path.join(metaRoot, 'hook3.js');
    fs.writeFileSync(hook, `if (require('fs').readFileSync(${JSON.stringify(mode)}, 'utf8') === 'fail') process.exit(1)`);
    const renderer = makeRendererFake();
    const svc = new FanOutService({
      daemon: makeDaemonFake().port,
      renderer: renderer.port,
      worktrees: new TaskWorktreeManager(),
      project: makeProjectFake({ found: true, root: repo, trust: 'trusted', prepReviewed: true, config: { version: 1, fanout: { setup: `node ${JSON.stringify(hook)}` } } }),
    });
    const req = (key: string) => baseReq({ idempotencyKey: key, repoPath: repo, titles: ['issue-7-x'], branches: ['issue-7-x'], prepOrigin: 'human' });
    const first = await svc.start(req('fo-retry-1'));
    expect(first.tasks[0].setupFailed).toBe(true);
    expect(() => g(repo, 'rev-parse', '--verify', '--quiet', 'refs/heads/issue-7-x')).toThrow();
    fs.writeFileSync(mode, 'ok');
    const second = await svc.start(req('fo-retry-2'));
    expect(second.tasks[0].ok).toBe(true);
    expect(g(repo, 'rev-parse', 'refs/heads/mine')).toBe(mineAt);
  });

  it('with a card, a failed setup waits for the person: Retry runs it again in place, Start anyway starts the agent', async () => {
    const { repo, worktrees } = realRepo();
    const renderer = makeRendererFake();
    const cards = new WorkspacePrepCards();
    const sentinel = path.join(metaRoot, 'second-run');
    const hook = path.join(metaRoot, 'hook2.js');
    fs.writeFileSync(hook, `const fs=require('fs');if(!fs.existsSync(${JSON.stringify(sentinel)})){fs.writeFileSync(${JSON.stringify(sentinel)},'1');console.log('first try');process.exit(1)}`);
    const svc = new FanOutService({
      daemon: makeDaemonFake().port,
      renderer: renderer.port,
      worktrees,
      prepCards: cards,
      project: makeProjectFake({ found: true, root: repo, trust: 'trusted', prepReviewed: true, config: { version: 1, fanout: { copy: ['.env'], setup: `node ${JSON.stringify(hook)}` } } }),
    });
    const started = svc.start(baseReq({ repoPath: repo, titles: ['issue-3'], prepOrigin: 'human' }));
    await vi.waitFor(() => expect(cards.list()[0]?.status).toBe('failed'), { timeout: 10_000 });
    expect(cards.list()[0]).toMatchObject({ outputTail: ['first try'], copied: 1, startsAgent: true });
    expect(renderer.spawned).toHaveLength(0);
    expect(cards.decide(cards.list()[0].id, 'retry')).toBe(true);
    const res = await started;
    expect(res.tasks[0].ok).toBe(true);
    expect(renderer.spawned).toHaveLength(1);
    expect(worktrees.removeWorktree).not.toHaveBeenCalled();
    expect(res.tasks[0].prepOnCard).toBe(true);
  });

  it('with a card, Discard removes the worktree and the branch it made, and the issue starts again', async () => {
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(metaRoot, 'src-')));
    const g = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    g(repo, 'init', '-q');
    g(repo, '-c', 'user.email=a@b.c', '-c', 'user.name=a', 'commit', '-q', '--allow-empty', '-m', 'init');
    const mode = path.join(metaRoot, 'mode-d');
    fs.writeFileSync(mode, 'fail');
    const hook = path.join(metaRoot, 'hook-d.js');
    fs.writeFileSync(hook, `if (require('fs').readFileSync(${JSON.stringify(mode)}, 'utf8') === 'fail') process.exit(1)`);
    const cards = new WorkspacePrepCards();
    const renderer = makeRendererFake();
    const svc = new FanOutService({
      daemon: makeDaemonFake().port,
      renderer: renderer.port,
      worktrees: new TaskWorktreeManager(),
      prepCards: cards,
      project: makeProjectFake({ found: true, root: repo, trust: 'trusted', prepReviewed: true, config: { version: 1, fanout: { setup: `node ${JSON.stringify(hook)}` } } }),
    });
    const req = (key: string) => baseReq({ idempotencyKey: key, repoPath: repo, titles: ['issue-8-x'], branches: ['issue-8-x'], prepOrigin: 'human' });
    const first = svc.start(req('fo-discard-1'));
    await vi.waitFor(() => expect(cards.list()[0]?.status).toBe('failed'), { timeout: 10_000 });
    expect(cards.list()[0].canDiscard).toBe(true);
    expect(cards.decide(cards.list()[0].id, 'discard')).toBe(true);
    const [task] = (await first).tasks;
    expect(task).toMatchObject({ ok: false, setupFailed: true });
    expect(task.preservedWorktree).toBeUndefined();
    expect(() => g(repo, 'rev-parse', '--verify', '--quiet', 'refs/heads/issue-8-x')).toThrow();
    fs.writeFileSync(mode, 'ok');
    expect((await svc.start(req('fo-discard-2'))).tasks[0].ok).toBe(true);
  });

  it('with a card, Discard never deletes a worktree with changes the person made, and names it', async () => {
    const { repo, worktrees } = realRepo();
    const cards = new WorkspacePrepCards();
    const svc = new FanOutService({
      daemon: makeDaemonFake().port,
      renderer: makeRendererFake().port,
      worktrees,
      prepCards: cards,
      project: makeProjectFake({ found: true, root: repo, trust: 'trusted', prepReviewed: true, config: { version: 1, fanout: { copy: ['.env'], setup: 'node -e "process.exit(4)"' } } }),
    });
    const started = svc.start(baseReq({ repoPath: repo, titles: ['issue-9'], prepOrigin: 'human' }));
    await vi.waitFor(() => expect(cards.list()[0]?.status).toBe('failed'), { timeout: 10_000 });
    const wt = (worktrees.createWorktree as ReturnType<typeof vi.fn>).mock.calls[0][0].worktreePath as string;
    // The copied .env is not a change; a file the person wrote is.
    fs.writeFileSync(path.join(wt, 'notes.txt'), 'mine');
    const id = cards.list()[0].id;
    expect(cards.decide(id, 'discard')).toBe(true);
    await vi.waitFor(() => expect(cards.list()[0]?.discardRefused).toBe(wt));
    expect(fs.readFileSync(path.join(wt, 'notes.txt'), 'utf8')).toBe('mine');
    expect(worktrees.removeWorktree).not.toHaveBeenCalled();
    expect(cards.decide(id, 'dismiss')).toBe(true);
    expect((await started).tasks[0].preservedWorktree).toBe(wt);
  });

  it('with a card, Discard never deletes a git-ignored file the person wrote there', async () => {
    const { repo, worktrees } = realRepo();
    const cards = new WorkspacePrepCards();
    const svc = new FanOutService({
      daemon: makeDaemonFake().port,
      renderer: makeRendererFake().port,
      worktrees,
      prepCards: cards,
      project: makeProjectFake({ found: true, root: repo, trust: 'trusted', prepReviewed: true, config: { version: 1, fanout: { setup: 'node -e "process.exit(4)"' } } }),
    });
    const started = svc.start(baseReq({ repoPath: repo, titles: ['issue-12'], prepOrigin: 'human' }));
    await vi.waitFor(() => expect(cards.list()[0]?.status).toBe('failed'), { timeout: 10_000 });
    const wt = (worktrees.createWorktree as ReturnType<typeof vi.fn>).mock.calls[0][0].worktreePath as string;
    // Nothing copied it: the person wrote the ignored .env by hand.
    fs.writeFileSync(path.join(wt, '.env'), 'SECRET=typed\n');
    const id = cards.list()[0].id;
    expect(cards.decide(id, 'discard')).toBe(true);
    await vi.waitFor(() => expect(cards.list()[0]?.discardRefused).toBe(wt), { timeout: 10_000 });
    expect(worktrees.removeWorktree).not.toHaveBeenCalled();
    cards.decide(id, 'dismiss');
    await started;
  });

  it('with a card, Discard never deletes a copied config file the person edited there', async () => {
    const { repo, worktrees } = realRepo();
    const cards = new WorkspacePrepCards();
    const svc = new FanOutService({
      daemon: makeDaemonFake().port,
      renderer: makeRendererFake().port,
      worktrees,
      prepCards: cards,
      project: makeProjectFake({ found: true, root: repo, trust: 'trusted', prepReviewed: true, config: { version: 1, fanout: { copy: ['.env'], setup: 'node -e "process.exit(4)"' } } }),
    });
    const started = svc.start(baseReq({ repoPath: repo, titles: ['issue-11'], prepOrigin: 'human' }));
    await vi.waitFor(() => expect(cards.list()[0]?.status).toBe('failed'), { timeout: 10_000 });
    const wt = (worktrees.createWorktree as ReturnType<typeof vi.fn>).mock.calls[0][0].worktreePath as string;
    // git ignores .env, so only its size and time say it was edited.
    fs.writeFileSync(path.join(wt, '.env'), 'SECRET=mine-and-longer\n');
    const id = cards.list()[0].id;
    expect(cards.decide(id, 'discard')).toBe(true);
    await vi.waitFor(() => expect(cards.list()[0]?.discardRefused).toBe(wt), { timeout: 10_000 });
    expect(worktrees.removeWorktree).not.toHaveBeenCalled();
    cards.decide(id, 'dismiss');
    await started;
  });

  it('with a card, an unanswered failure stops waiting and deletes nothing; the card stays', async () => {
    const { repo, worktrees } = realRepo();
    const cards = new WorkspacePrepCards({ decisionTtlMs: 50 });
    const renderer = makeRendererFake();
    const svc = new FanOutService({
      daemon: makeDaemonFake().port,
      renderer: renderer.port,
      worktrees,
      prepCards: cards,
      project: makeProjectFake({ found: true, root: repo, trust: 'trusted', prepReviewed: true, config: { version: 1, fanout: { setup: 'node -e "process.exit(6)"' } } }),
    });
    const [task] = (await svc.start(baseReq({ repoPath: repo, titles: ['issue-10'], prepOrigin: 'human' }))).tasks;
    expect(task).toMatchObject({ ok: false, setupFailed: true });
    expect(fs.existsSync(task.preservedWorktree!)).toBe(true);
    expect(worktrees.removeWorktree).not.toHaveBeenCalled();
    expect(worktrees.deleteBranchIfAt).not.toHaveBeenCalled();
    expect(renderer.spawned).toHaveLength(0);
    expect(cards.list()[0]).toMatchObject({ status: 'failed', expired: true });
  });

  it('with a card, Dismiss leaves the worktree as it is and starts no agent', async () => {
    const { repo, worktrees } = realRepo();
    const renderer = makeRendererFake();
    const cards = new WorkspacePrepCards();
    const svc = new FanOutService({
      daemon: makeDaemonFake().port,
      renderer: renderer.port,
      worktrees,
      prepCards: cards,
      project: makeProjectFake({ found: true, root: repo, trust: 'trusted', prepReviewed: true, config: { version: 1, fanout: { setup: 'node -e "process.exit(5)"' } } }),
    });
    const started = svc.start(baseReq({ repoPath: repo, titles: ['issue-4'], prepOrigin: 'human' }));
    await vi.waitFor(() => expect(cards.list()[0]?.status).toBe('failed'), { timeout: 10_000 });
    cards.decide(cards.list()[0].id, 'dismiss');
    const [task] = (await started).tasks;
    expect(task).toMatchObject({ ok: false, setupFailed: true });
    expect(fs.existsSync(task.preservedWorktree!)).toBe(true);
    expect(worktrees.removeWorktree).not.toHaveBeenCalled();
    expect(renderer.spawned).toHaveLength(0);
  });

  it('copies nothing from a config changed since approval', async () => {
    const { repo, worktrees } = realRepo();
    const svc = new FanOutService({
      daemon: makeDaemonFake().port,
      renderer: makeRendererFake().port,
      worktrees,
      project: makeProjectFake({ found: true, root: repo, trust: 'stale', config: { version: 1, fanout: { copy: ['.env'], copyIntoAutomated: true } } }),
    });
    const res = await svc.start(baseReq({ repoPath: repo, titles: ['Task A'] }));
    expect(res.setupSkipped).toBe('stale');
    expect(fs.existsSync(path.join(res.tasks[0].worktreePath!, '.env'))).toBe(false);
  });
});

describe('per-task roles', () => {
  it('keeps a role paired with its title when an empty title is dropped', async () => {
    // Same failure the taskPrompt pairing above guards: filtering titles after
    // indexing shifts every later task onto the wrong role — and a role decides
    // which agent and model that task runs on, so the mis-delivery is silent.
    const daemon = makeDaemonFake();
    const renderer = makeRendererFake();
    const worktrees = makeWorktreesFake();
    const svc = new FanOutService({ daemon: daemon.port, renderer: renderer.port, worktrees });

    await svc.start(
      baseReq({
        titles: ['Task A', '   ', 'Task C'],
        roles: ['Builder', 'Tester', 'Reviewer'],
      }),
    );

    expect(renderer.spawned.map((s) => s.role)).toEqual(['Builder', 'Reviewer']);
  });

  it('hands each worktree task the custom agents main approved', async () => {
    // "Tern" is a made-up CLI; a role-bound task launches main's approved copy.
    const tern = { name: 'Tern', command: 'tern', args: '--fast' };
    const renderer = makeRendererFake();
    const svc = new FanOutService({ daemon: makeDaemonFake().port, renderer: renderer.port, worktrees: makeWorktreesFake() });
    await svc.start(baseReq({ roles: ['Builder', 'Builder'], customAgents: [tern] }));
    expect(renderer.spawned.map((s) => s.customAgents)).toEqual([[tern], [tern]]);
  });

  it('hands each roled task the binding its approval showed, and no binding field without one', async () => {
    const renderer = makeRendererFake();
    const svc = new FanOutService({ daemon: makeDaemonFake().port, renderer: renderer.port, worktrees: makeWorktreesFake() });
    await svc.start(baseReq({
      titles: ['Task A', 'Task B', 'Task C'],
      roles: ['Builder', 'Reviewer', ''],
      roleBindings: { Builder: { agent: 'codex', model: 'o3' }, Reviewer: null },
    }));
    expect(renderer.spawned.map((s) => s.roleBinding)).toEqual([{ agent: 'codex', model: 'o3' }, null, undefined]);
    expect('roleBinding' in renderer.spawned[2]).toBe(false);
    // A launch with no approved bindings sends none: the renderer reads the role's current one.
    const plain = makeRendererFake();
    await new FanOutService({ daemon: makeDaemonFake().port, renderer: plain.port, worktrees: makeWorktreesFake() })
      .start(baseReq({ idempotencyKey: 'k-plain', roles: ['Builder', 'Builder'] }));
    expect(plain.spawned.every((s) => !('roleBinding' in s))).toBe(true);
  });

  it('forwards no role for an unroled task', async () => {
    const daemon = makeDaemonFake();
    const renderer = makeRendererFake();
    const worktrees = makeWorktreesFake();
    const svc = new FanOutService({ daemon: daemon.port, renderer: renderer.port, worktrees });

    await svc.start(baseReq({ titles: ['Task A', 'Task B'], roles: ['Builder', ''] }));

    expect(renderer.spawned[0].role).toBe('Builder');
    expect(renderer.spawned[1].role).toBeUndefined();
  });

  it('records the command the renderer actually launched as the re-fire material', async () => {
    // The renderer may swap the agent and pin a model for the task's role. A
    // re-fire replays base.initialCommand, so storing the pre-binding string
    // would bring the task back on the default agent with nothing said.
    const daemon = makeDaemonFake();
    const renderer = makeRendererFake({
      // Mirrors the real renderer: the marker comes OFF before the role rewrite
      // (both role steps gate on the first token) and goes back on only if the
      // rewritten command still names no model of its own.
      rewriteCommand: (p) => {
        const { marker, command } = splitModelEnvMarker(p.initialCommand);
        const rewritten = p.role === 'Reviewer' ? command.replace(/^claude/, 'codex --model o3') : command;
        return reattachModelEnvMarker(marker, rewritten, undefined).command;
      },
    });
    const worktrees = makeWorktreesFake();
    const svc = new FanOutService({ daemon: daemon.port, renderer: renderer.port, worktrees });

    const res = await svc.start(baseReq({ titles: ['Build it', 'Review it'], roles: ['Builder', 'Reviewer'] }));

    // Builder's binding pins no model here, so the neutralisation is KEPT —
    // except on win32, where main attaches no marker at all (it is POSIX, and
    // the pane's shell there is PowerShell), so the recorded line is the bare
    // Get-Content form the renderer stub echoed back.
    const builderLaunched = renderer.spawned[0].initialCommand;
    expect(res.tasks[0].initialCommand).toBe(builderLaunched);
    expect(splitModelEnvMarker(builderLaunched).marker).toBe(
      process.platform === 'win32' ? '' : MODEL_ENV_MARKER,
    );
    expect(splitModelEnvMarker(builderLaunched).command.startsWith('claude')).toBe(true);
    // …and Reviewer's `--model o3` makes it redundant, so it comes off.
    expect(res.tasks[1].initialCommand?.startsWith('codex --model o3')).toBe(true);
    // …and the prompt file argument survived the rewrite either way.
    for (const t of res.tasks) expect(t.initialCommand).toMatch(/prompt\.md/);
  });
});

// ── A-1: worker first run ────────────────────────────────────────────────────

describe('fan-out worker first run (A-1)', () => {
  it('hands a claude worker the sandboxed flag, and no other agent', async () => {
    const daemon = makeDaemonFake();
    const renderer = makeRendererFake();
    const svc = new FanOutService({
      daemon: daemon.port,
      renderer: renderer.port,
      worktrees: makeWorktreesFake(),
    });

    await svc.start(baseReq());
    expect(renderer.spawned.every((s) => s.env?.CLAUDE_CODE_SANDBOXED === '1')).toBe(true);

    const other = makeRendererFake();
    const svc2 = new FanOutService({
      daemon: makeDaemonFake().port,
      renderer: other.port,
      worktrees: makeWorktreesFake(),
    });
    await svc2.start(baseReq({ idempotencyKey: 'fo-key-codex', agentCmd: 'codex' }));
    expect(other.spawned.every((s) => s.env?.CLAUDE_CODE_SANDBOXED === undefined)).toBe(true);
  });

  it('turns a worker\'s auto-updater off for every agent, unless the user\'s env sets it', async () => {
    vi.stubEnv('DISABLE_AUTOUPDATER', undefined);
    const renderer = makeRendererFake();
    const svc = new FanOutService({ daemon: makeDaemonFake().port, renderer: renderer.port, worktrees: makeWorktreesFake() });
    await svc.start(baseReq());
    expect(renderer.spawned.length).toBeGreaterThan(0);
    expect(renderer.spawned.every((s) => s.env?.DISABLE_AUTOUPDATER === '1')).toBe(true);

    const codex = makeRendererFake();
    const svc2 = new FanOutService({ daemon: makeDaemonFake().port, renderer: codex.port, worktrees: makeWorktreesFake() });
    await svc2.start(baseReq({ idempotencyKey: 'fo-key-codex-updater', agentCmd: 'codex' }));
    expect(codex.spawned.every((s) => s.env?.DISABLE_AUTOUPDATER === '1')).toBe(true);

    vi.stubEnv('DISABLE_AUTOUPDATER', '0');
    const own = makeRendererFake();
    const svc3 = new FanOutService({ daemon: makeDaemonFake().port, renderer: own.port, worktrees: makeWorktreesFake() });
    await svc3.start(baseReq({ idempotencyKey: 'fo-key-own-updater' }));
    expect(own.spawned.length).toBeGreaterThan(0);
    expect(own.spawned.every((s) => s.env?.DISABLE_AUTOUPDATER === undefined)).toBe(true);
    vi.unstubAllEnvs();
  });

  it('reports a worker still stuck on a first-run screen instead of calling it working', async () => {
    const upsell = [
      'Try the new fullscreen renderer?',
      '❯ 1. Yes, try it',
      '  2. Not now',
      'Enter to confirm · Esc to cancel',
    ].join('\n');
    const keys: string[] = [];
    const daemon = makeDaemonFake();
    const renderer = makeRendererFake();
    const svc = new FanOutService({
      daemon: daemon.port,
      renderer: renderer.port,
      worktrees: makeWorktreesFake(),
      firstRun: {
        // A pane that never clears, so the watch exhausts its dismissals.
        readScreen: async () => upsell,
        sendKey: async (_ptyId, sequence) => {
          keys.push(sequence);
        },
      },
    });

    const res = await svc.start(baseReq({ idempotencyKey: 'fo-key-stuck', titles: ['Task A'] }));
    expect(res.tasks[0].firstRunStuck).toBe(true);
    expect(res.tasks[0].firstRunPrompt).toBe('fullscreen renderer upsell');
    // It DID try the dismissal the screen advertises before giving up.
    expect(keys).toEqual(['\x1b', '\x1b', '\x1b']);
  });

  describe('a gemini or qwen worker on its folder-trust dialog', () => {
    const trustScreen = (name: string): string =>
      (JSON.parse(fs.readFileSync(path.join(__dirname, '../../../daemon/approvals/__tests__/fixtures/folder-trust', `${name}.json`), 'utf8')) as {
        screen: string[];
      }).screen.join('\n');
    /** A clock that moves only when the watch sleeps. */
    const clocked = () => {
      let t = 0;
      return { now: () => t, sleep: async (ms: number) => { t += ms; } };
    };
    let dir = '';
    let ledger: TaskLedger;
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-trust-watch-'));
      ledger = new TaskLedger({ dir });
      setTaskLedgerForTests(ledger);
    });
    afterEach(() => {
      setTaskLedgerForTests(null);
      fs.rmSync(dir, { recursive: true, force: true });
    });

    it.each([
      ['gemini', 'Gemini CLI', 'gemini-folder-trust-60x30'],
      ['qwen', 'Qwen Code', 'qwen-folder-trust-22x30'],
    ] as const)('%s: a dialog drawn ~9 s after launch marks the task, naming %s, and nothing is pressed', async (agentCmd, display, fixture) => {
      // Another agent's name elsewhere on screen does not name the dialog: fan-out knows what it launched.
      const screen = `  Codex was here earlier\n${trustScreen(fixture)}`;
      let reads = 0;
      const keys: string[] = [];
      const svc = new FanOutService({
        daemon: makeDaemonFake().port,
        renderer: makeRendererFake().port,
        worktrees: makeWorktreesFake(),
        firstRun: {
          readScreen: async () => (++reads > 18 ? screen : 'starting…'),
          sendKey: async (_ptyId, sequence) => { keys.push(sequence); },
        },
        firstRunOptions: clocked(),
      });
      const res = await svc.start(baseReq({ idempotencyKey: `fo-key-trust-${agentCmd}`, agentCmd, titles: ['Task A'] }));
      await svc.settleFirstRunRechecks();
      const row = ledger.list({ id: res.tasks[0].taskId as string })[0];
      expect(row.status).toBe('input_required');
      expect(row.summary).toBe(`worker is waiting on ${display}'s folder trust dialog; it needs a keypress in the pane`);
      expect(keys).toEqual([]);
    });

    it('a fan-out of several gemini workers does not wait for their watches', async () => {
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const svc = new FanOutService({
        daemon: makeDaemonFake().port,
        renderer: makeRendererFake().port,
        worktrees: makeWorktreesFake(),
        firstRun: {
          readScreen: async () => { await gate; return trustScreen('gemini-folder-trust-120x40'); },
          sendKey: async () => undefined,
        },
        firstRunOptions: clocked(),
      });
      // Every read is held: start returns only because no watch is on its path.
      const res = await svc.start(baseReq({ idempotencyKey: 'fo-key-trust-many', agentCmd: 'gemini', titles: ['A', 'B', 'C'] }));
      expect(res.tasks).toHaveLength(3);
      release();
      await svc.settleFirstRunRechecks();
      for (const task of res.tasks) expect(ledger.list({ id: task.taskId as string })[0].status).toBe('input_required');
      // Each settled watch let go of itself.
      expect((svc as unknown as { pendingRechecks: Set<unknown> }).pendingRechecks.size).toBe(0);
    });

    it('leaves a codex worker unwatched', async () => {
      const reads = vi.fn(async () => trustScreen('codex-folder-trust-60x30'));
      const svc = new FanOutService({
        daemon: makeDaemonFake().port,
        renderer: makeRendererFake().port,
        worktrees: makeWorktreesFake(),
        firstRun: { readScreen: reads, sendKey: async () => undefined },
      });
      await svc.start(baseReq({ idempotencyKey: 'fo-key-trust-codex', agentCmd: 'codex', titles: ['Task A'] }));
      await svc.settleFirstRunRechecks();
      expect(reads).not.toHaveBeenCalled();
    });
  });

  // ── F15 ────────────────────────────────────────────────────────────────────

  it('records the neutralised command it actually launched', async () => {
    const daemon = makeDaemonFake();
    const renderer = makeRendererFake();
    const svc = new FanOutService({
      daemon: daemon.port,
      renderer: renderer.port,
      worktrees: makeWorktreesFake(),
    });

    const res = await svc.start(baseReq({ idempotencyKey: 'fo-key-f15', titles: ['Task A'] }));
    const launched = renderer.spawned[0].initialCommand;
    // What main recorded for F2 re-fire is what the renderer was told to launch.
    expect(res.tasks[0].initialCommand).toBe(launched);
    if (process.platform === 'win32') {
      expect(launched.startsWith('claude')).toBe(true);
    } else {
      expect(launched.startsWith(`${MODEL_ENV_MARKER}claude `)).toBe(true);
    }
  });

  it('moves a worker whose first turn died on its model to input_required', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-f15-ledger-'));
    const ledger = new TaskLedger({ dir });
    setTaskLedgerForTests(ledger);
    try {
      const screen = [
        '> do the thing',
        '',
        "There's an issue with the selected model (glm-5.3)",
        '',
      ].join('\n');
      const keys: string[] = [];
      const daemon = makeDaemonFake();
      const renderer = makeRendererFake();
      const svc = new FanOutService({
        daemon: daemon.port,
        renderer: renderer.port,
        worktrees: makeWorktreesFake(),
        firstRun: {
          readScreen: async () => screen,
          sendKey: async (_p, seq) => {
            keys.push(seq);
          },
        },
      });

      const res = await svc.start(baseReq({ idempotencyKey: 'fo-key-model', titles: ['Task A'] }));
      // The watch ran even though the launch carries the marker — a stem read
      // straight off the recorded command would have said `[`.
      expect(res.tasks[0].firstRunStuck).toBe(true);
      expect(res.tasks[0].firstRunPrompt).toBe('selected-model error');
      // No blind press: this is not a menu, and wmux does not type at one.
      expect(keys).toEqual([]);

      const row = ledger.list({ id: res.tasks[0].taskId as string })[0];
      expect(row.status).toBe('input_required');
      expect(row.summary).toContain('glm-5.3');
      expect(row.summary).toContain('/model <model>');
      // On POSIX the launch DID neutralise the variable, so the summary must
      // not send the operator back to their shell profile for a model it did
      // not set. win32 attaches no marker, so there the profile IS the cause.
      if (process.platform === 'win32') {
        expect(row.summary).toContain('ANTHROPIC_MODEL');
      } else {
        expect(row.summary).toContain('ANTHROPIC_BASE_URL');
      }
    } finally {
      setTaskLedgerForTests(null);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('catches a model error that only lands AFTER the composer painted', async () => {
    // The clean-read exit fires at ~6 s, about when the composer finishes
    // painting — the error needs the first turn to be sent and refused first,
    // so the watch would otherwise call this worker healthy and walk away.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-f15-late-'));
    const ledger = new TaskLedger({ dir });
    setTaskLedgerForTests(ledger);
    try {
      const composer = ['\u276f Try "write a test"', '\u23f5\u23f5 auto mode on'].join('\n');
      const late = ['> do the thing', '', "There's an issue with the selected model (glm-5.3)"].join('\n');
      let reads = 0;
      const svc = new FanOutService({
        daemon: makeDaemonFake().port,
        renderer: makeRendererFake().port,
        worktrees: makeWorktreesFake(),
        firstRun: {
          // The composer for as long as the watch is looking, the error after \u2014
          // keyed on the clean-read budget rather than a magic number, because
          // that budget is exactly how many reads the watch below will take.
          readScreen: async () => {
            reads += 1;
            return reads > FIRST_RUN_CLEAN_READS ? late : composer;
          },
          sendKey: async () => { /* nothing to press on either screen */ },
        },
        // A FAKE clock and a no-op sleep, not a short real deadline. With the
        // real one, Windows' ~15 ms timer granularity makes the first
        // `setTimeout(0)` overshoot a 5 ms deadline, so the watch exits after a
        // single read and the re-check gets the composer instead of the error.
        firstRunOptions: {
          watchMs: 0,
          pollMs: 0,
          deadlineMs: 50,
          sleep: async () => { /* the fake clock is what advances time here */ },
          now: ((): (() => number) => {
            let t = 0;
            return () => (t += 10);
          })(),
          log: () => { /* silent */ },
        },
        firstRunRecheckMs: 0,
      });

      const res = await svc.start(baseReq({ idempotencyKey: 'fo-key-late', titles: ['Task A'] }));
      // The WATCH itself saw a healthy pane: `firstRunStuck` is the one signal
      // only the watch sets, so it stays a fact about the watch no matter when
      // the detached re-check happens to run. The ledger row is deliberately not
      // asserted here — with a 0 ms re-check the row may already have moved, and
      // a test that raced on that would be green or red by machine speed.
      expect(res.tasks[0].ok).toBe(true);
      expect(res.tasks[0].firstRunStuck).toBeUndefined();

      await svc.settleFirstRunRechecks();
      // Pin the read budget: the whole point is that the error was found by a
      // read the WATCH never took. FIRST_RUN_CLEAN_READS during the watch, one
      // after it — a watch that quit early would land here with 2 and still
      // have gone green on the status assertion below.
      expect(reads).toBe(FIRST_RUN_CLEAN_READS + 1);
      const row = ledger.list({ id: res.tasks[0].taskId as string })[0];
      expect(row.status).toBe('input_required');
      expect(row.summary).toContain('glm-5.3');
    } finally {
      setTaskLedgerForTests(null);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('per-worker private temp dir', () => {
  it('points TMPDIR/TMP/TEMP at a dir of its own and hands every spawned or failed-spawn dir to the sweep', async () => {
    const created: string[] = [];
    const registered: Array<[string, string]> = [];
    const removed: string[] = [];
    const renderer = makeRendererFake({ spawnFailOn: (name) => name.endsWith('Task A') });
    const svc = new FanOutService({
      daemon: makeDaemonFake().port,
      renderer: renderer.port,
      worktrees: makeWorktreesFake(),
      workerTempDirs: {
        create: () => {
          const dir = `/tmp/wmux-task-${created.length + 1}`;
          created.push(dir);
          return dir;
        },
        register: (ws, dir) => registered.push([ws, dir]),
        remove: (dir) => removed.push(dir),
      },
    });
    const res = await svc.start({ ...baseReq(), idempotencyKey: 'k-tmp' });
    expect(res.tasks.find((t) => t.title === 'Task B')?.workspaceId).toBe('ws-task-1');
    expect(created).toHaveLength(2);
    const [dirA, dirB] = created;
    // Task A's spawn failed, but a failed spawn can still leave a live
    // session behind: the sweep (which checks live sessions) owns the dir.
    const taskA = res.tasks.find((t) => t.title === 'Task A')!;
    expect(removed).toEqual([]);
    expect(registered).toEqual([[`task:${taskA.taskId}`, dirA], ['ws-task-1', dirB]]);
    const spawnB = renderer.spawned.find((p) => p.name.endsWith('Task B'))!;
    expect(spawnB.env).toMatchObject({ TMPDIR: dirB, TMP: dirB, TEMP: dirB });
  });
});

describe('a spawn that did not launch (#2349)', () => {
  let ledgerDir: string;
  let ledger: TaskLedger;
  beforeEach(() => {
    ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-2349-ledger-'));
    ledger = new TaskLedger({ dir: ledgerDir });
    setTaskLedgerForTests(ledger);
  });
  afterEach(() => {
    setTaskLedgerForTests(null);
    fs.rmSync(ledgerDir, { recursive: true, force: true });
  });

  /** The daemon fake, with task.mission.close rejected the way a rate-limited
   *  RPC rejects in the storm that refused the spawn. */
  function closeRejectingDaemon() {
    const daemon = makeDaemonFake();
    const inner = daemon.port.rpc;
    daemon.port.rpc = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === 'task.mission.close') {
        await inner(method, params);
        throw new Error('rate limited (global)');
      }
      return inner(method, params);
    });
    return daemon;
  }

  it('a spawn the renderer answered with an error keeps its worktree, and still writes the row when the close RPC rejects', async () => {
    const worktrees = makeWorktreesFake();
    const daemon = closeRejectingDaemon();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const svc = new FanOutService({
        daemon: daemon.port,
        renderer: makeRendererFake({ spawnFailOn: () => true }).port,
        worktrees,
      });
      const res = await svc.start(baseReq({ idempotencyKey: 'k-2349-error', titles: ['Task A'] }));
      const task = res.tasks[0];
      expect(task).toMatchObject({ ok: false, error: 'renderer spawn failed: spawn fail' });
      // The renderer was asked for the pane: whether one survives is not
      // known, so the folder stays for the kept-folder cleanup.
      expect(worktrees.removeWorktree).not.toHaveBeenCalled();
      expect(worktrees.deleteBranchIfAt).not.toHaveBeenCalled();
      expect(task.preservedWorktree).toEqual(expect.any(String));

      expect(daemon.calls.filter((c) => c.method === 'task.mission.close')).toHaveLength(1);
      const row = ledger.get(task.taskId!);
      expect(row).toMatchObject({ status: 'cancelled', title: 'Task A', ownerWorkspaceId: 'ws-ceo' });
      expect(row!.summary).toContain('renderer spawn failed: spawn fail');
      expect(row!.summary).toContain(`worktree kept at ${task.preservedWorktree}`);
      // The rejected close is logged, not swallowed.
      expect(warn.mock.calls.some((c) => String(c[0]).includes('rate limited (global)'))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it('a launch refused before the spawn call removes its worktree (forced) and drops the unchanged branch', async () => {
    const worktrees = makeWorktreesFake();
    const renderer = makeRendererFake();
    const svc = new FanOutService({ daemon: makeDaemonFake().port, renderer: renderer.port, worktrees });
    const res = await svc.start(baseReq({ idempotencyKey: 'k-2349-refused', titles: ['Task A'], mayLaunch: () => 'the agent factory is off' }));
    const task = res.tasks[0];
    expect(renderer.port.spawnWorkspace).not.toHaveBeenCalled();
    expect(task.preservedWorktree).toBeUndefined();
    const plan = worktrees.createWorktree.mock.calls[0][0] as TaskWorktreePlan;
    expect(worktrees.removeWorktree).toHaveBeenCalledWith(plan.repoRoot, plan.repoHash, plan.worktreePath, undefined, { force: true });
    // Only while the branch still sits on the commit it was created from.
    expect(worktrees.deleteBranchIfAt).toHaveBeenCalledWith(plan.repoRoot, plan.repoHash, plan.branch, BASE_OID);
    expect(fs.existsSync(plan.metaDir)).toBe(false);
    const row = ledger.get(task.taskId!);
    expect(row).toMatchObject({ status: 'cancelled' });
    expect(row!.summary).toContain('not launched: the agent factory is off');
    expect(row!.summary).toContain('worktree and branch were removed');
  });

  it('a prompt-file write that failed rolls its worktree back', async () => {
    // A file where the meta dirs go: the task's meta dir cannot be made.
    fs.writeFileSync(path.join(metaRoot, 'meta'), 'not a dir');
    const worktrees = makeWorktreesFake();
    const renderer = makeRendererFake();
    const res = await new FanOutService({ daemon: makeDaemonFake().port, renderer: renderer.port, worktrees })
      .start(baseReq({ idempotencyKey: 'k-2349-prompt', titles: ['Task A'] }));
    const task = res.tasks[0];
    expect(task.error).toContain('prompt file write failed');
    expect(renderer.port.spawnWorkspace).not.toHaveBeenCalled();
    expect(worktrees.removeWorktree).toHaveBeenCalledTimes(1);
    expect(task.preservedWorktree).toBeUndefined();
    expect(ledger.get(task.taskId!)!.summary).toContain('its worktree and branch were removed');
  });

  it('keeps the branch when it moved, and keeps (and records) the folder when the rollback fails', async () => {
    const worktrees = makeWorktreesFake();
    worktrees.deleteBranchIfAt = vi.fn(async () => ({ ok: false as const, error: 'cannot lock ref: is at another commit' }));
    const svc = new FanOutService({
      daemon: makeDaemonFake().port,
      renderer: makeRendererFake().port,
      worktrees,
    });
    const refuse = { mayLaunch: () => 'the agent factory is off' };
    const moved = await svc.start(baseReq({ idempotencyKey: 'k-2349-moved', titles: ['Task A'], ...refuse }));
    expect(ledger.get(moved.tasks[0].taskId!)!.summary).toContain('branch wtask/');
    expect(ledger.get(moved.tasks[0].taskId!)!.summary).toContain('kept');

    worktrees.removeWorktree = vi.fn(async () => ({ ok: false as const, error: 'removeWorktree: git worktree remove failed: busy', preserved: true }));
    worktrees.deleteBranchIfAt.mockClear();
    const kept = await svc.start(baseReq({ idempotencyKey: 'k-2349-kept', titles: ['Task B'], ...refuse }));
    const task = kept.tasks[0];
    expect(task.preservedWorktree).toEqual(expect.any(String));
    expect(worktrees.deleteBranchIfAt).not.toHaveBeenCalled();
    const row = ledger.get(task.taskId!);
    expect(row).toMatchObject({ status: 'cancelled' });
    expect(row!.summary).toContain(`worktree kept at ${task.preservedWorktree}`);
  });

  it('a spawn that threw (a late pane may still come) keeps its worktree but records the row', async () => {
    const worktrees = makeWorktreesFake();
    const daemon = closeRejectingDaemon();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const svc = new FanOutService({
        daemon: daemon.port,
        renderer: { spawnWorkspace: vi.fn(async () => { throw new Error('RPC timeout: fanout.spawnWorkspace (90000ms)'); }) },
        worktrees,
      });
      const res = await svc.start(baseReq({ idempotencyKey: 'k-2349-threw', titles: ['Task A'] }));
      const task = res.tasks[0];
      expect(task.error).toContain('renderer spawn threw');
      expect(worktrees.removeWorktree).not.toHaveBeenCalled();
      expect(worktrees.deleteBranchIfAt).not.toHaveBeenCalled();
      expect(task.preservedWorktree).toEqual(expect.any(String));
      const row = ledger.get(task.taskId!);
      expect(row).toMatchObject({ status: 'cancelled', title: 'Task A' });
      expect(row!.summary).toContain('renderer spawn threw');
      expect(row!.summary).toContain(`worktree kept at ${task.preservedWorktree}`);
    } finally {
      warn.mockRestore();
    }
  });
});
