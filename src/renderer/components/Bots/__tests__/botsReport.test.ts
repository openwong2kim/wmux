import { describe, expect, it } from 'vitest';
import type { BotTaskView } from '../../../../shared/botTask';
import type { RoomCard } from '../../../../shared/room';
import { splitThreads } from '../botsTimeline';
import { placeReports, reportTaskOf, reportView, type TaskReport } from '../botsReport';

const DM = 'dm:bot-0000000a';
let seq = 0;
/** One of main's lines about task `t1`. */
function line(code: string, p: Partial<RoomCard> = {}, args: Record<string, string | number> = {}): RoomCard {
  seq += 1;
  const gate = /^(gate|research)\./.test(code) || code === 'task.merged';
  return {
    version: 1, id: `c${seq}`, seq, workspaceId: 'w1', threadId: DM, kind: 'fact', at: seq * 1000, actor: { kind: 'system' }, title: `${code} line`,
    notice: { code, args: { title: 'Fix login', ...args } }, ...(gate ? { clientPostId: `task.gated:t1@${seq}` } : { refs: { taskId: 't1' } }), ...p,
  };
}
const said = (title: string): RoomCard => {
  seq += 1;
  return { version: 1, id: `c${seq}`, seq, workspaceId: 'w1', threadId: DM, kind: 'status', at: seq * 1000, actor: { kind: 'bot', workspaceId: 'w1', botId: 'bot-0000000a' }, title };
};
const task = (p: Partial<BotTaskView> = {}): BotTaskView => ({
  taskId: 't1', taskWorkspaceId: 't1-ws', ownerWorkspaceId: 'w1', botId: 'bot-0000000a', title: 'Fix login', status: 'review_requested', stage: 'coded', preset: 'default', updatedAt: 1, ...p,
});
const report = (cards: RoomCard[]): TaskReport => ({ taskId: 't1', workspaceId: 'w1', cards, anchor: cards[cards.length - 1] });
const SHA = 'a'.repeat(40);

describe('placeReports', () => {
  it('one card where the newest result stands, and every other card in its place', () => {
    const a = said('starting');
    const reported = line('task.reported');
    const b = said('it is done');
    const failed = line('gate.failed', {}, { exit: 1 });
    const c = said('looking into it');
    const all = [a, reported, b, failed, c];
    const r = placeReports(all, { cards: all });
    expect(r.main.map((x) => x.id)).toEqual([a.id, b.id, failed.id, c.id]);
    expect(r.reports.get(failed.id)?.cards.map((x) => x.id)).toEqual([reported.id, failed.id]);
    expect(r.late).toBe(false);
  });

  it('a held card stays where it was while the owner reads further up, and moves on after', () => {
    const reported = line('task.reported');
    const b = said('it is done');
    const before = placeReports([reported, b], { cards: [reported, b] });
    const failed = line('gate.failed', {}, { exit: 1 });
    const all = [reported, b, failed];
    const held = placeReports(all, { cards: all, held: before.anchors });
    expect(held.main.map((x) => x.id)).toEqual([reported.id, b.id]);
    expect(held.late).toBe(true);
    // Held in place, but it says the present state.
    expect(held.reports.get(reported.id)?.cards).toHaveLength(2);
    expect(placeReports(all, { cards: all }).main.map((x) => x.id)).toEqual([b.id, failed.id]);
  });

  it('takes in its worker\'s own thread, so no work card repeats it; a stop that needs a look keeps it', () => {
    const own = { threadId: 'task:t1' as const, refs: { taskId: 't1', threadId: DM as RoomCard['threadId'] } };
    const reported = line('task.reported');
    const paused = line('worker.pausedResumable', own);
    const place = (cards: RoomCard[]) => {
      const s = splitThreads(cards, () => false, new Set(['w1\u0000task:t1']));
      return placeReports(s.main, { cards, threads: s.threads, work: s.work });
    };
    const folded = place([reported, paused]);
    expect(folded.main.map((x) => x.id)).toEqual([reported.id]);
    expect(folded.work.size).toBe(0);
    expect(folded.reports.get(reported.id)?.cards).toHaveLength(2);
    const stuck = place([reported, paused, line('worker.stopUnconfirmed', own)]);
    expect(stuck.work.size).toBe(1);
    expect(stuck.main.map((x) => x.id)).toEqual([reported.id, paused.id]);
  });

  it('does not stand at the line of a work card that stays', () => {
    const own = { threadId: 'task:t1' as const, refs: { taskId: 't1', threadId: DM as RoomCard['threadId'] } };
    const cancelled = line('task.stoppedByOwner');
    const resumed = line('worker.resumed', own);
    const cards = [cancelled, resumed, line('worker.stopUnconfirmed', own)];
    const s = splitThreads(cards, () => false, new Set(['w1\u0000task:t1']));
    const r = placeReports(s.main, { cards, threads: s.threads, work: s.work });
    expect(r.main.map((x) => x.id)).toEqual([cancelled.id, resumed.id]);
    expect([[...r.reports.keys()], [...r.work.keys()]]).toEqual([[cancelled.id], [resumed.id]]);
  });

  it('a resumed worker brings the card along', () => {
    const cancelled = line('task.stoppedByOwner');
    const b = said('stopped');
    const resumed = line('worker.resumed');
    const all = [cancelled, b, resumed];
    expect(placeReports(all, { cards: all }).main.map((x) => x.id)).toEqual([b.id, resumed.id]);
  });

  it('leaves alone what is no result of a task, and a line that names none', () => {
    expect(reportTaskOf(line('worker.startFailed'))).toBeNull();
    expect(reportTaskOf(line('task.apart'))).toBeNull();
    expect(reportTaskOf(line('verify.passed', { refs: undefined }))).toBeNull();
    // Only main's own lines: a bot's card with such a code is a message.
    expect(reportTaskOf({ ...line('task.done'), actor: { kind: 'bot', workspaceId: 'w1', botId: 'b' } })).toBeNull();
  });
});

