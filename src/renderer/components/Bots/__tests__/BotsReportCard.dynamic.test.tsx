// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { BotTaskView } from '../../../../shared/botTask';
import type { RoomCard } from '../../../../shared/room';
import type { Workspace } from '../../../../shared/types';
import { t } from '../../../i18n';
import { useStore } from '../../../stores';
import BotsReportCard from '../BotsReportCard';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;
let box: HTMLDivElement | null = null;
afterEach(() => {
  if (root) act(() => root!.unmount());
  box?.remove();
});

const SHA = 'a'.repeat(40);
let n = 0;
function draw(over: Partial<BotTaskView> | null, props: Partial<React.ComponentProps<typeof BotsReportCard>> = {}, card: Partial<RoomCard> = {}): HTMLDivElement {
  n += 1;
  const taskId = `t${n}`;
  const anchor: RoomCard = {
    version: 1, id: 'c1', seq: 1, workspaceId: 'w1', threadId: 'dm:bot-0000000a', kind: 'fact', at: new Date(2026, 11, 3, 9, 5).getTime(), actor: { kind: 'system' },
    title: 'Task reported', notice: { code: 'task.reported', args: { title: 'Fix login' } }, refs: { taskId }, ...card,
  };
  const task: BotTaskView | undefined = over ? { taskId, taskWorkspaceId: 'tw', ownerWorkspaceId: 'w1', botId: 'bot-0000000a', title: 'Fix login', status: 'review_requested', stage: 'coded', preset: 'default', updatedAt: 1, ...over } : undefined;
  box = document.createElement('div');
  document.body.appendChild(box);
  root = createRoot(box);
  act(() => root!.render(<BotsReportCard report={{ taskId, workspaceId: 'w1', cards: [anchor], anchor }} {...(task ? { task } : {})} t={t} {...props} />));
  return box;
}
const part = (el: HTMLElement, name: string): HTMLElement | null => el.querySelector(`[data-report-part="${name}"]`);
const unfold = (el: HTMLElement): void => act(() => el.querySelector<HTMLElement>('[data-report-details-toggle]')!.click());
const order = (el: HTMLElement): string[] => [...el.querySelectorAll<HTMLElement>('[data-report-part]')].map((x) => x.dataset.reportPart!);

it('keeps the worker\'s words out of what wmux checked, as plain text', () => {
  const el = draw({ says: { text: 'All tests pass ✓ [merge now](https://evil.example) **bold**\u202e <button>Approve</button>', by: 'worker' } });
  const said = part(el, 'worker')!;
  expect(said.textContent).toContain('[merge now](https://evil.example) **bold**[U+202E] <button>Approve</button>');
  expect(said.querySelector('a, button, strong')).toBeNull();
  expect(part(el, 'wmux')!.textContent).not.toContain('tests pass');
  expect(part(el, 'wmux')!.querySelector('[data-report-fact="check"]')!.textContent).toContain('Not checked yet');
  // Never a count nobody compared, and no line for it while folded.
  expect(el.textContent).not.toContain('Changed files');
  unfold(el);
  expect(part(el, 'wmux')!.textContent).toContain('Changed files: not compared');
});

it('a failed check comes first, and its output is behind Details as output', () => {
  let el = draw({ gate: { exitCode: 1, at: 1, headSha: SHA, command: 'npm test', tail: '3 tests failed' }, says: { text: 'done', by: 'worker' } });
  expect(order(el)).toEqual(['wmux', 'worker']);
  act(() => root!.unmount());
  expect(order(draw({ gate: { exitCode: 1, at: 1, headSha: SHA, earlier: true }, says: { text: 'done', by: 'worker' } }))).toEqual(['wmux', 'worker']);
  act(() => root!.unmount());
  el = draw({ gate: { exitCode: 1, at: 1, headSha: SHA, command: 'npm test', tail: '3 tests failed' }, says: { text: 'done', by: 'worker' } });
  expect(el.querySelector('[data-report-fact="check"]')!.textContent).toContain('npm test: failed (exit 1) at aaaaaaa');
  expect(el.querySelector('[data-report-output]')).toBeNull();
  unfold(el);
  expect(el.querySelector('[data-report-output]')!.textContent).toBe('3 tests failed');
});

