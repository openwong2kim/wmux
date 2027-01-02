// pr.read / issue.read / ci.read / verdict.read / trustMetrics.read /
// plan.propose: who may call them (a bot with the tool, scoped to its own
// workspace's repo — Moa to any; the operator naming a workspace), and that
// every answer is bounded.
import { __resetConversationMarksForTesting, conversationFolders, noteWordsShown, setConversationMarkSaver, startConversation, takeMarkRefusals } from '../../../factory/conversationMarks';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WakeTaint, expectWakeTaint, setWakeTaint } from '../../../factory/wakeTaint';
import type { RpcContext } from '../../../../shared/rpc';
import type { WakeItem } from '../../../../shared/wake';
import { DEFAULT_BOT_BUDGETS, type BotProfile, type BotRole } from '../../../../shared/bot';
import type { PrLaneFacts } from '../../../../shared/prReview';
import type { PrVerdictRecord } from '../../../../shared/prVerdict';
import { RoomWriter, setFactoryRoomPorts } from '../../../factory/roomWriter';
import { __resetGuestWorkspacesForTesting, expectGuestWorkspaces } from '../../../factory/guestWorkspaces';
import {
  FACTORY_READ_LIMITS,
  createHostSetupGate,
  handleCiRead,
  handleIssueRead,
  handlePlanPropose,
  handlePrRead,
  handleTrustMetricsRead,
  handleVerdictRead,
  mapCiRollup,
  mapLinkedPrs,
  type FactoryReadDeps,
  type InProgress as InProgressAnswer,
  type LinkedPr,
  type OpenTaskRow,
} from '../factoryRead.rpc';

const SHA = 'a'.repeat(40);

function bot(id: string, role: BotRole, workspaceId: string, repoPath?: string, createdAt = 1): BotProfile {
  return {
    version: 1, id, workspaceId, role, name: role, engine: { kind: 'claude-sdk' }, triggers: [], budget: { ...DEFAULT_BOT_BUDGETS[role] },
    ...(repoPath ? { repo: { repoKey: 'github.com/o/x', repoPath } } : {}), enabled: true, createdAt, updatedAt: 1,
  };
}

const BOTS = [
  bot('bot-00000001', 'verifier', 'ws-a', '/repo/a'),
  bot('bot-00000002', 'triage', 'ws-a', '/repo/a'),
  bot('bot-00000003', 'lead', 'ws-b', '/repo/b'),
  bot('bot-00000004', 'moa', 'ws-hq'),
  bot('bot-00000005', 'maintainer', 'ws-a', '/repo/a'),
  bot('bot-00000006', 'lead', 'ws-a', '/repo/a'),
];

const ctxOf = (b: BotProfile): RpcContext => ({ origin: 'local', commanderWorkspace: b.workspaceId, bot: { workspaceId: b.workspaceId, botId: b.id, role: b.role } });
const OPERATOR: RpcContext = { origin: 'local', operator: true } as RpcContext;
const [VERIFIER, TRIAGE, LEAD_B, MOA, MAINTAINER] = BOTS;

const FACTS: PrLaneFacts = {
  number: 7, state: 'OPEN', isDraft: false, isCrossRepository: false, headRefOid: SHA, headRefName: 'wtask/x', baseRefName: 'main',
  author: 'owner', title: 'feat: x', mergedAt: null, mergeCommitOid: null, labels: ['a'], labelsTruncated: false,
  files: Array.from({ length: 150 }, (_, i) => `src/f${i}.ts`), filesTruncated: false, checksHeadOid: SHA,
  checks: [{ name: 'validate', workflow: 'ci', bucket: 'pass', link: '', isRequired: true }], checksTruncated: false,
};

function deps(over: Partial<FactoryReadDeps> = {}): FactoryReadDeps & { roomsDir: string } {
  const roomsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp6-read-'));
  const writer = new RoomWriter({ dir: roomsDir });
  return {
    roomsDir,
    bots: () => ({ listEnabled: () => BOTS, get: (id) => BOTS.find((b) => b.id === id) ?? null }),
    repoKeyOf: async (p) => (p === '/repo/a' ? 'github.com/o/a' : p === '/repo/b' ? 'github.com/o/b' : null),
    readPr: vi.fn(async () => ({ ok: true as const, value: FACTS })),
    listIssues: async () => ({
      ok: true as const,
      issues: Array.from({ length: 40 }, (_, i) => ({ number: i + 1, title: `issue ${i}`, state: 'open' as const, author: 'u', labels: [{ name: 'bug' }], assignees: [], updatedAt: '', url: '', comments: 0 })),
    }),
    issueDetail: async (_p, n) => ({
      ok: true as const,
      detail: {
        number: n, title: 't', state: 'open' as const, stateReason: '', author: 'u', body: 'b'.repeat(9000), bodyTruncated: false, labels: [{ name: 'bug' }],
        assignees: [], createdAt: '', closedAt: '', url: 'u',
        comments: Array.from({ length: 15 }, (_, i) => ({ author: 'c', body: `${i}`.repeat(2000), createdAt: '', url: '', truncated: false })),
      },
    }),
    ciRollup: async () => ({ branch: 'main', headSha: SHA, committedAt: null, state: 'FAILURE', checks: [{ name: 'validate', state: 'FAILURE' }, { name: 'lint', state: 'SUCCESS' }], checksTotal: 2 }),
    verdicts: async () => Array.from({ length: 25 }, (_, i) => ({
      version: 2, repoKey: 'github.com/o/a', prNumber: 7, headSha: SHA, verdict: 'pass', summary: `v${i}`, at: i,
      principal: { workspaceId: 'ws-a', botId: 'bot-00000001', agent: 'bot:verifier' }, evidence: { taskId: `t${i}`, gateHeadSha: SHA },
    } as PrVerdictRecord)),
    trust: async (_p, since, now) => ({
      ok: true as const, ref: 'origin/main', unattributedCommits: 0,
      analysis: { since, now, totals: { merged: 4, revertPrs: 0, reverted: 1, revertRate: 0.25, eligible7d: 2, survived7d: 2, survivalRate7d: 1, medianTimeToRevertHours: 3 }, reverted: [], revertPrs: [] },
    }),
    rooms: () => writer,
    postKey: () => 'wake:w-1:1',
    guestWake: () => false,
    conversationTainted: () => false,
    now: () => 1_000_000,
    ...over,
  };
}

