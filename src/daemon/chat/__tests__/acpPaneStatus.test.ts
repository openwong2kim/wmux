// #1904 ACP tier: a managed ACP session's phase as its pane's agent status.
import { describe, expect, it } from 'vitest';
import { AcpPaneStatus, type AcpPhase, type AcpStatusEvent } from '../acpPaneStatus';

function rig(hookOwns = () => false) {
  const events: Array<[string, AcpStatusEvent]> = [];
  const status = new AcpPaneStatus({ hookOwns, broadcast: (id, e) => events.push([id, e]) });
  const drive = (...phases: AcpPhase[]) => { for (const p of phases) status.note('pane', 'gemini', 'acp', p); };
  return { status, events, drive };
}

describe('AcpPaneStatus', () => {
  it('derives each status from the phase alone: the whole event, nothing else in it', () => {
    const { events, drive } = rig();
    drive('connecting', 'ready', 'running', 'blocked', 'running', 'ready');
    expect(events).toEqual([
      ['pane', { agent: 'Gemini CLI', status: 'waiting', message: 'Ready for input', source: 'acp' }],
      ['pane', { agent: 'Gemini CLI', status: 'running', message: 'Working', source: 'acp' }],
      ['pane', { agent: 'Gemini CLI', status: 'awaiting_input', message: 'Approval requested', source: 'acp' }],
      ['pane', { agent: 'Gemini CLI', status: 'running', message: 'Working', source: 'acp' }],
      ['pane', { agent: 'Gemini CLI', status: 'complete', message: 'Turn complete', source: 'acp' }],
    ]);
  });

  it('coalesces: a phase reported again, or the same status again, sends nothing', () => {
    const { events, drive } = rig();
    // ChatSessionService reports a change on every streamed chunk.
    for (let i = 0; i < 1000; i++) drive('running');
    expect(events).toHaveLength(1);
    // Connecting has no status of its own; running again is the same status.
    drive('connecting', 'running');
    expect(events).toHaveLength(1);
  });

  it('(a) a pane a hook holds keeps the hook\'s status: no ACP event at all', () => {
    const { events, drive } = rig(() => true);
    drive('connecting', 'running', 'blocked', 'ready');
    expect(events).toEqual([]);
  });

  it('(b) once a hook takes the pane, later ACP phases send nothing', () => {
    let hook = false;
    const { events, drive } = rig(() => hook);
    drive('connecting', 'running');
    hook = true;
    drive('blocked', 'ready', 'disconnected');
    expect(events.map(([, e]) => e.status)).toEqual(['running']);
  });

  it('a phase held back while a hook owned the pane is announced once the hook lets go', () => {
    let hook = true;
    const { events, drive } = rig(() => hook);
    drive('connecting', 'ready', 'running');
    expect(events).toEqual([]);
    hook = false;
    // The session's next report (one per streamed chunk while it runs) announces it once.
    drive('running', 'running', 'running');
    expect(events).toEqual([['pane', { agent: 'Gemini CLI', status: 'running', message: 'Working', source: 'acp' }]]);
    // The turn's end still reads as a finished turn, not a fresh ready.
    drive('ready');
    expect(events.at(-1)?.[1]).toEqual({ agent: 'Gemini CLI', status: 'complete', message: 'Turn complete', source: 'acp' });
  });

  it('falls back to the screen path: a session that never connects sends nothing', () => {
    const { events, drive } = rig();
    drive('connecting', 'disconnected', 'connecting', 'unconfirmed');
    expect(events).toEqual([]);
  });

  it('a session that drops after announcing sends one fixed error, so no running outlives it, and a reconnect announces again', () => {
    const { events, drive } = rig();
    drive('connecting', 'ready', 'running', 'unconfirmed', 'disconnected');
    expect(events.map(([, e]) => e)).toEqual([
      { agent: 'Gemini CLI', status: 'waiting', message: 'Ready for input', source: 'acp' },
      { agent: 'Gemini CLI', status: 'running', message: 'Working', source: 'acp' },
      { agent: 'Gemini CLI', status: 'error', message: 'Agent disconnected', source: 'acp' },
    ]);
    drive('connecting', 'ready');
    expect(events.at(-1)?.[1].status).toBe('waiting');
  });

  it('reports nothing for a provider that runs no registry agent, or a non-ACP transport', () => {
    const { status, events } = rig();
    status.note('a', undefined, 'acp', 'connecting');
    status.note('b', 'codex', 'codex', 'connecting');
    expect(events).toEqual([]);
  });
});
