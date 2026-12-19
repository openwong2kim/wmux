// The settle host's bus subscription, fed a custom agent's reported turn end
// (`source:'program'`, `agent:null`): it counts as activity like any other
// turn end, and the host never needs the agent slug to decide.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WmuxEvent } from '../../../../shared/events';

const mocks = vi.hoisted(() => ({
  listeners: [] as Array<(ev: WmuxEvent) => void>,
  noteLifecycle: vi.fn(),
}));

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() } }));
vi.mock('../../../events/EventBus', () => ({
  eventBus: {
    subscribe: (fn: (ev: WmuxEvent) => void) => {
      mocks.listeners.push(fn);
      return () => { mocks.listeners.splice(mocks.listeners.indexOf(fn), 1); };
    },
  },
}));
vi.mock('../WorkspaceSettleService', () => ({
  WorkspaceSettleService: class {
    onChange() { return () => undefined; }
    noteLifecycle(...args: unknown[]) { mocks.noteLifecycle(...args); }
    noteAttention() { /* unused */ }
    noteInput() { /* unused */ }
    tick() { /* unused */ }
    snapshot() { return {}; }
  },
}));
vi.mock('../../../metadata/PrStatusCache', () => ({ prStatusCache: { observe: vi.fn() } }));
vi.mock('../../../metadata/GitSyncStatusCache', () => ({ gitSyncStatusCache: { get: vi.fn() } }));
vi.mock('../../WorkspaceMirror', () => ({ getWorkspaceMirror: () => ({ getEntries: () => [] }) }));
vi.mock('../../../ipc/handlers/metadata.handler', () => ({ notePrCiObservation: vi.fn() }));

import { registerWorkspaceSettle } from '../workspaceSettleHost';

/** A custom agent's reported turn end (`source:'program'`). Its `agent` is
 *  null and counts every read: a consumer must decide without it. */
type ProgramStop = { kind: 'agent.stop'; source: 'program'; customAgent: string; decision: 'emit'; agent: null };
function programStop<T extends object>(base: T): { ev: T & ProgramStop; agentReads: () => number } {
  let reads = 0;
  const ev = { ...base, kind: 'agent.stop', source: 'program', customAgent: 'Tern', decision: 'emit' } as unknown as T & ProgramStop;
  Object.defineProperty(ev, 'agent', { enumerable: true, get: () => { reads += 1; return null; } });
  return { ev, agentReads: () => reads };
}

let dispose: (() => void) | null = null;

afterEach(() => {
  dispose?.();
  dispose = null;
  vi.clearAllMocks();
});

describe('workspace settle host — custom agent turn end', () => {
  it('a source program stop touches its workspace as a turn end and never reads agent', () => {
    dispose = registerWorkspaceSettle(() => null);
    const { ev, agentReads } = programStop({ seq: 1, ts: 1, workspaceId: 'ws-1', type: 'agent.lifecycle', ptyId: 'pty-1' });
    for (const fn of mocks.listeners) fn(ev as unknown as WmuxEvent);
    expect(mocks.noteLifecycle).toHaveBeenCalledWith('ws-1', 'agent.stop');
    expect(agentReads()).toBe(0);
  });
});
