// #3275: a chat binding read as its pane's agent status.
import { describe, expect, it } from 'vitest';
import { chatPaneStatus, chatPendingSummary, chatStatusAnnounced } from '../paneState';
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

  it('a turn the person stopped settles at rest, as a terminal agent\'s interrupt does', () => {
    expect(chatPaneStatus(binding({ status: 'idle', lastOutcome: 'interrupted' }), 'running')).toBe('idle');
  });

  it('announces needs-you, and the end of a turn that ran or waited; not a driver failing outside a turn', () => {
    expect(['running', 'idle', 'awaiting_input', 'complete', 'error'].filter((s) => chatStatusAnnounced(s as never, 'running'))).toEqual(['awaiting_input', 'complete', 'error']);
    expect(chatStatusAnnounced('error', 'awaiting_input')).toBe(true);
    expect(chatStatusAnnounced('error', 'idle')).toBe(false);
    expect(chatStatusAnnounced('error', undefined)).toBe(false);
    expect(chatStatusAnnounced('error', 'complete')).toBe(false);
    expect(chatStatusAnnounced('awaiting_input', undefined)).toBe(true);
  });

  it('says what a waiting chat waits for, paths as the chat shows them, never empty', () => {
    const approval = { requestId: 'r1', requestedAt: 1 };
    const block = (patch: Record<string, unknown>) => ({ id: 'b', kind: 'tool', text: '', ...patch }) as never;
    expect(chatPendingSummary({ cwd: '/repo', blocks: [block({ tool: { title: 'Write /repo/notes.txt' }, approval })] })).toBe('Waiting for approval: Write notes.txt');
    expect(chatPendingSummary({ cwd: '/repo', blocks: [block({ tool: { title: 'Write', preview: { kind: 'write', path: '/repo/notes/a.txt' } }, approval })] })).toBe('Waiting for approval: Write notes/a.txt');
    expect(chatPendingSummary({ cwd: '/repo', blocks: [block({ tool: { title: 'Bash', preview: { command: 'rm  -r\nbuild' } }, approval })] })).toBe('Waiting for approval: rm -r build');
    expect(chatPendingSummary({ cwd: '/repo', blocks: [block({ tool: { title: 'Write a' }, approval: { ...approval, decided: 'allow' } })] })).toBe('Waiting for your answer');
    expect(chatPendingSummary({ cwd: '/repo', blocks: [], pendingQuestion: { requestId: 'q', requestedAt: 1, questions: [{ id: 'a', header: 'Pick a branch', prompt: 'Which?' }] } as never })).toBe('Waiting for your answer: Pick a branch');
    expect(chatPendingSummary({ cwd: '/repo', blocks: [block({ tool: { title: 'x'.repeat(400) }, approval })] })).toHaveLength(200);
  });
});
