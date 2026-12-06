// #3275: a chat binding read as its pane's agent status.
import { describe, expect, it } from 'vitest';
import { chatPaneStatus, chatStatusAnnounced } from '../paneState';
import type { ChatV2Binding } from '../ipc';

const binding = (patch: Partial<ChatV2Binding>): ChatV2Binding => ({
  paneId: 'p', chatSessionId: 'c', agent: 'claude', mode: 'default', model: '', status: 'idle', epoch: '0123456789abcdef', seq: 1,
  capabilities: { send: true, interrupt: true, approvals: true, questions: true, images: false, toTerminal: true },
  ...patch,
});

describe('chatPaneStatus', () => {
  it('maps the run state', () => {
    expect(chatPaneStatus(binding({ status: 'starting' }), undefined)).toBe('running');
    expect(chatPaneStatus(binding({ status: 'running' }), undefined)).toBe('running');
    expect(chatPaneStatus(binding({ status: 'needs-input' }), 'running')).toBe('awaiting_input');
    expect(chatPaneStatus(binding({ status: 'failed' }), undefined)).toBe('error');
    expect(chatPaneStatus(binding({ status: 'stopped', error: { code: 'driver-unavailable', message: 'x' } }), undefined)).toBe('error');
  });

  it('a resting chat, a restored one included, is idle; nothing holds a handed-off or missing record', () => {
    expect(chatPaneStatus(binding({ status: 'stopped' }), undefined)).toBe('idle');
    expect(chatPaneStatus(binding({ status: 'idle' }), undefined)).toBe('idle');
    expect(chatPaneStatus(binding({ status: 'handed-off' }), 'running')).toBeNull();
    expect(chatPaneStatus(null, 'running')).toBeNull();
  });

  it('a turn that ran or waited and is over reads as finished, or as an error when it failed', () => {
    for (const prev of ['running', 'awaiting_input', 'complete'] as const) expect(chatPaneStatus(binding({ status: 'idle' }), prev)).toBe('complete');
    expect(chatPaneStatus(binding({ status: 'idle', lastOutcome: 'failed' }), 'running')).toBe('error');
    expect(chatPaneStatus(binding({ status: 'idle', lastOutcome: 'failed' }), 'error')).toBe('error');
    expect(chatPaneStatus(binding({ status: 'idle' }), 'idle')).toBe('idle');
  });

  it('announces needs-you, finished and error only', () => {
    expect(['running', 'idle', 'awaiting_input', 'complete', 'error'].filter((s) => chatStatusAnnounced(s as never))).toEqual(['awaiting_input', 'complete', 'error']);
  });
});