describe('role reads — who may call', () => {
  it('a caller that is neither a bot nor the operator is refused', async () => {
    expect(await handlePrRead({ prNumber: 7 }, { origin: 'local' }, deps())).toMatchObject({ ok: false, code: 'not_bot' });
    expect(await handlePrRead({ prNumber: 7 }, undefined, deps())).toMatchObject({ ok: false, code: 'not_bot' });
  });

  it('every bot holds every read, whatever its role tag', async () => {
    for (const r of [
      await handleIssueRead({}, ctxOf(VERIFIER), deps()),
      await handleCiRead({}, ctxOf(VERIFIER), deps()),
      await handleTrustMetricsRead({}, ctxOf(LEAD_B), deps()),
      await handleVerdictRead({ prNumber: 7 }, ctxOf(MAINTAINER), deps()),
    ]) {
      expect(r).not.toMatchObject({ code: 'surface' });
    }
  });

  it('a bot reads its own workspace\'s repository; another workspace is a Coordinator\'s (Moa) read', async () => {
    const d = deps();
    expect(await handlePrRead({ prNumber: 7 }, ctxOf(VERIFIER), d)).toMatchObject({ ok: true, repoKey: 'github.com/o/a', workspaceId: 'ws-a' });
    expect(d.readPr).toHaveBeenCalledWith('/repo/a', 'github.com/o/a', 7);
    expect(await handlePrRead({ prNumber: 7, workspaceId: 'ws-b' }, ctxOf(VERIFIER), d)).toMatchObject({ ok: false, code: 'cross_workspace' });
    expect(await handlePrRead({ prNumber: 7, workspaceId: 'ws-b' }, ctxOf(MOA), d)).toMatchObject({ ok: true, repoKey: 'github.com/o/b' });
    // Moa's own workspace has no repo: it names one.
    expect(await handlePrRead({ prNumber: 7 }, ctxOf(MOA), d)).toMatchObject({ ok: false, code: 'no_repo' });
  });

  it('a coordinator with no repository reads the oldest bot\'s whose repository counts (botRepo: a repo key and a folder)', async () => {
    const lead = { ...bot('bot-0000000a', 'moa', 'ws-c', undefined, 1), template: 'coordinator' as const };
    // The oldest has a folder but no repo key a bot acts on: skipped.
    const half = { ...bot('bot-0000000b', 'lead', 'ws-c', '/repo/half', 2), repo: { repoKey: 'not a key', repoPath: '/repo/half' } };
    const dev = bot('bot-0000000c', 'lead', 'ws-c', '/repo/c', 3);
    const all = [lead, half, dev];
    const d = deps({ bots: () => ({ listEnabled: () => all, get: (id) => all.find((b) => b.id === id) ?? null }), repoKeyOf: async (p) => (p === '/repo/c' ? 'github.com/o/c' : p === '/repo/half' ? 'github.com/o/half' : null) });
    expect(await handlePrRead({ prNumber: 7 }, ctxOf(lead), d)).toMatchObject({ ok: true, repoKey: 'github.com/o/c' });
    expect(d.readPr).toHaveBeenCalledWith('/repo/c', 'github.com/o/c', 7);
  });

  it('pr_read names the head ref a verify checkout fetches for the repository\'s host', async () => {
    expect(await handlePrRead({ prNumber: 7 }, ctxOf(VERIFIER), deps())).toMatchObject({ ok: true, pr: { fetchRef: 'pull/7/head' } });
    // A GitLab repository: its merge request's head ref (what fan-out accepts there).
    const gitlab = deps({ repoKeyOf: async (p) => (p === '/repo/a' ? 'gitlab.example.com/group/sub/proj' : null) });
    expect(await handlePrRead({ prNumber: 7 }, ctxOf(VERIFIER), gitlab)).toMatchObject({ ok: true, pr: { fetchRef: 'merge-requests/7/head' } });
  });

  it('the Coordinator read is the live profile\'s template, not the role tag', async () => {
    const promoted = BOTS.map((b) => (b.id === VERIFIER.id ? { ...b, template: 'coordinator' as const } : b.id === MOA.id ? { ...b, template: 'developer' as const } : b));
    const d = deps({ bots: () => ({ listEnabled: () => promoted, get: (id) => promoted.find((b) => b.id === id) ?? null }) });
    expect(await handlePrRead({ prNumber: 7, workspaceId: 'ws-b' }, ctxOf(VERIFIER), d)).toMatchObject({ ok: true, repoKey: 'github.com/o/b' });
    expect(await handlePrRead({ prNumber: 7, workspaceId: 'ws-b' }, ctxOf(MOA), d)).toMatchObject({ ok: false, code: 'cross_workspace' });
    for (const read of [handleIssueRead, handleCiRead, handleTrustMetricsRead]) {
      expect(await read({ workspaceId: 'ws-b' }, ctxOf(TRIAGE), deps())).toMatchObject({ ok: false, code: 'cross_workspace' });
    }
  });

  it('the repository comes from a bot profile, never from params', async () => {
    const d = deps();
    expect(await handlePrRead({ prNumber: 7, repoPath: '/etc', repoKey: 'github.com/evil/x' }, ctxOf(VERIFIER), d)).toMatchObject({ ok: true, repoKey: 'github.com/o/a' });
    expect(d.readPr).toHaveBeenCalledWith('/repo/a', 'github.com/o/a', 7);
  });

  it('a bot that is not running (unknown, disabled, other workspace) is refused', async () => {
    const ghost: RpcContext = { origin: 'local', bot: { workspaceId: 'ws-a', botId: 'bot-0000ffff', role: 'verifier' } };
    expect(await handlePrRead({ prNumber: 7 }, ghost, deps())).toMatchObject({ ok: false, code: 'not_attributed' });
    const moved: RpcContext = { origin: 'local', bot: { workspaceId: 'ws-z', botId: VERIFIER.id, role: 'verifier' } };
    expect(await handlePrRead({ prNumber: 7 }, moved, deps())).toMatchObject({ ok: false, code: 'not_attributed' });
  });

  it('the operator names the workspace', async () => {
    expect(await handlePrRead({ prNumber: 7 }, OPERATOR, deps())).toMatchObject({ ok: false, code: 'invalid' });
    expect(await handlePrRead({ prNumber: 7, workspaceId: 'ws-a' }, OPERATOR, deps())).toMatchObject({ ok: true });
    expect(await handlePrRead({ prNumber: 7, workspaceId: 'ws-nobots' }, OPERATOR, deps())).toMatchObject({ ok: false, code: 'no_repo' });
  });

  it('invalid numbers are refused before anything is read', async () => {
    const d = deps();
    for (const prNumber of [0, -1, 1.5, '7', undefined]) {
      expect(await handlePrRead({ prNumber }, ctxOf(VERIFIER), d)).toMatchObject({ ok: false, code: 'invalid' });
    }
    expect(d.readPr).not.toHaveBeenCalled();
  });
});

