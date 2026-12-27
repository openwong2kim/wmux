// @vitest-environment jsdom
//
// A reported non-code task's row in a bot's worker tree shows the evidence
// grade the rail shows (#2461): the same words and data attribute, nothing
// once every item is verified.
import { describe, it, expect, afterEach } from 'vitest';
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import BotsWorkerTree, { connectorCallsLabel, prGradesLabel, treeRowLabel } from '../BotsWorkerTree';
import { PR_GRADE_PENDING_STALE_MS } from '../../../../shared/botTask';
import type { BotTreeRow } from '../botsModel';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = (key: string, vars?: Record<string, string | number>) => (vars ? `${key}(${Object.values(vars).join(',')})` : key);

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function mount(rows: BotTreeRow[]) {
  const el = document.createElement('div');
  document.body.appendChild(el);
  const root = createRoot(el);
  act(() => root.render(<BotsWorkerTree id="tree" rows={rows} name="Lead" shownId={null} t={t} onOpen={() => undefined} />));
  cleanups.push(() => { act(() => root.unmount()); el.remove(); });
  return el;
}

const row = (workspaceId: string, verification?: BotTreeRow['verification']): BotTreeRow => ({
  workspaceId, title: `task ${workspaceId}`, state: 'review', taskId: workspaceId, resumable: false, ...(verification ? { verification } : {}),
});

describe('BotsWorkerTree evidence grade', () => {
  it('missing and partial evidence show the rail\'s words; verified evidence and a code task show none', () => {
    const el = mount([
      row('t1', { state: 'missing', verified: 0, total: 0 }),
      row('t2', { state: 'partial', verified: 1, total: 2 }),
      row('t3', { state: 'verified', verified: 2, total: 2 }),
      row('t4'),
    ]);
    const mark = (id: string) => el.querySelector(`[data-bots-worker="${id}"] [data-bots-task-verification]`);
    expect(mark('t1')?.getAttribute('data-bots-task-verification')).toBe('missing');
    expect(mark('t1')?.textContent).toBe('botsPage.task.notVerified(0,0)');
    expect(mark('t2')?.getAttribute('data-bots-task-verification')).toBe('partial');
    expect(mark('t2')?.textContent).toBe('botsPage.task.evidencePartial(1,2)');
    expect(mark('t3')).toBeNull();
    expect(mark('t4')).toBeNull();
    // The row's accessible name says it too.
    expect(el.querySelector('[data-bots-worker="t2"]')?.getAttribute('aria-label')).toBe('task t2, botsPage.worker.inReview · botsPage.task.evidencePartial(1,2)');
  });

  it('the row label carries the grade after its folder note', () => {
    expect(treeRowLabel({ ...row('t1', { state: 'unverified', verified: 0, total: 2 }), folderKept: true }, t))
      .toBe('botsPage.worker.inReview · botsPage.worker.folderKept · botsPage.task.notVerified(0,2)');
    expect(treeRowLabel(row('t1', { state: 'verified', verified: 2, total: 2 }), t)).toBe('botsPage.worker.inReview');
  });
});

describe('BotsWorkerTree first question', () => {
  it('says on the row that claude asks whether it may work without questions, before what the task last said', () => {
    const el = mount([{ ...row('t1'), state: 'needsYou', firstQuestion: true, needsInput: true, summary: 'older' }]);
    expect(el.querySelector('[data-bots-worker="t1"] [data-bots-worker-summary]')?.textContent).toBe('botsPage.worker.firstQuestion');
  });
});
describe('BotsWorkerTree connector calls', () => {
  it('shows a capped connection\'s count, then limit reached once a call was refused', () => {
    const el = mount([
      { ...row('t1'), connectorCalls: [{ name: 'image-gen', calls: 12, limit: 20 }] },
      { ...row('t2'), connectorCalls: [{ name: 'image-gen', calls: 20, limit: 20, reached: true }] },
      row('t3'),
    ]);
    const line = (id: string) => el.querySelector(`[data-bots-worker="${id}"] [data-bots-task-connector-calls]`);
    expect(line('t1')?.getAttribute('data-bots-task-connector-calls')).toBe('counting');
    expect(line('t1')?.textContent).toBe('botsPage.task.connectorCalls(image-gen,12,20)');
    expect(line('t2')?.getAttribute('data-bots-task-connector-calls')).toBe('reached');
    expect(line('t2')?.textContent).toBe('botsPage.task.connectorLimitReached(image-gen,20)');
    expect(line('t3')).toBeNull();
  });

  it('reads in English as the count and the limit reached', () => {
    const en = (key: string, v: Record<string, string | number> = {}) => (key === 'botsPage.task.connectorCalls' ? `${v.name}: ${v.calls}/${v.limit} calls` : `${v.name}: limit reached (${v.limit} calls)`);
    expect(connectorCallsLabel([{ name: 'image-gen', calls: 12, limit: 20 }], en)).toBe('image-gen: 12/20 calls');
    expect(connectorCallsLabel([{ name: 'image-gen', calls: 20, limit: 20, reached: true }], en)).toBe('image-gen: limit reached (20 calls)');
    expect(connectorCallsLabel(undefined, en)).toBeNull();
  });
});

describe('BotsWorkerTree reported PR checks', () => {
  it('shows main\'s grade of each reported PR as one muted line, with the failing names', () => {
    const now = Date.now();
    const el = mount([
      { ...row('t1'), prGrades: [{ prNumber: 42, grade: 'red', failing: ['lint', 'unit'], at: now }, { prNumber: 43, grade: 'green', at: now }] },
      { ...row('t2'), prGrades: [{ prNumber: 44, grade: 'none', at: now }] },
      row('t3'),
    ]);
    const line = (id: string) => el.querySelector(`[data-bots-worker="${id}"] [data-bots-task-pr-grades]`);
    expect(line('t1')?.textContent).toBe('botsPage.task.prGrade.redNamed(42,lint, unit) · botsPage.task.prGrade.green(43)');
    expect(line('t1')?.getAttribute('data-bots-task-pr-grades')).toBe('red green');
    expect(line('t2')?.textContent).toBe('botsPage.task.prGrade.none(44)');
    expect(line('t3')).toBeNull();
  });

  it('a pending grade past the watch (wmux quit while it watched) reads as unsettled', () => {
    const t0 = 1_000_000;
    expect(prGradesLabel([{ prNumber: 1, grade: 'pending', at: t0 }], t0 + 60_000, t)).toBe('botsPage.task.prGrade.pending(1)');
    expect(prGradesLabel([{ prNumber: 1, grade: 'pending', at: t0 }], t0 + PR_GRADE_PENDING_STALE_MS + 1, t)).toBe('botsPage.task.prGrade.unsettled(1)');
    expect(prGradesLabel(undefined, t0, t)).toBeNull();
  });
});
