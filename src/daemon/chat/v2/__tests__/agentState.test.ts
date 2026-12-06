// #3275: a chat-v2 pane reports the agent its record runs, Codex included.
import { describe, expect, it } from 'vitest';
import { chatDriverAgentState } from '../agentState';
import { newChatSession, type Session } from '../../../../shared/chatv2/session';

function sessionWithTurn(): Session {
  const session = newChatSession({ id: 's-1', harness: 'codex', cwd: '/w' });
  session.blocks.push({ id: '1.0', role: 'user', text: 'hi', startedAt: 42 }, { id: '2.0', role: 'assistant', text: 'hello' });
  return session;
}

describe('chatDriverAgentState', () => {
  it('names a Codex chat Codex CLI and a Claude chat Claude Code', () => {
    expect(chatDriverAgentState('idle', 'codex', null)?.agentName).toBe('Codex CLI');
    expect(chatDriverAgentState('idle', 'claude', null)?.agentName).toBe('Claude Code');
  });

  it('keeps the run state and the turn as before', () => {
    const session = sessionWithTurn();
    expect(chatDriverAgentState('running', 'codex', session)).toEqual({
      agentName: 'Codex CLI', agentStatus: 'running', turn: { id: 'c2:s-1:1.0', state: 'running', startedAt: 42 },
    });
    expect(chatDriverAgentState('needs-input', 'codex', session)).toMatchObject({ agentStatus: 'awaiting_input', turn: { state: 'running' } });
    expect(chatDriverAgentState('starting', 'claude', null)).toEqual({ agentName: 'Claude Code', agentStatus: 'idle', turn: { id: 'c2::0', state: 'idle' } });
  });

  it('reports nothing for a record no driver runs or waits on', () => {
    for (const status of ['stopped', 'failed', 'handed-off', null, undefined] as const) {
      expect(chatDriverAgentState(status, 'codex', sessionWithTurn())).toBeNull();
    }
  });
});
