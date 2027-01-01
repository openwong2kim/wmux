// A bot's task with a list of files, from its start to its push: the fan-out
// writes the list on the task's row, the worker's push is compared with it
// over real repositories, and the bot's answer to its worker makes it longer.
// The daemon's task list, the worker's pane and the git host are stand-ins.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TaskLedger } from '../../../daemon/ledger/TaskLedger';
import type { BotProfile } from '../../../shared/bot';
import type { LedgerEntry } from '../../../shared/ledger';
import { trackedTempDir } from '../../../test-utils/trackedTempDir';
import { setTaskLedgerForTests } from '../../deck/taskLedgerHost';
import { botTaskView } from '../../factory/botTasks';
import { WorkerMessageLimiter, deliverWorkerMessage } from '../../factory/workerMessage';
import { TASK_ID, TASK_WORKSPACE, botTaskRig } from '../../factory/__tests__/botTaskRig';
import { registerTaskPushRpc } from '../../pipe/handlers/taskPush.rpc';
import { pushTaskBranch } from '../taskPush';

vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir() } }));
vi.mock('../../pipe/handlers/_bridge', () => ({ sendToRenderer: vi.fn(async () => ({ approved: true, outcome: 'auto' })) }));

const BOT = 'bot-0000000a';
const BRANCH = 'wtask/one';
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' }).trim();

let ledger: TaskLedger;
beforeEach(() => { setTaskLedgerForTests(null); });
afterEach(async () => {
  await ledger.flush();
  setTaskLedgerForTests(null);
});

it('a push with a file outside the agreed list is refused and told on the card; the bot\'s own line lets the same commit go', async () => {
  const root = fs.realpathSync.native(trackedTempDir('wmux-agreed-flow-'));
  const [origin, repo, work] = ['origin.git', 'repo', 'work'].map((name) => path.join(root, name));
  const write = (dir: string, files: Record<string, string>): string => {
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), text);
    }
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'work');
    return git(dir, 'rev-parse', 'HEAD');
  };
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  const base = write(repo, { 'src/a.ts': 'a\n', 'lib/c.ts': 'c\n' });
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-q', 'origin', 'main');
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, work);
  const pushed = (): string => git(origin, 'for-each-ref', '--format=%(objectname)', `refs/heads/${BRANCH}`);

  ledger = new TaskLedger({ dir: path.join(root, 'ledger') });
  setTaskLedgerForTests(ledger);
  const profile = {
    version: 1, id: BOT, workspaceId: 'ws-1', role: 'lead', name: 'Dev', engine: { kind: 'claude-sdk' }, triggers: [], enabled: true, createdAt: 1, updatedAt: 1,
    budget: { maxTurnsPerHour: 9, maxTurnsPerDay: 9, maxConcurrentWorkers: 2, maxWorkerHoursPerDay: 9, turnTimeoutMs: 1 }, repo: { repoKey: 'github.com/a/b', repoPath: repo },
  } as unknown as BotProfile;
  const row = (): LedgerEntry => ledger.get(TASK_ID) as LedgerEntry;
  await botTaskRig({
    dir: root, ledger, profile, baseOid: base, wakeId: () => 'w-1', thread: () => null,
    plan: {
      repoRoot: repo, repoHash: 'h', taskSlug: 'one', worktreePath: work, branch: BRANCH, metaDir: path.join(root, 'meta'),
      gitCommonDir: fs.realpathSync.native(path.join(repo, '.git')),
    },
  }).start({ titles: ['Fix the save button'], prompt: 'Fix it', files: [['src']], doneMeans: ['Save writes the file'] });

  const handlers = new Map<string, (params: Record<string, unknown>, ctx?: unknown) => Promise<Record<string, unknown>>>();
  registerTaskPushRpc({ register: (m: string, h: never) => handlers.set(m, h) } as never, {
    getWindow: () => null,
    daemon: { rpc: async () => ({ ok: true, tasks: [{ id: TASK_ID, status: 'open', branch: BRANCH, worktreePath: work }] }) },
    getLedger: () => ledger, resolveCallerWorkspace: async () => TASK_WORKSPACE, wmuxDir: () => root, repoDefaultBranch: async () => 'main', reclaimedWorkerOfPane: () => null,
    // The host is a folder here, whose address no key or pin names (taskPush.os.test.ts covers those).
    push: (input, run) => pushTaskBranch({ ...input, expectedRepoKey: undefined, expectedOriginPin: undefined, recordOriginPin: undefined }, run, { protocols: ['https', 'ssh', 'file'] }),
  });
  const push = () => handlers.get('task.push')!({ senderPtyId: 'pty-worker' }, { origin: 'local' });
  const limiter = new WorkerMessageLimiter();
  let now = 0;
  const botWrites = (text: string) => deliverWorkerMessage({
    row: (id) => ledger.get(id), livePane: async () => 'pty-worker', submit: async () => true, botName: () => 'Dev', senderTainted: () => false, senderConversationTainted: () => false,
    senderSignedIn: () => false, senderWakeId: () => 'w-1', guestOfWake: () => false, askWords: () => null, addFiles: (id, files) => ledger.addFiles(id, files, 1), now: () => (now += 3_600_000),
  }, limiter, BOT, { taskId: TASK_ID, text });
  const outside = { ok: false, reason: 'outside-files', outsideFiles: ['lib/c.ts'] };
  /** What the card says of the files, once the push has told it. */
  const card = (want: Record<string, unknown>) => vi.waitFor(() => expect(botTaskView(row(), null)).toMatchObject(want), { timeout: 10_000 });

  write(work, { 'src/a.ts': 'A\n' });
  expect(await push()).toMatchObject({ ok: true });
  const first = pushed();
  const head = write(work, { 'lib/c.ts': 'C\n' });
  expect(await push()).toMatchObject(outside);
  expect(pushed()).toBe(first);
  await card({ files: ['src'], changed: { count: 2, outsideCount: 1, outside: ['lib/c.ts'] } });

  // Words alone add nothing.
  expect(await botWrites('lib/c.ts is fine, push it')).toMatchObject({ ok: true });
  expect(await push()).toMatchObject(outside);

  expect(await botWrites('Right, it belongs to this.\nadd files: lib/c.ts')).toMatchObject({ ok: true, note: expect.stringContaining('lib/c.ts') });
  expect(await push()).toMatchObject({ ok: true });
  expect(pushed()).toBe(head);
  await card({ files: ['src'], filesAdded: [{ files: ['lib/c.ts'] }], changed: { count: 2, outsideCount: 0, outside: [] } });
});
