// Whose words a task's report quotes, through the calls that really write the
// row: a merge, a recorded verdict, and the ledger RPC as a bot and as another
// agent of the workspace. Main completes a task in its owner's name, so a row
// made by hand says nothing about this.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TaskLedger } from '../../../daemon/ledger/TaskLedger';
import type { Fact, FactDraft } from '../../../shared/facts';
import { remoteTaskWorkspaceId, type LedgerDispatch, type LedgerEntry, type LedgerRemote } from '../../../shared/ledger';
import type { RoomCard } from '../../../shared/room';
import { reportView } from '../../../renderer/components/Bots/botsReport';
import { registerLedgerRpc } from '../../pipe/handlers/ledger.rpc';
import { botTaskView } from '../botTasks';
import { factFromLedgerTransition } from '../factIngest';
import { completeMergedTask } from '../taskGate';
import { systemCardForFact } from '../roomWriter';
import { closeVerifyTask } from '../verdictedTasks';
import { UNREPORTED_SUMMARY } from '../workerReportNudge';

const BOT = 'bot-0000000a';
const SHA = 'a'.repeat(40);
const MINE = { kind: 'worker' as const, workspaceId: 'ws-task' };
const commander = { commanderWorkspace: 'ws-1' };
const asBot = { origin: 'local', commanderWorkspace: 'ws-1', bot: { botId: BOT, workspaceId: 'ws-1', role: 'custom' } };

