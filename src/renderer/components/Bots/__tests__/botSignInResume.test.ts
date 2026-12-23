// A signed-out bot resumes by itself only after the sign-in opened from its
// line landed, and only if it is still parked for that error.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_BOT_BUDGETS, type BotProfile } from '../../../../shared/bot';
import type { FactoryBotRow } from '../../Room/factoryPorts';
import type { EngineReadiness } from '../botsEngine';
import { canTellSignIn, resumeOnceSignedIn, signedInSince } from '../botSignInResume';

const ID = 'bot-0000000a';
const row = (parked: BotProfile['parked'], account?: string): FactoryBotRow => ({
  bot: { version: 1, id: ID, workspaceId: 'w1', role: 'lead', name: 'Lead', engine: { kind: 'claude-sdk' }, triggers: [], budget: DEFAULT_BOT_BUDGETS.lead, enabled: true, createdAt: 1, updatedAt: 1, ...(parked ? { parked } : {}) },
  status: { botId: ID, presence: 'parked', queueDepth: 0, budgetLeft: { turnsHour: null, turnsDay: 1, workerHoursDay: 1 }, lastError: { message: 'x', at: 5, code: 'not_logged_in', ...(account ? { account } : {}) } },
});
const OUT: EngineReadiness = { ready: false, reason: 'claude-not-logged-in' };

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('resumeOnceSignedIn', () => {
  const run = async (result: { ok: boolean; code?: string }) => {
    let answer = OUT;
    const act = vi.fn(async () => result);
    resumeOnceSignedIn(ID, 5, { readiness: async () => answer }, { act });
    await vi.advanceTimersByTimeAsync(9_000);
    expect(act).not.toHaveBeenCalled();
    answer = { ready: true };
    await vi.advanceTimersByTimeAsync(9_000);
    return act;
  };

  it('resumes the bot once, when the sign-in lands', async () => {
    const act = await run({ ok: true });
    expect(act).toHaveBeenCalledTimes(1);
    // Only the park it was started for.
    expect(act).toHaveBeenCalledWith('resume', ID, 5);
  });

  it('asks once when the park changed meanwhile (the owner paused it): main refused', async () => {
    expect(await run({ ok: false, code: 'park_changed' })).toHaveBeenCalledTimes(1);
  });

  it('an older watcher\'s late answer never stops its replacement', async () => {
    let answerFirst: (r: { ok: boolean }) => void = () => undefined;
    const act = vi.fn(async () => ({ ok: true })).mockImplementationOnce(() => new Promise((r) => { answerFirst = r; }));
    let ready = true;
    const engine = { readiness: async () => (ready ? { ready: true } : OUT) };
    resumeOnceSignedIn(ID, 5, engine, { act });
    await vi.advanceTimersByTimeAsync(3_000);
    ready = false;
    resumeOnceSignedIn(ID, 9, engine, { act });
    answerFirst({ ok: true });
    await vi.advanceTimersByTimeAsync(3_000);
    ready = true;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(act.mock.calls.at(-1)).toEqual(['resume', ID, 9]);
  });

  it('asks again when the resume did not go through; another bot stopped before then needs only Resume', async () => {
    vi.setSystemTime(1_000_000);
    const act = vi.fn(async () => ({ ok: true })).mockResolvedValueOnce({ ok: false });
    resumeOnceSignedIn(ID, 5, { readiness: async () => ({ ready: true }) }, { act });
    await vi.advanceTimersByTimeAsync(9_000);
    expect(act).toHaveBeenCalledTimes(2);
    expect(signedInSince(row({ reason: 'error', at: 900_000 }))).toBe(true);
    expect(signedInSince(row({ reason: 'error', at: 900_000 }, 'Work'))).toBe(false);
    expect(signedInSince(row({ reason: 'error', at: 2_000_000 }))).toBe(false);
  });

  it('gives up after ten minutes', async () => {
    const readiness = vi.fn(async () => OUT);
    resumeOnceSignedIn(ID, 5, { readiness }, { act: vi.fn() });
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    const asked = readiness.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(readiness).toHaveBeenCalledTimes(asked);
  });
});

describe('canTellSignIn', () => {
  it('only on the default sign-in, and only while readiness says signed out', async () => {
    const parked = { reason: 'error' as const, at: 5 };
    expect(await canTellSignIn(row(parked), { readiness: async () => OUT })).toBe(true);
    // A stored sign-in that ran out reads as ready already.
    expect(await canTellSignIn(row(parked), { readiness: async () => ({ ready: true }) })).toBe(false);
    expect(await canTellSignIn(row(parked, 'Work'), { readiness: async () => OUT })).toBe(false);
    expect(await canTellSignIn(row(parked), {})).toBe(false);
  });
});
