import { describe, expect, it } from 'vitest';
import { chatRunState } from '../chatRunState';
import type { TurnEvent } from '../../../../shared/transcript/turnEvents';
const events: TurnEvent[] = [{ id: 'u', kind: 'user_text', text: 'hello' }, { id: 'a', kind: 'assistant_text', text: 'reply' }];
const base = { loading: false, error: false, available: true, sending: false, sent: false, blocked: false, turnOpen: false, events };
describe('truthful chat progress', () => {
  it('recognizes recorded end_turn but never overrides a newer running turn', () => {
    const finished: TurnEvent[] = [...events, { id: 'final', kind: 'assistant_text', text: 'done', turnComplete: true }];
    expect(chatRunState({ ...base, events: finished, status: 'idle' })).toBe('complete');
    // Byte-only activity after end_turn (Claude repainting a /model dialog) is not a turn.
    expect(chatRunState({ ...base, events: finished, status: 'running' })).toBe('complete');
    expect(chatRunState({ ...base, events: finished, status: 'running', turnOpen: true })).toBe('working');
    expect(chatRunState({ ...base, events: finished, status: 'running', sent: true })).toBe('waiting');
    expect(chatRunState({ ...base, events: [...finished, { id: 'next', kind: 'user_text', text: 'next' }], status: 'running' })).toBe('working');
    expect(chatRunState({ ...base, events: finished, turnOpen: true })).toBe('working');
    expect(chatRunState({ ...base, events: [...finished, { id: 'next', kind: 'user_text', text: 'next' }], status: 'idle' })).toBe('unconfirmed');
  });
  it('is ready after a command the CLI answered itself, unless a turn runs or a prompt is out', () => {
    const command: TurnEvent[] = [{ id: 'm', kind: 'meta', subtype: 'slash_command', label: '/model opus' }, { id: 'o', kind: 'meta', subtype: 'command_output', label: 'Local command output' }];
    for (const rows of [command.slice(0, 1), command, [...events, ...command]]) {
      expect(chatRunState({ ...base, events: rows, status: 'idle' })).toBe('ready');
      expect(chatRunState({ ...base, events: rows, status: 'running' })).toBe('working');
      expect(chatRunState({ ...base, events: rows, turnOpen: true })).toBe('working');
      expect(chatRunState({ ...base, events: rows, sent: true })).toBe('waiting');
    }
  });
  it('keeps a silent open turn running even without an attention status', () => {
    expect(chatRunState({ ...base, turnOpen: true })).toBe('working');
  });
  it('never treats silence, idle, partial text or a tool call as completion', () => {
    expect(chatRunState({ ...base, status: 'idle' })).toBe('unconfirmed');
    expect(chatRunState({ ...base, status: 'complete', events: [events[0]] })).toBe('unconfirmed');
    expect(chatRunState({ ...base, status: 'complete' })).toBe('complete');
  });
  it('shows disconnection and approval waits ahead of stale running status', () => {
    expect(chatRunState({ ...base, error: true, status: 'running' })).toBe('disconnected');
    expect(chatRunState({ ...base, blocked: true, turnOpen: true })).toBe('blocked');
  });
  it('distinguishes pending delivery, response wait and an exited agent', () => {
    expect(chatRunState({ ...base, sending: true })).toBe('sending');
    expect(chatRunState({ ...base, sent: true, status: 'complete' })).toBe('waiting');
    expect(chatRunState({ ...base, agentAlive: false })).toBe('ended');
  });
  it('reports a recorded interrupt as stopped, and a newer prompt as running again', () => {
    const aborted: TurnEvent[] = [...events, { id: 'x', kind: 'meta', subtype: 'turn_aborted', label: 'Interrupted' }];
    expect(chatRunState({ ...base, events: aborted, status: 'running' })).toBe('stopped');
    // An ESC pressed in Terminal leaves the hook latch open; the record still wins.
    expect(chatRunState({ ...base, events: aborted, turnOpen: true, sent: true })).toBe('stopped');
    expect(chatRunState({ ...base, events: [...aborted, { id: 'q', kind: 'user_text', text: 'queued' }], status: 'running' })).toBe('working');
  });
});
