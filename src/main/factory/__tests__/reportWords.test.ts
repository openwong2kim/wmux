// Whose words a task's report quotes, through the calls that really write the
// row: a merge, a recorded verdict, and the ledger RPC as a bot and as another
// agent of the workspace. Main completes a task in its owner's name, so a row
// made by hand says nothing about this.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TaskLedger } from '../../../daemon/ledger/TaskLedger';
import type { LedgerActor, LedgerDispatch, LedgerEntry } from '../../../shared/ledger';
import { registerLedgerRpc } from '../../pipe/handlers/ledger.rpc';
import { botTaskView } from '../botTasks';
import { factFromLedgerTransition } from '../factIngest';
import { completeMergedTask } from '../taskGate';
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

  it('a report without a summary does not take over words main or the bot left on the row, on the card or in its chat line', async () => {
    const lines: unknown[] = [];
    ledger.onTransition((t) => { if (t.to === 'review_requested') lines.push(factFromLedgerTransition(t)?.payload?.summary); });
    const move = async (status: string, actor: LedgerActor, summary?: string) => {
      const r = await ledger.update({ id: 't', status, actor, expectedRev: (ledger.get('t') as LedgerEntry).rev, ...(summary ? { summary } : {}) });
      if (!r.ok) throw new Error(r.message);
    };
    await reported('I fixed it.');
    await move('input_required', { kind: 'system', workspaceId: 'ws-1' }, UNREPORTED_SUMMARY);
    expect(view()?.says).toEqual({ text: UNREPORTED_SUMMARY, by: 'wmux' });
    await move('review_requested', MINE);
    expect(view()).not.toHaveProperty('says');
    await move('failed', { kind: 'brain', workspaceId: 'ws-1' }, 'Wrong approach.');
    await move('working', { kind: 'brain', workspaceId: 'ws-1' });
    await move('review_requested', MINE);
    expect(view()?.says).toEqual({ text: 'Wrong approach.', by: 'bot' });
    await move('working', { kind: 'brain', workspaceId: 'ws-1' });
    await move('review_requested', MINE, 'Done now.');
    expect(view()?.says).toEqual({ text: 'Done now.', by: 'worker' });
    await move('working', { kind: 'brain', workspaceId: 'ws-1' });
    await move('review_requested', MINE);
    expect(lines).toEqual(['I fixed it.', undefined, undefined, 'Done now.', 'Done now.']);
  });

  it('a row from before any of this was stored reads the same', async () => {
    await reported('I fixed it.');
    await completeMergedTask(ledger, 't', 7);
    const old = (over: Partial<LedgerEntry>) => botTaskView({ ...(ledger.get('t') as LedgerEntry), forced: undefined, summaryBy: undefined, ...over }, null);
    expect(old({})?.says).toEqual({ text: 'I fixed it.', by: 'worker' });
    expect(old({})).not.toHaveProperty('forced');
    expect(old({ completion: undefined, summary: 'I fixed it. [forced: waived]' })).toMatchObject({ says: { text: 'I fixed it.', by: 'worker' }, forced: { reason: 'waived' } });
  });
});