describe('role reads — bounded answers', () => {
  it('pr.read caps files and reports truncation', async () => {
    const r = (await handlePrRead({ prNumber: 7 }, ctxOf(VERIFIER), deps())) as { pr: { files: string[]; filesTruncated: boolean; checks: unknown[] } };
    expect(r.pr.files).toHaveLength(FACTORY_READ_LIMITS.PR_FILES);
    expect(r.pr.filesTruncated).toBe(true);
    expect(r.pr.checks).toEqual([{ name: 'validate', bucket: 'pass', required: true }]);
  });

  it('a gh failure is a refusal (rate limits named)', async () => {
    const d = deps({ readPr: async () => ({ ok: false, code: 'rate-limited', message: 'slow down', retryAt: 1 }) });
    expect(await handlePrRead({ prNumber: 7 }, ctxOf(VERIFIER), d)).toMatchObject({ ok: false, code: 'rate_limited' });
  });

  it('issue.read lists at most 30 and cuts one issue\'s body and comments', async () => {
    const list = (await handleIssueRead({}, ctxOf(TRIAGE), deps())) as { issues: unknown[]; truncated: boolean };
    expect(list.issues).toHaveLength(FACTORY_READ_LIMITS.ISSUE_LIST);
    expect(list.truncated).toBe(true);
    const one = (await handleIssueRead({ issueNumber: 3 }, ctxOf(TRIAGE), deps())) as { issue: { body: string; bodyTruncated: boolean; comments: Array<{ body: string }>; commentsTruncated: boolean } };
    expect(one.issue.body.length).toBeLessThanOrEqual(FACTORY_READ_LIMITS.ISSUE_BODY + 1);
    expect(one.issue.bodyTruncated).toBe(true);
    expect(one.issue.comments).toHaveLength(FACTORY_READ_LIMITS.ISSUE_COMMENTS);
    expect(one.issue.comments[0].body.length).toBeLessThanOrEqual(FACTORY_READ_LIMITS.ISSUE_COMMENT_BODY + 1);
  });

  it('ci.read lists the failing checks of main', async () => {
    const r = await handleCiRead({ workspaceId: 'ws-a' }, ctxOf(MOA), deps());
    expect(r).toMatchObject({ ok: true, ci: { branch: 'main', state: 'FAILURE', failing: ['validate'] } });
  });

  it('verdict_read brings the connected folders a verdict came from, and their names stay with main', async () => {
    setConversationMarkSaver(async () => undefined);
    try {
      startConversation(VERIFIER.id, { tainted: true, signedIn: false }, { fresh: true });
      const all = (await deps().verdicts('github.com/o/r', 7)).map((v, n) => (n === 24 ? { ...v, readFolders: ['/docs'] } : v));
      const r = await handleVerdictRead({ prNumber: 7 }, ctxOf(VERIFIER), deps({ verdicts: async () => all }));
      expect(conversationFolders(VERIFIER.id)).toEqual(['/docs']);
      expect(JSON.stringify(r)).not.toContain('/docs');
    } finally {
      setConversationMarkSaver(null);
      __resetConversationMarksForTesting();
    }
  });

  it('verdict.read returns the newest 20', async () => {
    const r = (await handleVerdictRead({ prNumber: 7 }, ctxOf(VERIFIER), deps())) as { verdicts: Array<{ summary: string }>; truncated: boolean };
    expect(r.verdicts).toHaveLength(FACTORY_READ_LIMITS.VERDICTS);
    expect(r.verdicts[0].summary).toBe('v24');
    expect(r.truncated).toBe(true);
  });

  it('trustMetrics.read: totals over the asked window, bounded days', async () => {
    const trust = vi.fn(deps().trust);
    const r = await handleTrustMetricsRead({ workspaceId: 'ws-a', sinceDays: 14 }, ctxOf(MOA), deps({ trust }));
    expect(r).toMatchObject({ ok: true, sinceDays: 14, totals: { merged: 4, revertRate: 0.25 } });
    expect(trust).toHaveBeenCalledWith('/repo/a', 1_000_000 - 14 * 86_400_000, 1_000_000);
    expect(await handleTrustMetricsRead({ workspaceId: 'ws-a', sinceDays: 400 }, ctxOf(MOA), deps())).toMatchObject({ ok: false, code: 'invalid' });
    const shallow = deps({ trust: async () => ({ ok: false, code: 'shallow', message: 'shallow clone' }) });
    expect(await handleTrustMetricsRead({ workspaceId: 'ws-a' }, ctxOf(MOA), shallow)).toMatchObject({ ok: false, code: 'shallow' });
  });

  it('maps the default-branch GraphQL answer', () => {
    const raw = { data: { repository: { defaultBranchRef: { name: 'main', target: { oid: SHA, committedDate: 'd', statusCheckRollup: { state: 'FAILURE', contexts: { totalCount: 2, nodes: [
      { __typename: 'CheckRun', name: 'validate', conclusion: 'FAILURE', status: 'COMPLETED' },
      { __typename: 'StatusContext', context: 'ci/legacy', state: 'SUCCESS' },
    ] } } } } } } };
    expect(mapCiRollup(raw)).toEqual({ branch: 'main', headSha: SHA, committedAt: 'd', state: 'FAILURE', checks: [{ name: 'validate', state: 'FAILURE' }, { name: 'ci/legacy', state: 'SUCCESS' }], checksTotal: 2 });
    expect(mapCiRollup({ data: {} })).toBeNull();
  });
});

