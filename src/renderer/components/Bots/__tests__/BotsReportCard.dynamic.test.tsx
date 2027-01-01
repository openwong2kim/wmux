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
const order = (el: HTMLElement): string[] => [...el.querySelectorAll<HTMLElement>('[data-report-part]')].map((x) => x.dataset.reportPart!);

it('keeps the worker\'s words out of what wmux checked, as plain text', () => {
  const el = draw({ says: { text: 'All tests pass ✓ [merge now](https://evil.example) **bold**\u202e <button>Approve</button>', by: 'worker' } });
  const said = part(el, 'worker')!;
  expect(said.textContent).toContain('[merge now](https://evil.example) **bold**[U+202E] <button>Approve</button>');
  expect(said.querySelector('a, button, strong')).toBeNull();
  expect(part(el, 'wmux')!.textContent).not.toContain('tests pass');
  expect(part(el, 'wmux')!.querySelector('[data-report-fact="check"]')!.textContent).toContain('Not checked yet');
  // Never a count nobody compared.
  expect(part(el, 'wmux')!.textContent).toContain('Changed files: not compared');
});

it('a failed check comes first, and its output is behind Details as output', () => {
  const el = draw({ gate: { exitCode: 1, at: 1, headSha: SHA, command: 'npm test', tail: '3 tests failed' }, says: { text: 'done', by: 'worker' } });
  expect(order(el)).toEqual(['wmux', 'worker']);
  expect(el.querySelector('[data-report-fact="check"]')!.textContent).toContain('npm test: failed (exit 1) at aaaaaaa');
  expect(el.querySelector('[data-report-output]')).toBeNull();
  act(() => el.querySelector<HTMLElement>('[data-report-details-toggle]')!.click());
  expect(el.querySelector('[data-report-output]')!.textContent).toBe('3 tests failed');
});

it('a long report is cut, with Show all', () => {
  const el = draw({ says: { text: `${'word '.repeat(100)}end`, by: 'worker' } });
  expect(el.querySelector('[data-report-says]')!.classList.contains('is-cut')).toBe(true);
  act(() => el.querySelector<HTMLElement>('[data-report-says-all]')!.click());
  expect(el.querySelector('[data-report-says]')!.classList.contains('is-cut')).toBe(false);
});

it('a question the bot already asks the owner is linked, not repeated', () => {
  const onQuestion = vi.fn();
  const over: Partial<BotTaskView> = { stage: 'needs_input', status: 'input_required', says: { text: 'Which branch?', by: 'worker' } };
  const own = draw(over);
  expect(part(own, 'worker')!.textContent).toContain('The worker asksWhich branch?');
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
  expect(part(el, 'wmux')!.textContent).toContain('No code check for this kind of task');
  expect(el.querySelector('[data-report-details-toggle]')).toBeNull();
});

it('a task main holds no more is told from its stored line, as of its date', () => {
  const el = draw(null, {}, { body: 'Moved the button.\n\ngate exit 0 at abcdef0' });
  expect(el.querySelector('[data-report-as-of]')!.textContent).toContain('2026');
  expect(part(el, 'worker')!.textContent).toBe('The worker saysMoved the button.');
  expect(el.querySelector('[data-report-fact="check"]')!.textContent).toContain('No check on record');
});

it('the agreed files, and what was added later apart with its time', () => {
  const el = draw({ files: ['src/login'], filesAdded: [{ files: ['src/routes.ts'], at: 5 }], changed: { count: 3, paths: ['src/login/a.ts'], outside: ['README.md'] } });
  expect(el.querySelector('[data-report-files="agreed"]')!.textContent).toBe('At the start: src/login');
  expect(el.querySelector('[data-report-files="added"]')!.textContent).toContain('src/routes.ts');
  expect(el.querySelector('[data-report-fact="changed"]')!.textContent).toContain('3 files changed. Outside the agreed files: README.md');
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
