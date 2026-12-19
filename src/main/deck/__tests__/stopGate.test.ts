import { describe, it, expect } from 'vitest';
import { isOutstandingWorkerPane } from '../stopGate';
import type { FleetSnapshotPane } from '../../../shared/workspaceMirror';

function pane(over: Partial<FleetSnapshotPane> = {}): FleetSnapshotPane {
  return {
    ptyId: 'pane-1',
    agentName: 'Claude Code',
    agentStatus: 'idle',
    isActivePane: false,
    ...over,
  };
}

// ── Hook-driven `running`: a worker counts the instant it starts ────────────
// A worker pane goes `running` on its UserPromptSubmit hook, before it has
// emitted a byte of output. Both gates read that status and nothing else — no
// activity stamp, no byte count, no settling delay — so a brain that delegates
// and immediately tries to stop is held on the worker it just started, not on
// whether that worker has produced enough output to look busy yet.
describe('a worker counts from its turn start, with no byte threshold', () => {
  const justStarted = pane({
    ptyId: 'pane-worker',
    // Freshly spawned: the roster has no name for it yet and it has written
    // nothing. `running` came from the hook, and it is the whole input.
    agentName: null,
    agentStatus: 'running',
    isAgent: true,
  });

  it('counts as outstanding for deck_complete_work too (the shared rule)', () => {
    expect(isOutstandingWorkerPane(justStarted)).toBe(true);
  });

  it('and the same pane at rest does not', () => {
    expect(isOutstandingWorkerPane({ ...justStarted, agentStatus: 'idle' })).toBe(false);
  });
});

describe('shell panes', () => {
  it('a running or waiting shell pane is not outstanding work', () => {
    expect(isOutstandingWorkerPane(pane({ agentName: null, agentStatus: 'running', isAgent: false }))).toBe(false);
    expect(isOutstandingWorkerPane(pane({ agentName: null, agentStatus: 'awaiting_input', isAgent: false }))).toBe(false);
  });

  it('treats a pane with no isAgent field as an agent (older renderer push)', () => {
    expect(isOutstandingWorkerPane(pane({ agentName: null, agentStatus: 'running' }))).toBe(true);
  });
});
