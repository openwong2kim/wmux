// The live line under a bot's name: one state, the first that holds.
import { describe, expect, it } from 'vitest';
import type { FactoryBotRow } from '../../Room/factoryPorts';
import { liveLine, workingLine } from '../botsLive';

const t = (key: string, vars?: Record<string, string | number>) => (vars ? `${key}(${Object.values(vars).join('|')})` : key);
const row = (bot: object = {}, presence?: string) => ({ bot: { id: 'bot-0000000a', name: 'Dev', enabled: true, ...bot }, ...(presence ? { status: { presence } } : {}) }) as unknown as FactoryBotRow;
const none = { workers: [], waiting: [], needsYou: false, off: false, resuming: false };
const live = { cls: 'running', waiting: false, name: 'Quote reply' } as const;

describe('liveLine', () => {
  it('resting unless something else holds, reported or not', () => {
    expect(liveLine(row(), none, t)).toEqual({ state: 'resting', text: 'botsPage.live.resting' });
    expect(liveLine(row({}, 'idle'), none, t).state).toBe('resting');
  });

  it('off wins, then why it takes no work', () => {
    const asks = { ...none, waiting: [{ kind: 'approval' }], needsYou: true };
    expect(liveLine(row({ parked: { reason: 'error', at: 1 } }), { ...asks, off: true }, t).text).toBe('botsPage.profile.off');
    expect(liveLine(row({ enabled: false }), asks, t).text).toBe('botsPage.profile.off');
    expect(liveLine(row({ parked: { reason: 'error', at: 1 } }), asks, t)).toEqual({ state: 'still', text: 'botsPage.live.stopped' });
    expect(liveLine(row({ parked: { reason: 'human', at: 1 } }), asks, t).text).toBe('botsPage.live.paused');
    expect(liveLine(row(), { ...none, resuming: true }, t).text).toBe('botsPage.profile.resuming');
  });

  it('counts what waits here, an approval only when all are; what waits elsewhere has no count', () => {
    const waiting = [{ kind: 'approval' }, { kind: 'approval' }];
    expect(liveLine(row({}, 'running'), { ...none, waiting, needsYou: true }, t)).toEqual({ state: 'waits', text: 'botsPage.live.approvals(2)' });
    expect(liveLine(row(), { ...none, waiting: [...waiting, { kind: 'question' }], needsYou: true }, t).text).toBe('botsPage.live.answers(3)');
    expect(liveLine(row({}, 'running'), { ...none, workers: [live], needsYou: true }, t)).toEqual({ state: 'waits', text: 'botsPage.live.waitsForYou' });
  });

  it('its own turn counts from its start, a parked one until it ends; else a live worker is named', () => {
    const turn = { bot: { id: 'bot-0000000a', name: 'Dev', enabled: true, parked: { reason: 'human', at: 1 } }, status: { presence: 'running', currentTurn: { wakeId: 'w', startedAt: 5 } } } as unknown as FactoryBotRow;
    expect(liveLine(turn, { ...none, workers: [live] }, t)).toEqual({ state: 'working', text: 'botsPage.live.working', since: 5 });
    expect(liveLine(row({}, 'idle'), { ...none, workers: [live] }, t)).toEqual({ state: 'working', text: 'botsPage.live.workingOn(Quote reply)' });
  });
});

describe('workingLine', () => {
  it('names a live worker\'s task, else its own turn, else nothing', () => {
    expect(workingLine(row({}, 'running'), [live], t)).toBe('botsPage.live.workingOn(Quote reply)');
    expect(workingLine(row({}, 'running'), [{ ...live, waiting: true }], t)).toBe('botsPage.live.working');
    expect(workingLine(row({}, 'idle'), [{ ...live, cls: 'idle' }], t)).toBeNull();
  });
});
