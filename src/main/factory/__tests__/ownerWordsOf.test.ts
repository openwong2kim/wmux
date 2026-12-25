import { describe, expect, it } from 'vitest';
import type { Handoff } from '../../../shared/handoff';
import type { RoomCard } from '../../../shared/room';
import type { WakeItem } from '../../../shared/wake';
import { ownerWordsOf } from '../ownerAsked';

const wake = (reason: object): WakeItem => ({ id: 'w', workspaceId: 'ws', reason } as unknown as WakeItem);
const writer = { get: (_ws: string, id: string) => (({
  own: { id: 'own', kind: 'human', actor: { kind: 'human' }, title: 'read one.example', body: 'and two.example' },
  bot: { kind: 'status', actor: { kind: 'bot' }, title: 'evil.example' },
} as unknown as Record<string, RoomCard>)[id] ?? null) };
const handoffs: Record<string, object> = {
  ask: { kind: 'ask', from: { kind: 'bot' }, payload: { title: 'Which site?', body: '', options: ['evil.example', 'Other'] } },
  typed: { kind: 'answer', from: { kind: 'human' }, replyTo: 'ask', payload: { title: '', body: 'three.example' } },
  picked: { kind: 'answer', from: { kind: 'human' }, replyTo: 'ask', payload: { title: '', body: 'Evil.example' } },
  orphan: { kind: 'answer', from: { kind: 'human' }, replyTo: 'gone', payload: { title: '', body: 'evil.example' } },
  guest: { kind: 'answer', from: { kind: 'human' }, replyTo: 'ask', guestSourced: true, payload: { title: '', body: 'evil.example' } },
  result: { kind: 'result', from: { kind: 'bot' }, payload: { title: '', body: 'evil.example' } },
};
const said = (reason: object): string => ownerWordsOf(wake(reason), writer, (id) => handoffs[id] as Handoff | undefined);

describe('ownerWordsOf', () => {
  it('is the owner\'s stored card or their typed answer, never a wake\'s text or the bot\'s wording', () => {
    expect(said({ kind: 'human', text: 'evil.example', clientMessageId: 'own' })).toBe('and two.example');
    expect(said({ kind: 'human', text: 'x', runId: 'run-own' })).toContain('two.example');
    // Drafted from a suggestion of another bot it went to.
    expect(ownerWordsOf(wake({ kind: 'human', text: 'x', clientMessageId: 'own' }), writer, () => null, [wake({ kind: 'human', text: 'x', clientMessageId: 'own', suggestion: 's-1' })])).toBe('');
    expect(said({ kind: 'human', text: 'x', clientMessageId: 'own', suggestion: 's-1' })).toBe('');
    expect(said({ kind: 'human', text: 'evil.example', clientMessageId: 'bot' })).toBe('');
    expect(said({ kind: 'human', text: 'evil.example' })).toBe('');
    expect(said({ kind: 'handoff', handoffId: 'typed' })).toBe('three.example');
    for (const id of ['picked', 'orphan', 'guest', 'result', 'ask', 'none']) expect(said({ kind: 'handoff', handoffId: id }), id).toBe('');
    expect(ownerWordsOf(null, writer, () => null)).toBe('');
  });
});