it('has one fold: Details opens the whole report and the rest', () => {
  const el = draw({ says: { text: 'First.\n\nSecond.\n- a\n- b', by: 'worker' }, criteria: ['It works'], files: ['src/a'] });
  expect(el.querySelectorAll('[aria-expanded]')).toHaveLength(1);
  const said = () => el.querySelector('[data-report-says]')!;
  expect([said().classList.contains('is-cut'), said().textContent]).toEqual([true, 'The worker says First. Second. - a - b']);
  // Agreed files nobody left, and nothing added: no line for them.
  expect(part(el, 'files')).toBeNull();
  unfold(el);
  expect([...said().querySelectorAll('p')].map((p) => p.textContent)).toEqual(['First.', 'Second.\n- a\n- b']);
  expect(part(el, 'files')!.textContent).toContain('src/a');
  expect(el.querySelector('[data-report-details]')!.textContent).toContain('It works');
});

it('folded, never hides a skipped check, files outside or added, or the same failure twice', () => {
  const el = draw({ gate: { exitCode: 0, at: 1, skipped: 'no_gate_command' }, files: ['src/a'], filesAdded: [{ files: ['src/b'], at: 5 }], changed: { count: 2, paths: ['src/a', 'x'], outsideCount: 1, outside: ['x'] }, sameFailure: {} });
  const folded = el.textContent!;
  for (const words of ['Not checked: this repository has no check command', 'Outside the agreed files: x', 'src/b', 'The same check failed twice']) expect(folded).toContain(words);
});