describe('role reads — work already under way on an issue or a PR', () => {
  const LEAD_A = BOTS[5];
  const ISSUE_THREAD = 'issue:github.com/o/a#1';
  const PR3: LinkedPr = { number: 3, title: 'fix: the bug of #1', isDraft: false, author: 'owner', headRefName: 'wtask/t-3', url: 'https://github.com/o/a/pull/3' };
  const TASK: OpenTaskRow = { taskId: 't-3', title: 'Fix #1', status: 'in_progress', ownerWorkspaceId: 'ws-a', botId: TRIAGE.id, threadId: ISSUE_THREAD };

  it('the coordinator asked to handle #1 reads the issue bot\'s open PR #3 that closes it and its open task', async () => {
    const d = deps({ linkedPrs: async () => [PR3], openTasks: (ids) => [TASK].filter((t) => ids.includes(t.threadId)) });
    (d.rooms() as RoomWriter).post({
      workspaceId: 'ws-a', threadId: ISSUE_THREAD, kind: 'status', actor: { kind: 'bot', workspaceId: 'ws-a', botId: TRIAGE.id },
      title: 'Opened PR #3 for #1', refs: { pr: 3 },
    });
    const r = (await handleIssueRead({ issueNumber: 1 }, ctxOf(LEAD_A), d)) as { issue: { state: string }; inProgress: InProgressAnswer };
    expect(r.issue.state).toBe('open');
    expect(r.inProgress.prs).toEqual([{ ...PR3, botId: TRIAGE.id }]);
    expect(r.inProgress.tasks).toEqual([TASK]);
    expect(r.inProgress.cards).toEqual([expect.objectContaining({ kind: 'status', title: 'Opened PR #3 for #1', botId: TRIAGE.id, pr: 3 })]);
    expect(r.inProgress.prsUnknown).toBeUndefined();
  });

  it('issue_read names a bot\'s own card of an earlier marked conversation without its title', async () => {
    const d = deps({});
    (d.rooms() as RoomWriter).post({
      workspaceId: 'ws-a', threadId: ISSUE_THREAD, kind: 'status', actor: { kind: 'bot', workspaceId: 'ws-a', botId: LEAD_A.id },
      title: 'What the page said', marks: { botId: LEAD_A.id, conversation: 'earlier', tainted: true },
    });
    const titles = async (b: BotProfile) => ((await handleIssueRead({ issueNumber: 1 }, ctxOf(b), d)) as { inProgress: InProgressAnswer }).inProgress.cards.map((c) => c.title);
    expect(await titles(LEAD_A)).toEqual([expect.stringContaining('earlier conversation')]);
    expect(await titles(TRIAGE)).toEqual(['What the page said']);
  });

  it('issue_read and pr_read bring the connected folders the cards and tasks they name came from', async () => {
    setConversationMarkSaver(async () => undefined);
    try {
      for (const [read, folders] of [[handleIssueRead, ['/docs', '/letters']], [handlePrRead, ['/letters']]] as const) {
        const d = deps({ openTasks: () => [{ ...TASK, readFolders: ['/letters'] }] });
        (d.rooms() as RoomWriter).post({ workspaceId: 'ws-a', threadId: ISSUE_THREAD, kind: 'status', actor: { kind: 'bot', workspaceId: 'ws-a', botId: TRIAGE.id }, title: 'Acme figures', marks: { botId: TRIAGE.id, conversation: 'c', connectedRead: ['/docs'] } });
        startConversation(LEAD_A.id, { tainted: false, signedIn: false }, { fresh: true });
        const r = await read({ issueNumber: 1, prNumber: 3 }, ctxOf(LEAD_A), d);
        expect(r).toMatchObject({ ok: true });
        expect(JSON.stringify(r)).not.toContain('/letters');
        expect(conversationFolders(LEAD_A.id)).toEqual(folders);
      }
    } finally {
      setConversationMarkSaver(null);
      __resetConversationMarksForTesting();
    }
  });

  it('a PR a bot\'s card named that the host does not link is read fresh and kept while open', async () => {
    const readPr = vi.fn(async (_p: string, _k: string, n: number) => ({ ok: true as const, value: { ...FACTS, number: n, state: n === 4 ? 'OPEN' : 'CLOSED' } }));
    const d = deps({ linkedPrs: async () => [], readPr });
    for (const pr of [4, 5]) {
      (d.rooms() as RoomWriter).post({ workspaceId: 'ws-a', threadId: ISSUE_THREAD, kind: 'status', actor: { kind: 'bot', workspaceId: 'ws-a', botId: MAINTAINER.id }, title: `PR #${pr}`, refs: { pr } });
    }
    const r = (await handleIssueRead({ issueNumber: 1 }, ctxOf(LEAD_A), d)) as { inProgress: InProgressAnswer };
    expect(r.inProgress.prs.map((p) => [p.number, p.botId])).toEqual([[4, MAINTAINER.id]]);
    expect(readPr).toHaveBeenCalledTimes(2);
  });

  it('a failed linked-PR read still answers the issue and says why the PRs are not known', async () => {
    const d = deps({ linkedPrs: async () => ({ error: 'GitHub rate limit' }) });
    const r = (await handleIssueRead({ issueNumber: 1 }, ctxOf(LEAD_A), d)) as { ok: boolean; inProgress: InProgressAnswer };
    expect(r.ok).toBe(true);
    expect(r.inProgress.prs).toEqual([]);
    expect(r.inProgress.prsUnknown).toContain('GitHub rate limit');
    const none = (await handleIssueRead({ issueNumber: 1 }, ctxOf(LEAD_A), deps())) as { inProgress: InProgressAnswer };
    expect(none.inProgress.prsUnknown).toContain('not read');
  });

  it('the answer is bounded, and a task across a guest workspace\'s boundary is left out', async () => {
    const many = Array.from({ length: 15 }, (_, i) => ({ ...PR3, number: 100 + i }));
    const foreign: OpenTaskRow = { ...TASK, taskId: 't-x', ownerWorkspaceId: 'ws-guest' };
    const d = deps({ linkedPrs: async () => many, openTasks: () => [TASK, foreign] });
    expectGuestWorkspaces();
    try {
      const r = (await handleIssueRead({ issueNumber: 1 }, ctxOf(LEAD_A), d)) as { inProgress: InProgressAnswer };
      expect(r.inProgress.prs).toHaveLength(FACTORY_READ_LIMITS.IN_PROGRESS_PRS);
      expect(r.inProgress.tasks.map((t) => t.taskId)).toEqual(['t-3']);
    } finally {
      __resetGuestWorkspacesForTesting();
    }
  });

  it('a card-named PR that cannot be read is named as unknown, not dropped as closed, and its thread is still searched for tasks', async () => {
    const onPr: OpenTaskRow = { ...TASK, taskId: 't-9', threadId: 'pr:github.com/o/a#9' };
    const readPr = vi.fn(async () => ({ ok: false as const, code: 'error' as const, message: 'GitHub rate limit' }));
    const d = deps({ linkedPrs: async () => [], readPr, openTasks: (ids) => [onPr].filter((t) => ids.includes(t.threadId)) });
    (d.rooms() as RoomWriter).post({ workspaceId: 'ws-a', threadId: ISSUE_THREAD, kind: 'status', actor: { kind: 'bot', workspaceId: 'ws-a', botId: MAINTAINER.id }, title: 'PR #9', refs: { pr: 9 } });
    const r = (await handleIssueRead({ issueNumber: 1 }, ctxOf(LEAD_A), d)) as { inProgress: InProgressAnswer };
    expect(r.inProgress.prs).toEqual([]);
    expect(r.inProgress.prsUnknown).toContain('PR #9 could not be read');
    expect(r.inProgress.tasks).toEqual([onPr]);
  });

  it('open tasks or cards that cannot be read are named as unknown, never read as none', async () => {
    const d = deps({ linkedPrs: async () => [], openTasks: () => { throw new Error('ledger busy'); } });
    const r = (await handleIssueRead({ issueNumber: 1 }, ctxOf(LEAD_A), d)) as { inProgress: InProgressAnswer };
    expect(r.inProgress.tasks).toEqual([]);
    expect(r.inProgress.tasksUnknown).toContain('ledger busy');
    const noRoom = deps({ linkedPrs: async () => [], openTasks: () => [], rooms: () => null });
    const n = (await handleIssueRead({ issueNumber: 1 }, ctxOf(LEAD_A), noRoom)) as { inProgress: InProgressAnswer };
    expect(n.inProgress.cards).toEqual([]);
    expect(n.inProgress.cardsUnknown).toBeTruthy();
    const pr = (await handlePrRead({ prNumber: 7 }, ctxOf(LEAD_A), d)) as { inProgress: { tasks: OpenTaskRow[]; tasksUnknown?: string } };
    expect(pr.inProgress.tasksUnknown).toContain('ledger busy');
  });

  it('a PR goes to the bot of its open task, else to the first card naming it, not a later verdict', async () => {
    const d = deps({ linkedPrs: async () => [PR3], openTasks: () => [] });
    (d.rooms() as RoomWriter).post({ workspaceId: 'ws-a', threadId: ISSUE_THREAD, kind: 'status', actor: { kind: 'bot', workspaceId: 'ws-a', botId: TRIAGE.id }, title: 'Opened PR #3', refs: { pr: 3 } });
    (d.rooms() as RoomWriter).post({ workspaceId: 'ws-a', threadId: ISSUE_THREAD, kind: 'status', actor: { kind: 'bot', workspaceId: 'ws-a', botId: MAINTAINER.id }, title: 'Verdict on PR #3', refs: { pr: 3 } });
    const first = (await handleIssueRead({ issueNumber: 1 }, ctxOf(LEAD_A), d)) as { inProgress: InProgressAnswer };
    expect(first.inProgress.prs[0]?.botId).toBe(TRIAGE.id);
    const withTask = deps({ linkedPrs: async () => [PR3], openTasks: (ids) => [{ ...TASK, botId: MAINTAINER.id, threadId: 'pr:github.com/o/a#3' }].filter((t) => ids.includes(t.threadId)) });
    (withTask.rooms() as RoomWriter).post({ workspaceId: 'ws-a', threadId: ISSUE_THREAD, kind: 'status', actor: { kind: 'bot', workspaceId: 'ws-a', botId: TRIAGE.id }, title: 'Opened PR #3', refs: { pr: 3 } });
    const owned = (await handleIssueRead({ issueNumber: 1 }, ctxOf(LEAD_A), withTask)) as { inProgress: InProgressAnswer };
    expect(owned.inProgress.prs[0]?.botId).toBe(MAINTAINER.id);
  });

  it('the card-named PRs read are the newest three distinct ones: a PR named early and again last is kept', async () => {
    const readPr = vi.fn(async (_p: string, _k: string, n: number) => ({ ok: true as const, value: { ...FACTS, number: n, state: 'OPEN' } }));
    const d = deps({ linkedPrs: async () => [], readPr, openTasks: () => [] });
    for (const pr of [10, 11, 12, 13, 10]) {
      (d.rooms() as RoomWriter).post({ workspaceId: 'ws-a', threadId: ISSUE_THREAD, kind: 'status', actor: { kind: 'bot', workspaceId: 'ws-a', botId: MAINTAINER.id }, title: `PR #${pr}`, refs: { pr } });
    }
    const r = (await handleIssueRead({ issueNumber: 1 }, ctxOf(LEAD_A), d)) as { inProgress: InProgressAnswer };
    expect(r.inProgress.prs.map((p) => p.number)).toEqual([10, 13, 12]);
  });

  it('pr_read carries the open tasks on the PR\'s thread', async () => {
    const onPr: OpenTaskRow = { ...TASK, threadId: 'pr:github.com/o/a#7' };
    const d = deps({ openTasks: (ids) => [onPr].filter((t) => ids.includes(t.threadId)) });
    const r = (await handlePrRead({ prNumber: 7 }, ctxOf(LEAD_A), d)) as { inProgress: { tasks: OpenTaskRow[] } };
    expect(r.inProgress.tasks).toEqual([onPr]);
  });

  it('maps the linked-PR GraphQL answer: open PRs only', () => {
    const raw = { data: { repository: { issue: { closedByPullRequestsReferences: { nodes: [
      { number: 3, title: 'fix', state: 'OPEN', isDraft: true, url: 'u', headRefName: 'wtask/t-3', author: { login: 'owner' } },
      { number: 2, title: 'old', state: 'MERGED', isDraft: false, url: 'u2', headRefName: 'b', author: null },
    ] } } } } };
    expect(mapLinkedPrs(raw)).toEqual([{ number: 3, title: 'fix', isDraft: true, author: 'owner', headRefName: 'wtask/t-3', url: 'u' }]);
    expect(mapLinkedPrs({ data: { repository: { issue: null } } })).toBeNull();
  });
});