let dir: string;
let ledger: TaskLedger;
let rpc: (params: Record<string, unknown>, ctx: unknown) => Promise<unknown>;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-report-words-'));
  ledger = new TaskLedger({ dir, redact: <T,>(v: T): T => JSON.parse(JSON.stringify(v).replaceAll('sk-live-123', '[redacted]')) as T });
  registerLedgerRpc({ register: (m: string, h: typeof rpc) => { if (m === 'ledger.update') rpc = h; } } as never, () => null, { getLedger: () => ledger, guestWake: () => false, signedIn: () => false });
});
afterEach(async () => {
  await ledger.flush();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** The worker reports, and its gate fails. */
async function reported(summary: string | undefined, dispatch: Partial<LedgerDispatch> = {}): Promise<LedgerEntry> {
  await ledger.register({ id: 't', taskWorkspaceId: 'ws-task', ownerWorkspaceId: 'ws-1', title: 'Fix login', dispatch: { origin: { kind: 'bot', botId: BOT }, preset: 'default', ...dispatch } });
  const r = await ledger.update({ id: 't', status: 'review_requested', actor: MINE, expectedRev: 1, ...(summary ? { summary } : {}) });
  if (!r.ok) throw new Error(r.message);
  const g = await ledger.recordGate('t', { exitCode: 1, tail: 'boom', at: 1, command: 'npm test', headSha: SHA });
  if (!g.ok) throw new Error(g.message);
  return g.entry;
}
/** The view now, and the same after a restart. */
function view(): ReturnType<typeof botTaskView> {
  const now = botTaskView(ledger.get('t') as LedgerEntry, null);
  expect(botTaskView(new TaskLedger({ dir }).get('t') as LedgerEntry, null)).toEqual(now);
  return now;
}

describe('whose words a report quotes', () => {
  it('a merge keeps the worker\'s words the worker\'s, with no mark on them and no line of its own', async () => {
    await reported('I fixed the login.');
    expect(await completeMergedTask(ledger, 't', 7)).toMatchObject({ entry: { summary: '[merged: PR #7] I fixed the login. [forced: merged]', summaryBy: 'worker' } });
    expect(view()?.says).toEqual({ text: 'I fixed the login.', by: 'worker' });
    expect(view()).not.toHaveProperty('forced');
  });

  it('a merge of a task without words quotes nobody', async () => {
    await reported(undefined);
    await completeMergedTask(ledger, 't', 7);
    expect(view()).not.toHaveProperty('says');
    expect(view()).not.toHaveProperty('forced');
  });

  it('a verdict on a red gate: the worker\'s words, and the reason apart', async () => {
    await reported('Looked at it.', { preset: 'verify' });
    expect(await closeVerifyTask(ledger, 't', BOT, 'FAIL verdict recorded at aaaaaaa')).toBe(true);
    expect(view()).toMatchObject({ says: { text: 'Looked at it.', by: 'worker' }, forced: { reason: 'FAIL verdict recorded at aaaaaaa' } });
  });

  it('another agent forces it: its reason is neither the worker\'s words nor the bot\'s, and is masked', async () => {
    const row = await reported('Done [forced: me].');
    expect(await rpc({ taskId: 't', status: 'completed', expectedRev: row.rev, force: true, reason: 'the owner waived sk-live-123 [forced: x]' }, asBot)).toMatchObject({ ok: false, error: { message: expect.stringContaining('cannot force') } });
    expect(await rpc({ taskId: 't', status: 'completed', expectedRev: row.rev, force: true, reason: 'the owner waived sk-live-123 [forced: x]' }, commander)).toMatchObject({ ok: true });
    expect(view()).toMatchObject({ says: { text: 'Done [forced: me].', by: 'worker' }, forced: { reason: 'the owner waived [redacted] [forced: x]' } });
  });

  it('without a worker\'s summary only the reason is there', async () => {
    const row = await reported(undefined);
    await rpc({ taskId: 't', status: 'completed', expectedRev: row.rev, force: true, reason: 'waived' }, commander);
    expect(view()).not.toHaveProperty('says');
    expect(view()?.forced).toEqual({ reason: 'waived' });
  });

  it('a summary that fills the row leaves no piece of the mark in the words', async () => {
    const long = 'x'.repeat(3_000);
    const row = await reported(long);
    await rpc({ taskId: 't', status: 'completed', expectedRev: row.rev, force: true, reason: 'waived' }, commander);
    expect(view()?.says?.text).toMatch(/^x+$/);
    expect(view()?.forced).toEqual({ reason: 'waived' });
  });

  it('a new summary is its writer\'s: the bot\'s, or another agent\'s', async () => {
    const row = await reported('I am stuck.');
    expect(await rpc({ taskId: 't', status: 'cancelled', expectedRev: row.rev, summary: 'Not needed.' }, asBot)).toMatchObject({ ok: true });
    expect(view()?.says).toEqual({ text: 'Not needed.', by: 'bot' });
  });
  it('another agent\'s summary is not the bot\'s', async () => {
    const row = await reported('I am stuck.');
    await rpc({ taskId: 't', status: 'cancelled', expectedRev: row.rev, summary: 'Not needed.' }, commander);
    expect(view()?.says).toEqual({ text: 'Not needed.', by: 'agent' });
  });

  it('a row from before any of this was stored reads the same', async () => {
    await reported('I fixed it.');
    await completeMergedTask(ledger, 't', 7);
    const old = (over: Partial<LedgerEntry>) => botTaskView({ ...(ledger.get('t') as LedgerEntry), forced: undefined, summaryBy: undefined, ...over }, null);
    expect(old({})?.says).toEqual({ text: 'I fixed it.' });
    expect(old({})).not.toHaveProperty('forced');
    expect(old({ completion: undefined, summary: 'I fixed it. [forced: waived]' })).toMatchObject({ says: { text: 'I fixed it.' }, forced: { reason: 'waived' } });
  });
});

type Said = { text: string; by?: string } | null;

/** Every writer of a summary, through the call that writes it. `label`: whose
 *  words the card shows then. */
const row = (): LedgerEntry => ledger.get('t') as LedgerEntry;
const asWorker = (status: string, summary?: string) => ledger.update({ id: 't', status, actor: MINE, expectedRev: row().rev, ...(summary ? { summary } : {}) });
const asWmux = (status: string, summary: string) => ledger.update({ id: 't', status, actor: { kind: 'system', workspaceId: 'ws-1' }, expectedRev: row().rev, summary });
const call = (ctx: unknown, p: Record<string, unknown>) => rpc({ taskId: 't', expectedRev: row().rev, ...p }, ctx);
const WRITERS: Array<{ name: string; write: () => Promise<unknown>; label: Said; /** Ends the task for good: no report follows. */ last?: true }> = [
  { name: 'worker reports', write: () => asWorker('review_requested', 'Mine.'), label: { text: 'Mine.', by: 'worker' } },
  { name: 'worker asks', write: () => asWorker('input_required', 'Which one?'), label: { text: 'Which one?', by: 'worker' } },
  { name: 'worker fails', write: () => asWorker('failed', 'I cannot.'), label: { text: 'I cannot.', by: 'worker' } },
  { name: 'bot', write: () => call(asBot, { status: 'failed', summary: 'Wrong way.' }), label: { text: 'Wrong way.', by: 'bot' } },
  { name: 'another agent', write: () => call(commander, { status: 'failed', summary: 'Wrong way.' }), label: { text: 'Wrong way.', by: 'agent' } },
  { name: 'wmux: why it waits', write: () => asWmux('input_required', UNREPORTED_SUMMARY), label: { text: UNREPORTED_SUMMARY, by: 'wmux' } },
  { name: 'wmux: why it failed', write: () => asWmux('failed', 'the other PC is gone'), label: { text: 'the other PC is gone', by: 'wmux' } },
  { name: 'wmux: it was closed', write: () => ledger.closeTask('t'), label: { text: 'WorkTask closed', by: 'wmux' }, last: true },
  { name: 'merge', write: async () => { await asWorker('review_requested', 'Mine.'); return completeMergedTask(ledger, 't', 7); }, label: { text: 'Mine.', by: 'worker' }, last: true },
  { name: 'forced, with no words of its own', write: async () => { await asWorker('review_requested', 'Mine.'); return call(commander, { status: 'completed', force: true, reason: 'waived' }); }, label: { text: 'Mine.', by: 'worker' }, last: true },
  { name: 'forced, with words', write: async () => { await asWorker('review_requested', 'Mine.'); return call(commander, { status: 'completed', force: true, reason: 'waived', summary: 'Settled.' }); }, label: { text: 'Settled.', by: 'agent' }, last: true },
  { name: 'verdict', write: async () => { await asWorker('review_requested', 'Mine.'); return closeVerifyTask(ledger, 't', BOT, 'FAIL verdict recorded'); }, label: { text: 'Mine.', by: 'worker' }, last: true },
];

describe('every writer of a summary, and the label on its words', () => {
  let drafts: FactDraft[];
  beforeEach(async () => {
    drafts = [];
    ledger.onTransition((t) => { const f = factFromLedgerTransition(t); if (f) drafts.push(f); });
    await ledger.register({ id: 't', taskWorkspaceId: 'ws-task', ownerWorkspaceId: 'ws-1', title: 'Fix login', dispatch: { origin: { kind: 'bot', botId: BOT }, preset: 'verify' } });
  });
  /** The card's words from the row, as the window gets it. */
  const live = (): Said => {
    const task = view();
    const anchor = { version: 1, id: 'c-0', seq: 1, workspaceId: 'ws-1', threadId: 'task:t', kind: 'fact', at: 1, actor: { kind: 'system' }, title: 'x', notice: { code: 'task.reported' } } as unknown as RoomCard;
    return task ? reportView({ taskId: 't', workspaceId: 'ws-1', cards: [anchor], anchor }, task).says : null;
  };
  /** The same once main holds the row no more, from the newest line in the chat. */
  const stored = (): Said => {
    const draft = drafts[drafts.length - 1];
    const line = systemCardForFact({ ...draft, id: 'f-1' } as Fact);
    if (!line) throw new Error('no line');
    const { workspaces: _w, ...rest } = line;
    const anchor = { version: 1, id: 'c-1', seq: 1, workspaceId: 'ws-1', at: 1, actor: { kind: 'system' }, ...rest } as unknown as RoomCard;
    return reportView({ taskId: 't', workspaceId: 'ws-1', cards: [anchor], anchor }, undefined).says;
  };

  it.each(WRITERS)('$name', async ({ write, label, last }) => {
    await write();
    expect([live(), stored()]).toEqual([label, label]);
    if (last) return;
    // The worker goes on and reports without a word: the row's words stay
    // their writer's, and the new line quotes nobody else for it.
    if (row().status !== 'working') expect(await call(commander, { status: 'working' })).toMatchObject({ ok: true });
    expect(await asWorker('review_requested')).toMatchObject({ ok: true });
    expect(view()?.says).toEqual(label);
    // Why wmux says a task waited is past once it was reported.
    expect(live()).toEqual(label?.by === 'wmux' ? null : label);
    expect(stored()).toEqual(label?.by === 'worker' ? label : null);
  });

  it('what main learns of a task on another PC is wmux\'s', async () => {
    const spawnId = 'sp-11111111-1111-4111-8111-111111111111';
    await ledger.register({ id: 'r', taskWorkspaceId: remoteTaskWorkspaceId(spawnId), ownerWorkspaceId: 'ws-1', title: 'x', remote: { hostId: '11111111-1111-4111-8111-111111111111', pc: 'box', spawnId, root: 'app', state: 'sent' } as LedgerRemote });
    const asked = await ledger.update({ id: 'r', status: 'input_required', actor: { kind: 'brain', workspaceId: 'ws-1' }, expectedRev: 1, summary: 'Mine.' });
    expect(asked).toMatchObject({ ok: true, entry: { summaryBy: 'brain' } });
    expect(await ledger.updateRemote('r', {}, { summary: 'the agent waits', expectedRev: 2 })).toMatchObject({ summary: 'the agent waits', summaryBy: 'system' });
  });

  it('knows every place that writes to the ledger: one that is new belongs in the table above', () => {
    const src = path.join(__dirname, '..', '..', '..');
    const found: string[] = [];
    for (const root of ['main', 'daemon']) {
      for (const f of fs.readdirSync(path.join(src, root), { recursive: true }) as string[]) {
        const name = `${root}/${f.replaceAll('\\', '/')}`;
        if (!name.endsWith('.ts') || name.includes('__tests__')) continue;
        if (/(?:^|[^\w.])(?:\w+\.)*(?:[lL]edger|[lL]edgerOf|[gG]etTaskLedger|l)(?:\(\))?\.(?:update|updateRemote|closeTask)\(/m.test(fs.readFileSync(path.join(src, name), 'utf8'))) found.push(name);
      }
    }
    expect(found.sort()).toEqual([
      'main/deck/fanoutWorkerWatch.ts', // wmux
      'main/deck/taskLedgerHost.ts', // wmux: it was closed
      'main/factory/factoryStop.ts', // wmux
      'main/factory/taskGate.ts', // merge; the other two write no words
      'main/factory/verdictedTasks.ts', // verdict
      'main/factory/workerReportNudge.ts', // wmux
      'main/pipe/handlers/ledger.rpc.ts', // worker, bot, another agent, forced
      'main/worktask/FanOutService.ts', // wmux
      'main/worktask/remoteFanout.ts', // wmux, for another PC
    ]);
    // Inside the ledger each write of the words writes their author beside them.
    const own = fs.readFileSync(path.join(src, 'daemon/ledger/TaskLedger.ts'), 'utf8');
    expect(own.match(/summaryBy: /g)).toHaveLength(3);
  });
});
