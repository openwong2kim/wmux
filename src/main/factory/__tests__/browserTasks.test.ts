// One browser task of a bot at a time, and which one may go on.
import { afterEach, expect, it } from 'vitest';
import { setTaskLedgerForTests } from '../../deck/taskLedgerHost';
import { browserResumeRefusal, hasBrowserTask } from '../openBotWorkers';

afterEach(() => setTaskLedgerForTests(null));
const row = (id: string, botId: string, preset: string) => ({ id, status: 'working', dispatch: { origin: { kind: 'bot', botId }, preset } });

it('counts the bot\'s own open browser tasks, but the one asked about', () => {
  setTaskLedgerForTests({ list: () => [row('a', 'bot-1', 'browser'), row('b', 'bot-1', 'research'), row('c', 'bot-2', 'browser')] } as never);
  expect([hasBrowserTask('bot-1'), hasBrowserTask('bot-1', 'a'), hasBrowserTask('bot-2', 'a'), hasBrowserTask('bot-3')]).toEqual([true, false, true, false]);
});

it('an ended browser task does not go on; an open one does while the browser is on and no other is open', () => {
  const task = (status: string, preset = 'browser') => ({ status, dispatch: { origin: { kind: 'bot', botId: 'bot-1' }, preset } }) as never;
  for (const status of ['completed', 'cancelled', 'failed']) expect(browserResumeRefusal(task(status), true, () => false)).toMatch(/start a new browser task/);
  expect(browserResumeRefusal(task('input_required'), false, () => false)).toMatch(/browser is off/);
  expect(browserResumeRefusal(task('input_required'), true, () => true)).toMatch(/one at a time/);
  expect(browserResumeRefusal(task('input_required'), true, () => false)).toBeNull();
  expect(browserResumeRefusal(task('completed', 'research'), false, () => true)).toBeNull();
});