describe('in a look around', () => {
  const lookOf = (botId: string): void => {
    const runningWake = (id: string) => (id === botId ? { item: { id: 'w-look', botId, workspaceId: 'ws', reason: { kind: 'look' as const, slot: 1 }, priority: 2, enqueuedAt: 1, attempts: 1, state: 'running' as const } as WakeItem, startedAt: 1 } : null);
    setWakeTaint(new WakeTaint({ facts: () => [], handoff: () => null, taskRow: () => null, runningWake }), runningWake);
  };
  afterEach(() => {
    setWakeTaint(null);
    expectWakeTaint(false);
  });

  it('a Coordinator reads its own workspace only', async () => {
    lookOf(MOA.id);
    expect(await handlePrRead({ prNumber: 7, workspaceId: 'ws-b' }, ctxOf(MOA), deps())).toMatchObject({ ok: false, code: 'cross_workspace' });
  });

  it('a signed-out GitLab host is refused without asking the owner', async () => {
    lookOf(VERIFIER.id);
    const ask = vi.fn();
    const gate = vi.fn(async () => ({ ok: false as const, reason: 'unauthenticated' as const, message: 'not signed in' }));
    const d = deps({ repoKeyOf: async () => 'gitlab.example.com/group/proj', hostReady: createHostSetupGate({ gate, ask }) });
    expect(await handlePrRead({ prNumber: 7 }, ctxOf(VERIFIER), d)).toMatchObject({ ok: false, code: 'host_not_connected' });
    expect(ask).not.toHaveBeenCalled();
  });
});

