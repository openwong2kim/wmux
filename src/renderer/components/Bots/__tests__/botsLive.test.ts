// The live line under a bot's name: one state, the first that holds.
import { describe, expect, it } from 'vitest';
import type { FactoryBotRow } from '../../Room/factoryPorts';
import { liveLine, workingLine } from '../botsLive';

const t = (key: string, vars?: Record<string, string | number>) => (vars ? `${key}(${Object.values(vars).join('|')})` : key);
const row = (bot: object = {}, presence?: string) => ({ bot: { id: 'bot-0000000a', name: 'Dev', enabled: true, ...bot }, ...(presence ? { status: { presence } } : {}) }) as unknown as FactoryBotRow;
const none = { workers: [], needsYou: 0, off: false, resuming: false };
const live = { cls: 'running', waiting: false, name: 'Quote reply' } as const;

describe('liveLine', () => {
  it('resting unless something else holds, reported or not', () => {
    expect(liveLine(row(), none, t)).toBe('botsPage.live.resting');
    expect(liveLine(row({}, 'idle'), none, t)).toBe('botsPage.live.resting');
  });

  it('off wins, then why it takes no work', () => {
    const asks = { ...none, needsYou: 2 };
    expect(liveLine(row({ parked: { reason: 'error', at: 1 } }), { ...asks, off: true }, t)).toBe('botsPage.profile.off');
    expect(liveLine(row({ enabled: false }), asks, t)).toBe('botsPage.profile.off');
    expect(liveLine(row({ parked: { reason: 'error', at: 1 } }), asks, t)).toBe('botsPage.live.stopped');
    expect(liveLine(row({ parked: { reason: 'human', at: 1 } }), asks, t)).toBe('botsPage.live.paused');
    expect(liveLine(row(), { ...none, resuming: true }, t)).toBe('botsPage.profile.resuming');
  });

  it('one parked in its running turn still works; what waits on the owner comes before the work', () => {
    expect(liveLine(row({ parked: { reason: 'human', at: 1 } }, 'running'), none, t)).toBe('botsPage.live.working');
    expect(liveLine(row({}, 'running'), { ...none, workers: [live], needsYou: 1 }, t)).toBe('botsPage.live.waitsForYou');
  });
});

describe('workingLine', () => {
  it('names a live worker\'s task, else its own turn, else nothing', () => {
    expect(workingLine(row({}, 'running'), [live], t)).toBe('botsPage.live.workingOn(Quote reply)');
    expect(workingLine(row({}, 'running'), [{ ...live, waiting: true }], t)).toBe('botsPage.live.working');
    expect(workingLine(row({}, 'idle'), [{ ...live, cls: 'idle' }], t)).toBeNull();
  });
});