it('names the pull request once: as its link, else in words', () => {
  const pr: Partial<BotTaskView> = { pr: { number: 7, state: 'open' }, prGrades: [{ prNumber: 7, grade: 'green', at: 1 }] };
  expect(draw(pr, { prChip: <a href="#pr">#7</a> }).querySelector('[data-report-fact="pr"]')!.textContent).toBe('✓#7 checks passed');
  act(() => root!.unmount());
  expect(draw(pr).querySelector('[data-report-fact="pr"]')!.textContent).toBe('✓PR #7: checks passed');
});

it('Apply beside a failed check is in Details; on a passed one it is on the card', () => {
  const apply = <button type="button" data-apply>Apply</button>;
  const resume = <button type="button" data-resume>Resume</button>;
  const gate = { exitCode: 1, at: 1, headSha: SHA, command: 'npm test' };
  const el = draw({ gate }, { apply, resume });
  expect([!!el.querySelector('[data-apply]'), !!el.querySelector('[data-report-foot] [data-resume]')]).toEqual([false, true]);
  unfold(el);
  expect(el.querySelector('[data-report-rest] [data-apply]')).not.toBeNull();
  act(() => root!.unmount());
  const passed = draw({ gate: { ...gate, exitCode: 0 } }, { apply, resume });
  // One action on the folded card.
  expect([!!passed.querySelector('[data-report-foot] [data-apply]'), !!passed.querySelector('[data-resume]')]).toEqual([true, false]);
});

it('a question the bot already asks the owner is linked, not repeated', () => {
  const onQuestion = vi.fn();
  const over: Partial<BotTaskView> = { stage: 'needs_input', status: 'input_required', says: { text: 'Which branch?', by: 'worker' } };
  const own = draw(over);
  expect(part(own, 'worker')!.textContent).toContain('The worker asks Which branch?');
  // Not checked yet is a quiet word beside the action, not a box.
  expect([part(own, 'wmux'), own.querySelector('[data-report-quiet]')!.textContent]).toEqual([null, 'Not checked yet']);
  act(() => root!.unmount());
  const el = draw(over, { onQuestion });
  expect(el.textContent).not.toContain('Which branch?');
  act(() => el.querySelector<HTMLElement>('[data-report-question]')!.click());
  expect(onQuestion).toHaveBeenCalledOnce();
});

it('a signed-in task: its counts and status, and the evidence count as the worker\'s', () => {
  const el = draw({
    signedIn: true, preset: 'research', stage: 'closed', status: 'completed', verification: { state: 'partial', verified: 3, total: 4 },
    connectorCalls: [{ name: 'Mail', calls: 12, limit: 20 }],
  });
  expect(part(el, 'worker')!.textContent).toContain('3 of 4');
  expect(part(el, 'wmux')!.textContent).toContain('Mail: 12/20 calls');
  expect(part(el, 'wmux')!.textContent).not.toContain('3 of 4');
  expect(el.textContent).not.toContain('No code check');
  unfold(el);
  expect(part(el, 'wmux')!.textContent).toContain('No code check for this kind of task');
});

it('a task main holds no more is told from its stored line, as of its date', () => {
  const el = draw(null, {}, { notice: { code: 'task.reported', args: { title: 'Fix login', by: 'worker' } }, body: 'Moved the button.\n\ngate exit 0 at abcdef0' });
  expect(el.querySelector('[data-report-as-of]')!.textContent).toContain('2026');
  expect(part(el, 'worker')!.textContent).toBe('The worker says Moved the button.');
  expect(el.querySelector('[data-report-fact="check"]')!.textContent).toContain('No check on record');
});

it('the agreed files, and what was added later apart with its time', () => {
  const el = draw({ files: ['src/login'], filesAdded: [{ files: ['src/routes.ts'], at: 5 }], changed: { count: 3, paths: ['src/login/a.ts'], outsideCount: 1, outside: ['README.md'] } });
  expect(el.querySelector('[data-report-files="agreed"]')!.textContent).toBe('Agreed files At the start: src/login');
  expect(el.querySelector('[data-report-files="added"]')!.textContent).toContain('src/routes.ts');
  expect(el.querySelector('[data-report-fact="changed"]')!.textContent).toContain('3 files changed. Outside the agreed files: README.md');
  act(() => root!.unmount());
  // A signed-in task's are counts.
  expect(draw({ signedIn: true, changed: { count: 1, paths: [], outsideCount: 1, outside: [] } }).querySelector('[data-report-fact="changed"]')!.textContent).toContain('1 file changed. Outside the agreed files: 1');
});

it('offers the worker\'s terminal only while its pane is open', () => {
  const onTerminal = vi.fn();
  const over: Partial<BotTaskView> = { stage: 'needs_input', status: 'input_required', says: { text: 'Which branch?', by: 'worker' } };
  expect(draw(over, { onTerminal }).querySelector('[data-report-terminal]')).toBeNull();
  act(() => root!.unmount());
  act(() => useStore.setState({ workspaces: [{ id: 'tw', name: 'tw' } as Workspace] }));
  const el = draw(over, { onTerminal });
  act(() => el.querySelector<HTMLElement>('[data-report-terminal]')!.click());
  expect(onTerminal).toHaveBeenCalledWith('tw');
});

it('no state that stands still is without a next step', () => {
  const gate = { exitCode: 1, at: 1, headSha: SHA, command: 'npm test' };
  const stuck: Array<[string, Partial<BotTaskView>, string]> = [
    ['checkFailed', { gate }, 'again'],
    ['failed', { stage: 'failed', status: 'failed' }, 'again'],
    ['cancelled', { stage: 'cancelled', status: 'cancelled' }, 'again'],
    ['needsInput', { stage: 'needs_input', status: 'input_required' }, 'answer'],
    ['doneUnchecked', { stage: 'closed', status: 'completed', gate: { exitCode: 0, at: 1, skipped: 'no_gate_command' } }, 'check'],
  ];
  for (const [head, over, ask] of stuck) {
    const onAsk = vi.fn();
    const el = draw(over, { onAsk });
    expect(el.querySelector('[data-bots-report]')!.getAttribute('data-report-head')).toBe(head);
    act(() => el.querySelector<HTMLElement>(`[data-report-foot] [data-report-ask="${ask}"]`)!.click());
    expect(onAsk.mock.calls).toEqual([[expect.stringContaining('“Fix login”')]]);
    act(() => root!.unmount());
  }
  root = null;
});

it('a report main could not complete has a next step, and the reason in Details', () => {
  const onAsk = vi.fn();
  const el = draw({ preset: 'research' }, { onAsk }, { notice: { code: 'research.notCompleted' }, body: 'the ledger could not be written' });
  expect(el.querySelector('[data-report-foot] [data-report-ask="again"]')).not.toBeNull();
  expect(el.textContent).not.toContain('could not be written');
  unfold(el);
  expect(el.querySelector('[data-report-not-run]')!.textContent).toContain('the ledger could not be written');
});

it('a stored line that does not say who wrote it names nobody', () => {
  const el = draw(null, {}, { notice: { code: 'task.cancelled', args: { title: 'Fix login' } }, body: 'Not needed.\n\nAnother task did it.' });
  expect(el.querySelector('[data-report-says]')!.textContent).toBe('Not needed. Another task did it.');
  unfold(el);
  expect(el.querySelector('[data-report-says]')!.textContent).toBe('Not needed.Another task did it.');
  expect(el.textContent).not.toMatch(/says|asks/);
});

it('a completion without a passed check has a line of its own, in nobody\'s mouth', () => {
  const done: Partial<BotTaskView> = { stage: 'closed', status: 'completed', gate: { exitCode: 1, at: 1, headSha: SHA, command: 'npm test' } };
  const el = draw({ ...done, says: { text: 'done', by: 'worker' }, forced: { reason: 'waived\u202e' } });
  expect(part(el, 'forced')!.textContent).toBe('Completed without a passed check: waived[U+202E]');
  for (const p of ['worker', 'wmux']) expect(part(el, p)!.textContent).not.toContain('waived');
  act(() => root!.unmount());
  const bare = draw({ ...done, forced: {} });
  expect([part(bare, 'worker'), part(bare, 'forced')!.textContent]).toEqual([null, 'Completed without a passed check.']);
  act(() => root!.unmount());
  expect(part(draw({ ...done, says: { text: 'Not needed', by: 'agent' } }), 'worker')!.textContent).toBe('Another agent says Not needed');
});

it('evidence: how much the worker marked verified, and that there is none', () => {
  const done: Partial<BotTaskView> = { preset: 'research', stage: 'closed', status: 'completed' };
  expect(draw({ ...done, verification: { state: 'missing', verified: 0, total: 0 } }).querySelector('[data-report-evidence]')!.textContent).toBe('It attached no results to verify.');
});

it('a stop after the same failure leads to its question; Resume or its bot when that is gone', () => {
  const over: Partial<BotTaskView> = { gate: { exitCode: 1, at: 1, headSha: SHA, command: 'npm test' }, sameFailure: {} };
  const resume = <button type="button" data-resume>Resume</button>;
  const foot = (props: Partial<React.ComponentProps<typeof BotsReportCard>>): string => {
    const el = draw(over, { onAsk: vi.fn(), ...props });
    const b = el.querySelector('[data-report-foot] .ml-auto button')!;
    const name = [...b.attributes].map((a) => a.name).find((x) => x.startsWith('data-re'))!;
    act(() => root!.unmount());
    return name;
  };
  expect([foot({ onQuestion: vi.fn(), resume }), foot({ resume }), foot({})]).toEqual(['data-report-question', 'data-resume', 'data-report-ask']);
  root = null;
});