describe('GitLab host gate', () => {
  const GL = 'gitlab.example.com/group/sub/proj';
  const glDeps = (over: Partial<FactoryReadDeps> = {}) => deps({ repoKeyOf: async (p) => (p === '/repo/a' ? GL : 'github.com/o/b'), ...over });

  it('asks the owner once per host while glab cannot read it, and every read gets one clear refusal', async () => {
    const gate = vi.fn(async () => ({ ok: false as const, reason: 'unauthenticated' as const, message: 'GitLab CLI is not authenticated for gitlab.example.com' }));
    const ask = vi.fn();
    const d = glDeps({ hostReady: createHostSetupGate({ gate, ask }) });
    const answers = [
      await handlePrRead({ prNumber: 7 }, ctxOf(VERIFIER), d),
      await handleIssueRead({}, ctxOf(TRIAGE), d),
      await handleCiRead({}, ctxOf(MAINTAINER), d),
      await handlePrRead({ prNumber: 8 }, ctxOf(VERIFIER), d),
    ];
    for (const a of answers) {
      expect(a).toMatchObject({ ok: false, code: 'host_not_connected' });
      expect((a as { message: string }).message).toContain('gitlab.example.com');
    }
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask).toHaveBeenCalledWith('ws-a', 'gitlab.example.com', 'GitLab CLI is not authenticated for gitlab.example.com');
    expect(d.readPr).not.toHaveBeenCalled();
    // A GitHub repository never asks glab.
    expect(await handlePrRead({ prNumber: 7, workspaceId: 'ws-b' }, ctxOf(MOA), d)).toMatchObject({ ok: true, repoKey: 'github.com/o/b' });
    expect(gate).toHaveBeenCalledTimes(4);
  });

  it('reads once glab is connected, and asks again only after it breaks again', async () => {
    let ok = false;
    const gate = vi.fn(async () => (ok ? { ok: true as const } : { ok: false as const, reason: 'cli-missing' as const, message: 'GitLab CLI (glab) is not installed' }));
    const ask = vi.fn();
    const ready = createHostSetupGate({ gate, ask });
    const scope = { repoPath: '/repo/a', repoKey: GL, workspaceId: 'ws-a' };
    expect((await ready(scope))?.message).toContain('not connected');
    expect(await ready({ ...scope, workspaceId: 'ws-b' })).toMatchObject({ code: 'host_not_connected' });
    expect(ask).toHaveBeenCalledTimes(1);
    ok = true;
    expect(await ready(scope)).toBeNull();
    const d = glDeps({ hostReady: ready });
    expect(await handlePrRead({ prNumber: 7 }, ctxOf(VERIFIER), d)).toMatchObject({ ok: true, repoKey: GL });
    expect(d.readPr).toHaveBeenCalledWith('/repo/a', GL, 7);
    ok = false;
    expect((await ready(scope))?.message).toContain('not connected');
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('a host not reached just now (or a gate that throws) is a transient read_failed: no card, nothing kept', async () => {
    const ask = vi.fn();
    let blip = true;
    const ready = createHostSetupGate({
      gate: async () => (blip ? { ok: false as const, reason: 'unreachable' as const, message: 'GitLab on gitlab.example.com could not be reached just now' } : { ok: false as const, reason: 'unauthenticated' as const, message: 'signed out' }),
      ask,
    });
    const scope = { repoPath: '/repo/a', repoKey: GL, workspaceId: 'ws-a' };
    expect(await ready(scope)).toMatchObject({ code: 'read_failed', message: expect.stringContaining('could not be reached') });
    expect(await handlePrRead({ prNumber: 7 }, ctxOf(VERIFIER), glDeps({ hostReady: ready }))).toMatchObject({ ok: false, code: 'read_failed' });
    expect(ask).not.toHaveBeenCalled();
    blip = false;
    expect(await ready(scope)).toMatchObject({ code: 'host_not_connected' });
    expect(ask).toHaveBeenCalledTimes(1);
    const thrown = createHostSetupGate({ gate: async () => { throw new Error('spawn failed'); }, ask });
    expect(await thrown(scope)).toMatchObject({ code: 'read_failed' });
    expect(ask).toHaveBeenCalledTimes(1);
  });
});

describe('plan.propose', () => {
  it('keeps which conversation a plan was proposed in, and tells no bot', async () => {
    const d = { ...deps(), postKey: () => undefined };
    const inGeneral = vi.spyOn(d.rooms()!, 'originInGeneral');
    for (const [thread, from] of [[`dm:${MOA.id}`, `dm:${MOA.id}`], [null, 'general']] as const) {
      setFactoryRoomPorts(() => ({ currentWakeThread: () => thread as never, currentWake: () => ({ wakeId: 'w-1', attempt: 1, askedAt: 7, handoffId: 'h-1' }) }));
      try {
        const r = await handlePlanPropose({ title: 'Plan', items: [{ workspaceId: 'ws-b', title: 'x', size: 'S', why: 'y' }] }, ctxOf(MOA), d) as { card: { id: string } };
        expect(r.card).not.toHaveProperty('work');
        expect(d.rooms()!.get('ws-hq', r.card.id)?.work).toMatchObject({ bots: [MOA.id], from, ws: 'ws-hq', at: 7 });
      } finally {
        setFactoryRoomPorts(() => ({}));
      }
    }
    expect(inGeneral.mock.calls).toEqual([[expect.objectContaining({ botId: MOA.id }), 7, 'h-1']]);
  });

  const ITEM = { workspaceId: 'ws-b', title: 'Fix the flaky test', size: 'S', why: 'it fails one run in five' };

  it('a Coordinator plans across workspaces: one open plan card in a plan thread of its room', async () => {
    const d = deps();
    const r = await handlePlanPropose({ title: 'Plan for Monday', items: [ITEM, { ...ITEM, workspaceId: 'ws-a', size: 'M' }], body: 'Two items.' }, ctxOf(MOA), d);
    expect(r).toMatchObject({ ok: true, card: { kind: 'plan', state: 'open', workspaceId: 'ws-hq', actor: { kind: 'bot', botId: MOA.id } } });
    const card = (r as { card: { threadId: string; body: string } }).card;
    expect(card.threadId).toMatch(/^plan:p-/);
    expect(card.body).toContain('1. **Fix the flaky test** — workspace `ws-b`, size S.');
    expect(card.body).toContain('Two items.');
    // Its card says to main alone that its conversation was clean.
    startConversation(MOA.id, { tainted: false, signedIn: false }, { fresh: true });
    expect(await handlePlanPropose({ title: 'A clean plan', items: [ITEM] }, ctxOf(MOA), { ...d, postKey: () => 'another' })).toMatchObject({ ok: true, card: expect.not.objectContaining({ clean: true }) });
    __resetConversationMarksForTesting();
    expect(['Plan for Monday', 'A clean plan'].map((t) => d.rooms()!.find('ws-hq', (c) => c.title === t)?.clean)).toEqual([undefined, true]);
    // Same wake key: the same card, not a second one.
    expect(await handlePlanPropose({ title: 'Plan for Monday', items: [ITEM] }, ctxOf(MOA), d)).toMatchObject({ duplicate: true });
  });

  it('a wake not known clean proposes no plan', async () => {
    for (const g of [true, 'unknown'] as const) {
      const d = deps({ guestWake: () => g });
      expect(await handlePlanPropose({ title: 'Plan', items: [ITEM] }, ctxOf(MOA), d)).toMatchObject({ ok: false, code: 'not_authorized', message: expect.stringContaining('external guest') });
      expect((d.rooms() as RoomWriter).read('ws-hq', { guests: true }).cards).toHaveLength(0);
    }
  });

  it.each([false, true])('nor does one that may hold something from a signed-in app (a wake\'s own: %s)', async (ofWake) => {
    const d = deps();
    const { botId } = ctxOf(MOA).bot as { botId: string };
    const propose = (title: string) => handlePlanPropose({ title, items: [ITEM] }, ctxOf(MOA), d);
    startConversation(botId, { tainted: false, signedIn: false }, { ofWake });
    expect(await propose('Plan')).toMatchObject({ ok: true });
    noteWordsShown(botId, { botId, conversation: 'mail-turn', tainted: true, signedIn: true, ofWake: true });
    takeMarkRefusals(botId);
    expect(await propose('Plan two')).toMatchObject({ ok: false, code: 'not_authorized', message: expect.stringContaining('may hold something from a signed-in app') });
    expect([...takeMarkRefusals(botId)]).toEqual(['maybeSignedIn']);
    __resetConversationMarksForTesting();
  });

  it('a conversation that took in outside text proposes no plan, even when its wake is the owner\'s', async () => {
    const d = deps({ conversationTainted: () => true });
    expect(await handlePlanPropose({ title: 'Plan', items: [ITEM] }, ctxOf(MOA), d)).toMatchObject({ ok: false, code: 'not_authorized', message: expect.stringContaining('saves nothing that runs later') });
    // It names the owner's control that starts a clean one.
    expect(await handlePlanPropose({ title: 'Plan', items: [ITEM] }, ctxOf(MOA), d)).toMatchObject({ message: expect.stringContaining('New conversation, on your profile in the Bots page') });
    expect((d.rooms() as RoomWriter).read('ws-hq', { guests: true }).cards).toHaveLength(0);
  });

  it('a newer plan supersedes the bot\'s older plan still open; another bot\'s stays open', async () => {
    let key = 0;
    const d = deps({ postKey: () => `wake:w-${++key}:1` });
    const writer = d.rooms() as RoomWriter;
    const first = (await handlePlanPropose({ title: 'Plan one', items: [ITEM] }, ctxOf(MOA), d)) as { card: { id: string } };
    const other = writer.append({ workspaceId: 'ws-hq', threadId: 'plan:p-other', kind: 'plan', actor: { kind: 'bot', workspaceId: 'ws-hq', botId: 'bot-0000beef' }, title: 'Not mine', state: 'open' })!;
    const second = (await handlePlanPropose({ title: 'Plan two', items: [ITEM] }, ctxOf(MOA), d)) as { card: { id: string; state: string } };
    expect(second.card.state).toBe('open');
    expect(writer.get('ws-hq', first.card.id)?.state).toBe('resolved');
    expect(writer.get('ws-hq', other.id)?.state).toBe('open');
    expect(writer.get('ws-hq', second.card.id)?.state).toBe('open');
    // The bot's older plan stamped guest-sourced is closed by a newer one too.
    const stamped = writer.append({ workspaceId: 'ws-hq', threadId: 'plan:p-g', kind: 'plan', actor: { kind: 'bot', workspaceId: 'ws-hq', botId: MOA.id }, title: 'Older', state: 'open', origin: 'guest' })!;
    await handlePlanPropose({ title: 'Plan three', items: [ITEM] }, ctxOf(MOA), d);
    expect(writer.get('ws-hq', stamped.id)?.state).toBe('resolved');
  });

  it('needs the live, enabled bot behind the binding', async () => {
    const ghost: RpcContext = { origin: 'local', bot: { workspaceId: 'ws-hq', botId: 'bot-0000ffff', role: 'moa' } };
    expect(await handlePlanPropose({ title: 't', items: [ITEM] }, ghost, deps())).toMatchObject({ ok: false, code: 'not_attributed' });
    const moved: RpcContext = { origin: 'local', bot: { workspaceId: 'ws-a', botId: MOA.id, role: 'moa' } };
    expect(await handlePlanPropose({ title: 't', items: [ITEM] }, moved, deps())).toMatchObject({ ok: false, code: 'not_attributed' });
    const disabled = BOTS.map((b) => (b.id === MOA.id ? { ...b, enabled: false } : b));
    const d = deps({ bots: () => ({ listEnabled: () => disabled.filter((b) => b.enabled), get: (id) => disabled.find((b) => b.id === id) ?? null }) });
    expect(await handlePlanPropose({ title: 't', items: [ITEM] }, ctxOf(MOA), d)).toMatchObject({ ok: false, code: 'not_attributed' });
  });

  it('any bot plans for its own workspace; items in another workspace are a Coordinator\'s', async () => {
    const lead = BOTS[5]; // a lead in ws-a
    const own = await handlePlanPropose({ title: 'Plan', items: [{ ...ITEM, workspaceId: 'ws-a' }] }, ctxOf(lead), deps());
    expect(own).toMatchObject({ ok: true, card: { kind: 'plan', workspaceId: 'ws-a', actor: { kind: 'bot', botId: lead.id } } });
    expect(await handlePlanPropose({ title: 'Plan', items: [ITEM] }, ctxOf(lead), deps())).toMatchObject({ ok: false, code: 'cross_workspace' });
  });

  it('a Coordinator plans nothing into a guest workspace (here: a workspace that cannot be told)', async () => {
    expectGuestWorkspaces();
    try {
      expect(await handlePlanPropose({ title: 'Plan', items: [ITEM] }, ctxOf(MOA), deps())).toMatchObject({ ok: false, code: 'cross_workspace', message: expect.stringContaining('guest workspace') });
    } finally {
      __resetGuestWorkspacesForTesting();
    }
  });

  it('refuses the operator, malformed items and a workspace with no lead', async () => {
    expect(await handlePlanPropose({ title: 't', items: [ITEM] }, OPERATOR, deps())).toMatchObject({ ok: false, code: 'surface' });
    for (const items of [[], [{ ...ITEM, size: 'XL' }], [{ ...ITEM, why: '' }], [{ ...ITEM, workspaceId: '../x' }], Array.from({ length: 11 }, () => ITEM), 'x']) {
      expect(await handlePlanPropose({ title: 't', items }, ctxOf(MOA), deps())).toMatchObject({ ok: false, code: 'invalid' });
    }
    expect(await handlePlanPropose({ title: 't', items: [{ ...ITEM, workspaceId: 'ws-hq' }] }, ctxOf(MOA), deps())).toMatchObject({ ok: false, code: 'no_lead' });
    expect(await handlePlanPropose({ items: [ITEM] }, ctxOf(MOA), deps())).toMatchObject({ ok: false, code: 'invalid' });
    expect(await handlePlanPropose({ title: 't', items: [ITEM] }, ctxOf(MOA), deps({ rooms: () => null }))).toMatchObject({ ok: false, code: 'not_started' });
  });
});