describe('reportView', () => {
  const pass = { exitCode: 0, at: 1, headSha: SHA, command: 'npm test' };

  it('done: checked and waiting to merge only on a pass of the present report', () => {
    const r = report([line('task.reported'), line('gate.checked')]);
    const pr = { number: 7, state: 'open' as const };
    expect(reportView(r, task({ stage: 'waiting_to_merge', status: 'completed', gate: pass, pr }))).toMatchObject({ head: 'waitingToMerge', mark: 'done', check: { state: 'passed', sha: SHA } });
    expect(reportView(r, task({ stage: 'waiting_to_merge', status: 'completed', gate: { ...pass, earlier: true }, pr, reportRev: 9999 }))).toMatchObject({ head: 'waitingUnchecked', check: { earlier: true } });
    // It passed, but on no commit wmux could name.
    expect(reportView(r, task({ stage: 'checked', status: 'completed', gate: { exitCode: 0, at: 1 } }))).toMatchObject({ head: 'doneUnchecked', check: { state: 'unpinned' } });
  });

  it('a failed gate leads; one of an earlier report does not', () => {
    const r = report([line('task.reported'), line('gate.failed', {}, { exit: 1 })]);
    expect(reportView(r, task({ gate: { ...pass, exitCode: 1, tail: 'boom' } }))).toMatchObject({ head: 'checkFailed', mark: 'failed', check: { state: 'failed', exit: 1, tail: 'boom' } });
    expect(reportView(r, task({ gate: { ...pass, exitCode: 1, earlier: true }, reportRev: 9999 }))).toMatchObject({ head: 'reported', check: { state: 'failed', earlier: true } });
  });

  it('a check that did not run is told from its line, unless that is about an earlier report', () => {
    const r = report([line('task.reported'), line('gate.skipped', { clientPostId: 'task.gated:t1@5' }, { reason: 'deps_missing' })]);
    expect(reportView(r, task({ reportRev: 5 }))).toMatchObject({ head: 'notChecked', check: { state: 'notRun', why: 'deps_missing' } });
    expect(reportView(r, task({ reportRev: 6 }))).toMatchObject({ head: 'reported', check: { state: 'notRun', earlier: true } });
    // The repository has no check: exit 0 on the row, and still not a pass.
    expect(reportView(r, task({ stage: 'closed', status: 'completed', gate: { exitCode: 0, at: 1, skipped: 'no_gate_command' } }))).toMatchObject({ head: 'doneUnchecked', check: { state: 'notRun', why: 'no_gate_command' } });
  });

  it('a line that names no report is about the last one before it', () => {
    const own = { clientPostId: undefined, refs: { taskId: 't1' } };
    const passed = line('verify.passed', own);
    const skipped = line('verify.skipped', own, { reason: 'deps_missing' });
    const verify = task({ preset: 'verify', reportRev: 9 });
    expect(reportView(report([line('task.reported'), passed, line('task.reported')]), { ...verify, gate: { ...pass, earlier: true } })).toMatchObject({ head: 'reported', check: { state: 'passed', earlier: true } });
    expect(reportView(report([line('task.reported'), passed, line('task.reported')]), verify)).toMatchObject({ head: 'reported', check: { earlier: true } });
    expect(reportView(report([line('task.reported'), skipped]), verify)).toMatchObject({ head: 'notChecked', check: { why: 'deps_missing' } });
  });

  it('what main could not complete keeps its reason, until the task goes on', () => {
    const no = line('research.notCompleted', { body: 'the ledger could not be written' });
    const r = report([line('task.reported'), no]);
    expect(reportView(r, task({ preset: 'research' })).refused?.id).toBe(no.id);
    expect(reportView(r, task({ preset: 'research', stage: 'closed', status: 'completed' })).refused).toBeNull();
    expect(reportView(report([line('task.reported'), no, line('task.reported')]), task({ preset: 'research' })).refused).toBeNull();
  });

  it('without the task, main\'s own explanation is not the worker\'s, and a research result keeps its count', () => {
    const silent = reportView(report([line('task.inputRequired', { body: 'answered twice' }), line('worker.stillNoReport')]), undefined);
    expect(silent).toMatchObject({ head: 'needsInput', says: null, why: { code: 'stillNoReport' } });
    const research = reportView(report([line('task.reported'), line('research.unverified', {}, { verified: 0, total: 2 })]), undefined);
    expect(research).toMatchObject({ head: 'done', check: { state: 'notForKind' }, evidence: { verified: 0, total: 2 } });
  });

  it('says a worker\'s words are its own only when they are', () => {
    const r = report([line('task.inputRequired')]);
    const asks = task({ stage: 'needs_input', status: 'input_required' });
    expect(reportView(r, { ...asks, says: { text: 'Which branch?', by: 'worker' } })).toMatchObject({ head: 'needsInput', mark: 'needsYou', says: { by: 'worker' }, why: null });
    const stuck = report([line('task.inputRequired', {}, { why: 'trustDialog', agent: 'Codex' })]);
    expect(reportView(stuck, { ...asks, says: { text: 'worker is waiting on…', by: 'wmux' } })).toMatchObject({ says: null, why: { code: 'trustDialog', agent: 'Codex' } });
    // Back at work: its last report is no word on the present.
    expect(reportView(r, task({ stage: 'working', status: 'working', says: { text: 'old', by: 'worker' } }))).toMatchObject({ head: 'workingAgain', says: null });
  });

  it('only the branch\'s own pull request is the task\'s; a failed one the worker named is told apart', () => {
    const v = reportView(report([line('task.reported')]), task({
      pr: { number: 7, state: 'open' },
      prGrades: [{ prNumber: 7, grade: 'green', at: 1 }, { prNumber: 8, grade: 'red', at: 1 }, { prNumber: 9, grade: 'green', at: 1 }],
    }));
    expect(v.grade?.prNumber).toBe(7);
    expect(v.named.map((g) => g.prNumber)).toEqual([8]);
  });

  it('without the task, a done line\'s marks are not the worker\'s words', () => {
    const view = (...cards: RoomCard[]) => reportView(report(cards), undefined);
    const merged = line('task.done', { body: '[merged: PR #7] Fixed it. [forced: merged]\n\ngate exit 1 at abcdef0' });
    expect(view(merged, line('task.merged'))).toMatchObject({ head: 'merged', says: { text: 'Fixed it.' }, forced: null });
    const forced = line('task.done', { body: 'Fixed it. [forced: waived]' });
    expect(view(forced)).toMatchObject({ says: { text: 'Fixed it.' }, forced: { reason: 'waived' } });
    expect(view(line('task.done', { body: '[forced: waived]' }))).toMatchObject({ says: null, forced: { reason: 'waived' } });
    expect(view(line('task.done', { body: 'Settled. [forced: waived]' }, { by: 'agent' }))).toMatchObject({ says: { text: 'Settled.', by: 'agent' }, forced: { reason: 'waived' } });
  });

  it('without the task, a line\'s words are whose it records, and nobody\'s where it does not', () => {
    const says = (code: string, by?: string) => reportView(report([line(code, { body: 'Words.' }, by ? { by } : {})]), undefined).says;
    for (const code of ['task.reported', 'task.done', 'task.failed', 'task.cancelled', 'task.inputRequired']) {
      expect([says(code, 'worker'), says(code, 'brain'), says(code, 'agent'), says(code, 'system')].map((w) => w?.by), code).toEqual(['worker', 'bot', 'agent', 'wmux']);
      for (const by of [undefined, 'toString', 'someone']) expect(says(code, by), code).toEqual({ text: 'Words.' });
    }
  });

  it('wmux\'s line on why a task waited is not said once it waits no more', () => {
    const r = report([line('task.reported')]);
    const says = { text: 'worker continued', by: 'wmux' as const };
    expect(reportView(r, task({ says })).says).toBeNull();
    expect(reportView(r, task({ says, stage: 'failed', status: 'failed' })).says).toEqual(says);
    expect(reportView(r, task({ says, stage: 'needs_input', status: 'input_required' })).says).toEqual(says);
  });

  it('without the task, its stored lines, and nothing the worker wrote as a check', () => {
    const r = report([
      line('task.reported', { body: 'All good.\n\ngate exit 0\n\ngate exit 1 at abcdef0' }, { by: 'worker' }),
      line('gate.failed', { body: `\`npm test\` at ${SHA}; recorded in the ledger.` }, { exit: 1 }),
    ]);
    expect(reportView(r, undefined)).toMatchObject({
      stored: true, head: 'checkFailed', title: 'Fix login', says: { text: 'All good.\n\ngate exit 0', by: 'worker' }, check: { state: 'failed', exit: 1, command: 'npm test', sha: SHA },
    });
    expect(reportView(report([line('task.reported', { body: 'Done.\n\ngate exit 0 at abcdef0' })]), undefined)).toMatchObject({ head: 'reported', check: { state: 'none' } });
  });
});
