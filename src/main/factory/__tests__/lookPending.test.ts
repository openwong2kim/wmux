import { afterEach, describe, expect, it } from 'vitest';
import { LOOK_PENDING_MS, __resetLookPendingForTesting, clearPendingSuggestion, hasPendingSuggestion, messageFromSuggestion, setPendingSuggestion, suggestionOfMessage, suggestionOnWake } from '../lookPending';

const BOT = 'bot-0a1b2c3d';
describe('lookPending', () => {
  afterEach(() => __resetLookPendingForTesting());

  it('a draft in the box marks every message to its bot, with no time limit', () => {
    setPendingSuggestion(BOT, 'sg-1', 'Review PR #12 and say what blocks it', 0);
    expect(suggestionOfMessage(BOT, 'hi', 10 * LOOK_PENDING_MS)).toBe('sg-1');
    expect(hasPendingSuggestion(BOT)).toBe(true);
  });

  it('several Starts are drafted together and cleared together', () => {
    setPendingSuggestion(BOT, 'sg-1', 'first ask here', 0);
    setPendingSuggestion(BOT, 'sg-2', 'second ask here', 0);
    expect(clearPendingSuggestion(BOT)).toEqual(['sg-1', 'sg-2']);
    expect(hasPendingSuggestion(BOT)).toBe(false);
  });

  it('started words mark a message for a day after a clear, however many were started', () => {
    const ask = (i: number): string => 'abcdefghijklmnopqrstuvwxyz'[i].repeat(16);
    for (let i = 0; i < 15; i++) setPendingSuggestion(BOT, `sg-${i}`, ask(i), 0);
    clearPendingSuggestion(BOT);
    expect(suggestionOfMessage(BOT, `please: ${ask(0)}`, 1000)).toBe('sg-0');
    expect(suggestionOfMessage(BOT, 'something of my own', 1000)).toBeUndefined();
    expect(suggestionOfMessage(BOT, ask(0), LOOK_PENDING_MS + 1)).toBeUndefined();
  });

  it('says on the wake that a look had read a folder kept out of web searches, if any draft or started words did', () => {
    setPendingSuggestion(BOT, 'sg-1', 'the first ask, from the folder', 0, true);
    setPendingSuggestion(BOT, 'sg-2', 'another ask of the repository', 0);
    expect(suggestionOnWake(BOT, 'go', 1)).toEqual({ suggestion: 'sg-2', noSearch: true });
    clearPendingSuggestion(BOT);
    expect(suggestionOnWake(BOT, 'the first ask, from the folder', 1)).toEqual({ suggestion: 'sg-1', noSearch: true });
    expect(suggestionOnWake(BOT, 'another ask of the repository', 1)).toEqual({ suggestion: 'sg-2' });
    expect(suggestionOnWake(BOT, 'mine', 1)).toEqual({});
  });

  it('tells approvals a message came from a suggestion', () => {
    setPendingSuggestion(BOT, 'sg-1', 'it', 0);
    expect(messageFromSuggestion('ok', [BOT], 1)).toBe(true);
    clearPendingSuggestion(BOT);
    expect(messageFromSuggestion('ship it', [], 1)).toBe(true);
    expect(messageFromSuggestion('ok', [], 1)).toBe(false);
  });
});
