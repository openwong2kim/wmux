import { describe, expect, it } from 'vitest';
import { applyHarnessEvents } from '../../../../shared/chatv2/apply';
import type { HarnessEvent } from '../../../../shared/chatv2/harnessEvents';
import { newChatSession } from '../../../../shared/chatv2/session';
import { findTranscriptBlocks } from '../find';
import { groupToolRows, pendingRequests, rowHolds, sessionRows } from '../rows';
import { formatElapsed, formatWorkingDuration, toolLabelParts, turnModelLabel } from '../format';

function fold(events: HarnessEvent[], model = 'claude-opus-5-5') {
  let at = 10_000;
  return applyHarnessEvents(
    newChatSession({ id: 's', harness: 'claude', cwd: '/repo', model }),
    events.map((event, index) => ({ seq: index + 1, at: (at += event.type === 'turn.ended' ? 125_000 : 1_000), event })),
  );
}

describe('sessionRows (fold-to-view mapping)', () => {
  it('maps a finished turn to user, assistant, tool, subagent rows and a footer', () => {
    const session = fold([
      { type: 'user.message', text: 'fix it', clientMessageId: 'c-00000001' },
      { type: 'reasoning.delta', text: 'hmm' },
      { type: 'message.delta', text: 'Looking.' },
      { type: 'tool.started', callId: 't1', title: 'Read', kind: 'read', status: 'in_progress', preview: { kind: 'read', path: '/repo/a.ts' } },
      { type: 'tool.updated', callId: 't1', status: 'completed' },
      { type: 'tool.started', callId: 't2', title: 'Agent', kind: 'agent', agentModel: 'claude-haiku-4-5-20251001', status: 'in_progress' },
      { type: 'agent.step', callId: 't2', stepId: 's1', kind: 'tool', text: 'Grep foo', status: 'completed', agentName: 'Review' },
      { type: 'tool.started', callId: 't3', title: 'Bash', kind: 'execute', status: 'in_progress' },
      { type: 'tool.updated', callId: 't3', status: 'failed' },
      { type: 'turn.ended', outcome: 'completed' },
    ]);
    const rows = sessionRows(session);
    expect(rows.map((row) => row.kind)).toEqual(['user', 'reasoning', 'assistant', 'tool', 'subagent', 'tool', 'footer']);
    const tools = rows.filter((row) => row.kind === 'tool' || row.kind === 'subagent');
    expect(tools.map((row) => 'state' in row && row.state)).toEqual(['done', 'done', 'failed']);
    const footer = rows[rows.length - 1];
    expect(footer).toMatchObject({ kind: 'footer', live: false, model: 'Opus 5.5', outcome: 'completed' });
    if (footer.kind !== 'footer') throw new Error();
    expect(formatWorkingDuration(footer.durationMs ?? null, footer.model, true)).toMatch(/^Opus 5\.5 worked for 2m \d+s$/);
  });

  it('keeps an attached approval on its tool row and lists it as pending', () => {
    const session = fold([
      { type: 'user.message', text: 'write', clientMessageId: 'c-00000001' },
      { type: 'tool.started', callId: 't1', title: 'Write', kind: 'edit', status: 'pending' },
      { type: 'approval.requested', requestId: 'r1', title: 'Write', callId: 't1' },
    ]);
    const rows = sessionRows(session);
    const tool = rows.find((row) => row.kind === 'tool');
    expect(tool && 'block' in tool && tool.block.approval).toMatchObject({ requestId: 'r1' });
    expect(tool && 'state' in tool && tool.state).toBe('running');
    expect(rows[rows.length - 1]).toMatchObject({ kind: 'footer', live: true });
    expect(pendingRequests(session)).toEqual(['r1']);
  });

  it('puts a live question before the live footer, and notices as their own rows', () => {
    const session = fold([
      { type: 'user.message', text: 'go', clientMessageId: 'c-00000001' },
      { type: 'session.error', message: 'boom' },
      { type: 'question.asked', requestId: 'q1', questions: [{ id: 'q0', prompt: 'Which?', multiSelect: false, allowCustom: true, options: [{ id: 'a', label: 'A' }] }] },
    ]);
    const kinds = sessionRows(session).map((row) => row.kind);
    expect(kinds.slice(-2)).toEqual(['question', 'footer']);
    expect(kinds).toContain('notice');
  });

  it('lets find land on the question card, which stands in for the call that asks it', () => {
    const cache = new WeakMap();
    const asked: HarnessEvent[] = [
      { type: 'user.message', text: 'go', clientMessageId: 'c-00000001' },
      { type: 'tool.started', callId: 't1', title: 'AskUserQuestion', kind: 'other', status: 'in_progress' },
      { type: 'question.asked', requestId: 'q1', callId: 't1', questions: [{ id: 'q0', prompt: 'Which?', multiSelect: false, allowCustom: true, options: [{ id: 'a', label: 'A' }] }] },
    ];
    const session = fold(asked);
    const rows = sessionRows(session, cache);
    const [match] = findTranscriptBlocks(session.blocks, 'AskUserQuestion');
    expect(rows.filter((row) => rowHolds(row, match)).map((row) => row.kind)).toEqual(['question']);
    expect(sessionRows(session, cache).find((row) => row.kind === 'question')).toBe(rows.find((row) => row.kind === 'question'));
  });

  it('labels the default model by the agent name, and an interrupted turn by its outcome', () => {
    const session = fold([
      { type: 'user.message', text: 'go', clientMessageId: 'c-00000001' },
      { type: 'turn.ended', outcome: 'interrupted' },
    ], '');
    expect(sessionRows(session).at(-1)).toMatchObject({ kind: 'footer', model: 'Claude Code', outcome: 'interrupted' });
    expect(turnModelLabel('claude', 'claude-sonnet-5-5')).toBe('Sonnet 5.5');
    expect(formatElapsed(65_000)).toBe('1m 5s');
    expect(formatElapsed(400)).toBe('1s');
  });

  it('names a running call apart from the finished calls of its run', () => {
    const session = fold([
      { type: 'user.message', text: 'run the e2e suite', clientMessageId: 'c-00000001' },
      { type: 'tool.started', callId: 't1', title: 'Read', kind: 'read', status: 'in_progress', preview: { kind: 'read', path: '/repo/a.ts' } },
      { type: 'tool.updated', callId: 't1', status: 'completed' },
      { type: 'tool.started', callId: 't2', title: 'ls e2e', kind: 'execute', status: 'in_progress' },
      { type: 'tool.updated', callId: 't2', status: 'completed' },
      { type: 'tool.started', callId: 't3', title: 'npm run e2e', kind: 'execute', status: 'in_progress' },
    ]);
    const rows = groupToolRows(sessionRows(session));
    expect(rows.map((row) => row.kind)).toEqual(['user', 'toolGroup', 'footer']);
    // The sentence is past tense for what finished; the call in flight is named on its own.
    expect(rows[1]).toMatchObject({ kind: 'toolGroup', label: 'Read 1 file, ran 1 command', state: 'running' });
    expect(toolLabelParts('npm run e2e', { command: true, running: true })).toEqual({ verb: 'Running', object: 'npm run e2e' });
  });

  it('says the open turn waits on the owner while an approval or a question is pending', () => {
    const asked = fold([
      { type: 'user.message', text: 'clean build', clientMessageId: 'c-00000001' },
      { type: 'tool.started', callId: 't1', title: 'rm -rf dist', kind: 'execute', status: 'pending' },
      { type: 'approval.requested', requestId: 'r1', title: 'Bash', callId: 't1' },
    ]);
    expect(sessionRows(asked).at(-1)).toMatchObject({ kind: 'footer', live: true, waiting: 'approval' });
    const allowed = applyHarnessEvents(asked, [{ seq: 50, at: 50_000, event: { type: 'approval.resolved', requestId: 'r1', decision: 'allow' } }]);
    const footer = sessionRows(allowed).at(-1);
    expect(footer).toMatchObject({ kind: 'footer', live: true });
    expect(footer && 'waiting' in footer ? footer.waiting : undefined).toBeUndefined();
    const question = fold([
      { type: 'user.message', text: 'go', clientMessageId: 'c-00000001' },
      { type: 'question.asked', requestId: 'q1', questions: [{ id: 'q0', prompt: 'Which?', multiSelect: false, allowCustom: true, options: [{ id: 'a', label: 'A' }] }] },
    ]);
    expect(sessionRows(question).at(-1)).toMatchObject({ kind: 'footer', waiting: 'answer' });
  });

  it('reuses the rows of blocks a push did not change', () => {
    const events: HarnessEvent[] = [
      { type: 'user.message', text: 'go', clientMessageId: 'c-00000001' },
      { type: 'tool.started', callId: 't1', title: 'Read', kind: 'read', status: 'in_progress' },
      { type: 'tool.updated', callId: 't1', status: 'completed' },
      { type: 'message.delta', text: 'a' },
    ];
    const cache = new WeakMap();
    const before = fold(events);
    const first = sessionRows(before, cache);
    const after = applyHarnessEvents(before, [{ seq: 99, at: 99_000, event: { type: 'message.delta', text: 'b' } }]);
    const second = sessionRows(after, cache);
    expect(second[0]).toBe(first[0]);
    expect(second[1]).toBe(first[1]);
    expect(second[2]).not.toBe(first[2]);
    expect(second.at(-1)).toBe(first.at(-1)); // the live footer is unchanged
  });
});
