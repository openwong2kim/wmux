import { describe, it, expect } from 'vitest';
import {
  findActivePtyId,
  collectOwnedPtyIds,
  buildWorkspaceListEntries,
  buildFleetSnapshots,
  buildWorkspaceMirrorPayload,
  buildRoleBindings,
  buildPanePtys,
  buildPaneIds,
  buildPaneTags,
} from '../workspaceMirrorSnapshot';
import type { Workspace, Pane, Surface, AgentStatus } from '../../../shared/types';
import type { FleetSelectorState } from '../../stores/selectors/fleet';
import type { FleetSnapshotState } from '../workspaceMirrorSnapshot';

// ─── Fixtures (mirror fleet.test.ts) ─────────────────────────────────────────

function surface(id: string, ptyId: string, extra: Partial<Surface> = {}): Surface {
  return { id, ptyId, title: id, shell: 'pwsh', cwd: `C:\\repo\\${id}`, surfaceType: 'terminal', ...extra };
}
function leaf(id: string, surfaces: Surface[], activeSurfaceId?: string): Pane {
  return { id, type: 'leaf', surfaces, activeSurfaceId: activeSurfaceId ?? surfaces[0]?.id ?? '' };
}
function branch(id: string, children: Pane[]): Pane {
  return { id, type: 'branch', direction: 'horizontal', children };
}
function workspace(
  id: string,
  name: string,
  rootPane: Pane,
  activePaneId: string,
  metadata?: Workspace['metadata'],
): Workspace {
  return { id, name, rootPane, activePaneId, metadata };
}

const w1 = workspace(
  'ws-1', 'alpha',
  leaf('p1', [surface('s1', 'pty-1')]),
  'p1',
  { cwd: 'C:/repo/alpha', gitBranch: 'main', agentName: 'Claude Code', agentStatus: 'running' },
);
// ws-2: branch, active leaf p2a has two surfaces (must pick activeSurfaceId).
const w2 = workspace(
  'ws-2', 'beta',
  branch('b', [
    leaf('p2a', [surface('s2a-first', 'pty-2a-first'), surface('s2a', 'pty-2a')], 's2a'),
    leaf('p2b', [surface('s2b', 'pty-2b', { surfaceType: 'browser' })]),
  ]),
  'p2a',
  { agentName: 'Codex', agentStatus: 'running' },
);

const surfaceAgentStatus: Record<string, AgentStatus> = {
  'pty-1': 'awaiting_input',
  'pty-2b': 'complete',
};

function state(): FleetSelectorState {
  return {
    workspaces: [w1, w2],
    surfaceAgentStatus,
    surfaceActivity: {},
    surfaceAgent: {
      'pty-1': { name: 'Claude Code', status: 'awaiting_input' },
      'pty-2a': { name: 'Codex', status: 'running' },
    },
  };
}

describe('findActivePtyId / collectOwnedPtyIds', () => {
  it('resolves the active pane + active surface pty', () => {
    expect(findActivePtyId(w1.rootPane, w1.activePaneId)).toBe('pty-1');
    // p2a active surface is s2a → pty-2a (NOT surfaces[0]).
    expect(findActivePtyId(w2.rootPane, w2.activePaneId)).toBe('pty-2a');
  });
  it('collects every surface pty across the whole tree', () => {
    expect(collectOwnedPtyIds(w2)).toEqual(['pty-2a-first', 'pty-2a', 'pty-2b']);
  });

  it('includes STASHED panes, visible ones first (#977)', () => {
    // Main's resolvePtyIdForSignal uses this array as the membership test for a
    // hook's WMUX_PTY_ID. A stashed pane missing from it does not fail loudly —
    // the resolver falls through to the workspace's ACTIVE pane, and the
    // stashed agent's turn-end lands on whichever pane the user is looking at.
    const stashed = { ...w1, stashedPanes: [{
      pane: leaf('p1-stashed', [surface('s-stashed', 'pty-stashed')]) as Extract<Pane, { type: 'leaf' }>,
      stashedAt: 1,
    }] };
    expect(collectOwnedPtyIds(stashed)).toEqual(['pty-1', 'pty-stashed']);
    // Visible first, so the `ptyIds[0]` fallbacks around resolvePtyIdForSignal
    // still land on an on-screen pane.
    expect(collectOwnedPtyIds(stashed)[0]).toBe('pty-1');
    expect(buildWorkspaceListEntries([stashed])[0].ptyIds).toEqual(['pty-1', 'pty-stashed']);
  });
});

describe('buildWorkspaceListEntries', () => {
  it('produces the workspace.list-shaped entries with metadata nulls filled', () => {
    const entries = buildWorkspaceListEntries([w1, w2]);
    expect(entries[0]).toEqual({
      id: 'ws-1',
      name: 'alpha',
      metadata: {
        cwd: 'C:/repo/alpha',
        gitBranch: 'main',
        agentName: 'Claude Code',
        agentStatus: 'running',
        status: null,
        progress: null,
      },
      startupCwd: null,
      activePtyId: 'pty-1',
      ptyIds: ['pty-1'],
    });
    expect(entries[1].activePtyId).toBe('pty-2a');
    expect(entries[1].ptyIds).toEqual(['pty-2a-first', 'pty-2a', 'pty-2b']);
  });

  it('carries the folder the workspace was opened on (its profile\'s startupCwd), for the bots\' repository', () => {
    const opened = { ...w1, profile: { startupCwd: 'C:/repo/opened' } };
    expect(buildWorkspaceListEntries([opened])[0].startupCwd).toBe('C:/repo/opened');
    expect(buildWorkspaceListEntries([{ ...w1, profile: { startupCwd: '' } }])[0].startupCwd).toBeNull();
  });
});

describe('buildFleetSnapshots', () => {
  it('rolls selectFleetPanes into one snapshot per workspace with ts stamped', () => {
    const fleets = buildFleetSnapshots(state(), 7777);
    const byId = Object.fromEntries(fleets.map((f) => [f.workspaceId, f]));
    expect(Object.keys(byId).sort()).toEqual(['ws-1', 'ws-2']);
    expect(byId['ws-1'].ts).toBe(7777);
    // ws-1 single active pane: attention status awaiting_input wins over ws meta.
    expect(byId['ws-1'].panes[0]).toMatchObject({
      ptyId: 'pty-1',
      agentName: 'Claude Code', // active pane → agentName exposed
      agentStatus: 'awaiting_input',
      isActivePane: true,
    });
    // ws-2 background browser pane keeps its per-pty complete status; agentName
    // must NOT be borrowed from the workspace for a background pane → null.
    const bg = byId['ws-2'].panes.find((p) => p.ptyId === 'pty-2b');
    expect(bg).toMatchObject({ agentStatus: 'complete', agentName: null, isActivePane: false });
  });
});

// #1343 — remote agents reach Fleet View and the vitals chip, but never the
// deck. The mirror is the deck's view and the deck COMMANDS what it sees; a
// remote pane is drivable only through its own host's input API. The callers
// hand this builder the whole live store, so the exclusion has to be an
// explicit runtime strip, not a narrower type.
describe('buildFleetSnapshots — remote agents stay out of the deck mirror', () => {
  it('never emits an agent resolved from the attached remote host mirror', () => {
    const remote: Surface = {
      id: 'rs1', ptyId: '', title: 'rs1', shell: 'ssh', cwd: '/remote',
      surfaceType: 'remote-terminal', remoteHostId: 'host-1', remoteSessionId: 'rsession-9',
    };
    const ws = workspace('ws-r', 'remote-ws', leaf('pr', [remote], 'rs1'), 'pr');
    const fleets = buildFleetSnapshots({
      workspaces: [ws],
      surfaceAgentStatus: {},
      surfaceActivity: {},
      // The live store always carries this; the builder must drop it anyway.
      remoteWorkspaces: [{
        key: 'host-1:rw-1', hostId: 'host-1', hostLabel: 'office-mac',
        workspaceId: 'rw-1', name: 'proj',
        panes: [{ sessionId: 'rsession-9', agentName: 'Codex', agentStatus: 'awaiting_input' }],
      }],
    } as unknown as FleetSnapshotState, 7777);

    const rows = fleets.flatMap((f) => f.panes);
    expect(rows.some((r) => r.ptyId.startsWith('remote:'))).toBe(false);
    expect(rows.some((r) => r.agentName === 'Codex')).toBe(false);
    expect(rows.some((r) => r.agentStatus === 'awaiting_input')).toBe(false);
  });
});

describe('buildFleetSnapshots — single-surface byte-identical pin', () => {
  // Single-surface panes must serialize EXACTLY as the pre-surface-accuracy
  // build did (attention row when a status is retained, base row otherwise).
  it('emits one exact row per single-surface pane (attention + base)', () => {
    const ws = workspace(
      'ws-s', 'solo',
      branch('b', [
        leaf('pa', [surface('sa', 'pty-a')]), // no attention → base
        leaf('pb', [surface('sb', 'pty-b')]), // retained attention
      ]),
      'pa',
      { agentName: 'Claude Code', agentStatus: 'running' },
    );
    const st: FleetSelectorState = {
      workspaces: [ws],
      surfaceAgentStatus: { 'pty-b': 'waiting' },
      surfaceActivity: {},
      // #850: surfaceAgent gates workspace metadata inheritance for the active pane.
      surfaceAgent: { 'pty-a': { name: 'Claude Code', status: 'running' } },
      // #837: the workspace-level 'running' is no longer borrowed by the active
      // pane — running now comes from the pane's OWN per-pty stamp, which is
      // what the live path always writes (markSurfaceRunning on every 'running'
      // broadcast). Stamp pty-a so this pin keeps asserting the same row.
      surfaceActivityAt: { 'pty-a': 1_000 },
      agentClockMs: 1_000,
    };
    const [fleet] = buildFleetSnapshots(st, 42);
    expect(fleet).toEqual({
      workspaceId: 'ws-s',
      ts: 42,
      panes: [
        // active pane, no retained attention → base status (ws meta 'running').
        {
          ptyId: 'pty-a',
          agentName: 'Claude Code',
          agentStatus: 'running',
          isActivePane: true,
          cwd: 'C:\\repo\\sa',
          isAgent: true, // detected agent identity for this pty
        },
        // background pane, retained attention → its own status; agentName null.
        {
          ptyId: 'pty-b',
          agentName: null,
          agentStatus: 'waiting',
          isActivePane: false,
          cwd: 'C:\\repo\\sb',
          // A retained attention status is agent evidence in its own right:
          // only an agent lifecycle broadcast produces one.
          isAgent: true,
        },
      ],
    });
  });
});

describe('buildFleetSnapshots — isAgent (shell vs agent)', () => {
  // The deck's Stop / completion gates cannot read `agentName` for this: it is
  // exposed for the ACTIVE pane only, so a background worker and the operator's
  // own shell both report null. `isAgent` is the per-pty answer.
  const ws = workspace(
    'ws-m', 'mixed',
    branch('b', [
      leaf('p-agent', [surface('s-agent', 'pty-agent')]),
      leaf('p-shell', [surface('s-shell', 'pty-shell')]),
      leaf('p-ask', [surface('s-ask', 'pty-ask')]),
      leaf('p-role', [surface('s-role', 'pty-role')]),
      leaf('p-resume', [surface('s-resume', 'pty-resume')]),
      leaf('p-new', [surface('s-new', 'pty-new')]),
    ]),
    'p-shell', // the human's shell is the ACTIVE pane, the agent is background
  );

  function mixedState(): FleetSnapshotState {
    return {
      workspaces: [ws],
      surfaceAgentStatus: { 'pty-agent': 'awaiting_input' },
      surfaceActivity: {},
      surfaceAgent: { 'pty-agent': { name: 'Claude Code', status: 'awaiting_input' } },
      // Every pane looks busy off byte activity alone — the status can't tell
      // an agent from a shell, which is the whole point of the flag.
      surfaceActivityAt: {
        'pty-shell': 1_000, 'pty-agent': 1_000, 'pty-role': 1_000,
        'pty-resume': 1_000, 'pty-new': 1_000,
      },
      agentClockMs: 1_000,
      // #1168 — a transcript-derived question is agent evidence of its own.
      surfacePendingQuestion: { 'pty-ask': 'Proceed?' },
      // A fan-out lane is an agent by construction (paneRole is pane-keyed).
      paneRole: { 'p-role': 'builder' },
      // The daemon knows an agent SESSION here even though nothing re-detected
      // it — the daemon-restart case that must never read as a shell.
      resumeBindingByPtyId: { 'pty-resume': { agent: 'claude', cwd: '/repo' } as never },
      // OSC 133: an interactive shell owns this pty and nothing ever attributed
      // an agent to it.
      commandRunningByPtyId: { 'pty-shell': true },
    };
  }

  it('marks every kind of agent evidence, and only a proven shell as false', () => {
    const [fleet] = buildFleetSnapshots(mixedState(), 1);
    const by = Object.fromEntries(fleet.panes.map((p) => [p.ptyId, p]));
    expect(by['pty-agent']).toMatchObject({ agentName: null, isAgent: true });
    expect(by['pty-ask']).toMatchObject({ isAgent: true });
    expect(by['pty-role']).toMatchObject({ isAgent: true });
    expect(by['pty-resume']).toMatchObject({ isAgent: true });
    expect(by['pty-shell']).toMatchObject({ agentStatus: 'running', isAgent: false });
  });

  // The detection window: a pane wmux knows nothing about yet must be UNKNOWN,
  // never "shell" — the gates read undefined as "assume agent", so a freshly
  // spawned worker is held even before its detector matches.
  it('omits isAgent entirely for a pane with no evidence either way', () => {
    const [fleet] = buildFleetSnapshots(mixedState(), 1);
    const fresh = fleet.panes.find((p) => p.ptyId === 'pty-new');
    expect(fresh?.agentStatus).toBe('running');
    expect(fresh && 'isAgent' in fresh).toBe(false);
  });

  it('counts a nameless surfaceAgent entry as an agent', () => {
    const st = mixedState();
    st.surfaceAgent = { ...st.surfaceAgent, 'pty-new': { name: '', status: 'running' } };
    const [fleet] = buildFleetSnapshots(st, 1);
    expect(fleet.panes.find((p) => p.ptyId === 'pty-new')).toMatchObject({ isAgent: true });
  });

  it('never stamps isAgent on a row with no pty', () => {
    const empty = workspace('ws-e', 'empty', leaf('p-e', [surface('s-e', '')]), 'p-e');
    const [fleet] = buildFleetSnapshots(
      { workspaces: [empty], surfaceAgentStatus: {}, surfaceActivity: {} },
      1,
    );
    expect(fleet.panes[0] && 'isAgent' in fleet.panes[0]).toBe(false);
  });
});

describe('buildFleetSnapshots — surface-accurate multi-surface panes', () => {
  // The active pane p2a has two surfaces; the BACKGROUND surface (pty-2a-first)
  // is awaiting_input while the ACTIVE surface (pty-2a) is merely running. The
  // UI rollup would pin awaiting_input onto the active surface's pty (wrong
  // terminal for actuation); the mirror must not.
  function multiState(): FleetSelectorState {
    return {
      workspaces: [w2],
      surfaceAgentStatus: { 'pty-2a-first': 'awaiting_input' },
      surfaceActivity: {},
      // #850: surfaceAgent gates workspace metadata inheritance for the active pane.
      surfaceAgent: { 'pty-2a': { name: 'Codex', status: 'running' } },
      // #837: the active surface's 'running' is its OWN per-pty stamp now, not
      // the borrowed workspace slot. Same base status, sourced the way the live
      // path sources it.
      surfaceActivityAt: { 'pty-2a': 1_000 },
      agentClockMs: 1_000,
    };
  }

  it('attributes the background-tab attention to THAT surface, never the active one', () => {
    const [fleet] = buildFleetSnapshots(multiState(), 100);
    const bg = fleet.panes.find((p) => p.ptyId === 'pty-2a-first');
    expect(bg).toEqual({
      ptyId: 'pty-2a-first',
      agentName: null, // background surface of the active pane → no agentName
      agentStatus: 'awaiting_input',
      isActivePane: false, // not the active SURFACE
      cwd: 'C:\\repo\\s2a-first',
      isAgent: true, // awaiting_input is agent evidence, even with no name
    });
    // The active surface still gets its own row, carrying the non-attention
    // (base) status — NOT the background tab's awaiting_input.
    const active = fleet.panes.find((p) => p.ptyId === 'pty-2a');
    expect(active).toMatchObject({
      ptyId: 'pty-2a',
      agentStatus: 'running',
      isActivePane: true,
      agentName: 'Codex',
    });
    // No row anywhere attributes awaiting_input to the active surface's pty.
    expect(
      fleet.panes.some((p) => p.ptyId === 'pty-2a' && p.agentStatus === 'awaiting_input'),
    ).toBe(false);
  });

  it('emits a distinct row per surface that holds its own attention status', () => {
    const st: FleetSelectorState = {
      workspaces: [w2],
      surfaceAgentStatus: { 'pty-2a-first': 'awaiting_input', 'pty-2a': 'complete' },
      surfaceActivity: {},
    };
    const [fleet] = buildFleetSnapshots(st, 1);
    const p2a = fleet.panes.filter((p) => p.ptyId === 'pty-2a-first' || p.ptyId === 'pty-2a');
    expect(p2a.map((p) => [p.ptyId, p.agentStatus, p.isActivePane])).toEqual([
      ['pty-2a-first', 'awaiting_input', false],
      ['pty-2a', 'complete', true], // active surface carries its OWN attention
    ]);
  });
});

describe('buildWorkspaceMirrorPayload', () => {
  it('stamps entries + fleets with one injected clock value', () => {
    const payload = buildWorkspaceMirrorPayload(state(), () => 5555);
    expect(payload.ts).toBe(5555);
    expect(payload.entries).toHaveLength(2);
    expect(payload.fleets.every((f) => f.ts === 5555)).toBe(true);
  });

  it('carries sessionRestored, false unless the store says a saved session came back', () => {
    expect(buildWorkspaceMirrorPayload(state(), () => 1).sessionRestored).toBe(false);
    expect(
      buildWorkspaceMirrorPayload({ ...state(), sessionRestored: true }, () => 1).sessionRestored,
    ).toBe(true);
  });

  it('carries sessionLoadSettled, false until the startup load finished', () => {
    expect(buildWorkspaceMirrorPayload(state(), () => 1).sessionLoadSettled).toBe(false);
    expect(buildWorkspaceMirrorPayload({ ...state(), sessionLoadSettled: true }, () => 1).sessionLoadSettled).toBe(true);
  });

  it('carries the viewed workspace and its active pane, following a switch', () => {
    expect(buildWorkspaceMirrorPayload({ ...state(), activeWorkspaceId: 'ws-1' }, () => 1).viewed)
      .toMatchObject({ workspaceId: 'ws-1', paneId: 'p1' });
    expect(buildWorkspaceMirrorPayload({ ...state(), activeWorkspaceId: 'ws-2' }, () => 1).viewed)
      .toMatchObject({ workspaceId: 'ws-2', paneId: 'p2a', cwd: 'C:\\repo\\s2a' });
  });

  it('carries the workspace the Bots worker panel shows, only while Bots is the page', () => {
    const panel = { workspaceId: 'ws-2', conversationId: 'bot:x' };
    expect(buildWorkspaceMirrorPayload({ ...state(), activeWorkspaceId: 'ws-1', appRoute: 'bots', botsWorkerPanel: panel }, () => 1).panelWorkspaceId).toBe('ws-2');
    expect(buildWorkspaceMirrorPayload({ ...state(), activeWorkspaceId: 'ws-1', appRoute: 'workspaces', botsWorkerPanel: panel }, () => 1)).not.toHaveProperty('panelWorkspaceId');
    expect(buildWorkspaceMirrorPayload({ ...state(), appRoute: 'bots', botsWorkerPanel: null }, () => 1)).not.toHaveProperty('panelWorkspaceId');
  });

  it("carries the active surface's own cwd and branch, not the workspace's", () => {
    // Two panes in one workspace: the workspace metadata holds the OTHER
    // pane's values (the last reporter); the pointer must not.
    const ws = workspace(
      'ws-m', 'mixed',
      branch('b', [
        leaf('p-viewed', [surface('s-viewed', 'pty-viewed', { cwd: '/repo/viewed' })]),
        leaf('p-other', [surface('s-other', 'pty-other')]),
      ]),
      'p-viewed',
      { cwd: '/repo/other', gitBranch: 'other-branch' },
    );
    const st = {
      ...state(),
      workspaces: [ws],
      activeWorkspaceId: 'ws-m',
      surfaceGitBranch: { 'pty-viewed': 'feat/viewed', 'pty-other': 'other-branch' },
    };
    expect(buildWorkspaceMirrorPayload(st, () => 1).viewed).toEqual({
      workspaceId: 'ws-m', paneId: 'p-viewed', cwd: '/repo/viewed', branch: 'feat/viewed',
    });
    // A branch the viewed pane never reported is omitted, not borrowed.
    expect(buildWorkspaceMirrorPayload({ ...st, surfaceGitBranch: { 'pty-other': 'other-branch' } }, () => 1).viewed)
      .toEqual({ workspaceId: 'ws-m', paneId: 'p-viewed', cwd: '/repo/viewed' });
  });

  it('omits viewed when no known workspace is active', () => {
    expect(buildWorkspaceMirrorPayload(state(), () => 1).viewed).toBeUndefined();
    expect(buildWorkspaceMirrorPayload({ ...state(), activeWorkspaceId: 'ws-gone' }, () => 1).viewed).toBeUndefined();
  });
});

// ─── Workspace-OWNED walks (#977 review) ─────────────────────────────────────
//
// Both P1s from the three-way review had the same shape: selectFleetPanes and
// collectOwnedPtyIds went workspace-wide with the stash feature, but these two
// builders kept walking the visible tree. These tests reproduce each bypass
// against the OLD behavior, so a future visible-only regression fails loudly.

function stashedWorkspace(): Workspace {
  const w = workspace(
    'ws-s', 'stashy',
    leaf('p-vis', [surface('s-vis', 'pty-vis')]),
    'p-vis',
  );
  return {
    ...w,
    stashedPanes: [{
      pane: leaf('p-st', [surface('s-st', 'pty-st')]) as Extract<Pane, { type: 'leaf' }>,
      stashedAt: 1,
    }],
  };
}

describe('buildRoleBindings — stashed panes (#977)', () => {
  it("maps a stashed pane's pty, so the mirror can never answer 'unbound' for it", () => {
    const st = {
      workspaces: [stashedWorkspace()],
      surfaceAgentStatus: {},
      surfaceActivity: {},
      surfaceAgent: {},
      paneRole: { 'p-st': 'builder', 'p-vis': 'builder' },
      orchestratorRoleBindings: { builder: { agent: 'claude', model: 'sonnet' } },
    };
    const bindings = buildRoleBindings(st);
    // The visible pane was always mapped; the stashed one is the regression.
    // Ownership (collectOwnedPtyIds) lists pty-st, and resolveRoleBindingForPty
    // treats absence as authoritative exactly when ownership knows the pty — so
    // leaving it out let input.send skip the enforced model while stashed.
    expect(Object.keys(bindings).sort()).toEqual(['pty-st', 'pty-vis']);
  });
});

describe('buildPanePtys — per-pane Chrome profiles', () => {
  it('maps every surface pty to its pane, stashed panes included, and rides the payload', () => {
    expect(buildPanePtys([w2, stashedWorkspace()])).toEqual({
      'pty-2a-first': 'p2a',
      'pty-2a': 'p2a',
      'pty-2b': 'p2b',
      'pty-vis': 'p-vis',
      // A stashed pane missing here would read as gone and lose its binding.
      'pty-st': 'p-st',
    });
    // An unspawned surface (empty ptyId) is no key at all.
    expect(buildPanePtys([workspace('ws-e', 'e', leaf('p-e', [surface('s-e', '')]), 'p-e')])).toEqual({});
    expect(buildWorkspaceMirrorPayload(state(), () => 1).panePtys).toEqual(buildPanePtys([w1, w2]));
  });

  it('paneIds lists every pane, PTY-less and stashed ones included', () => {
    const ptyLess = workspace('ws-e', 'e', leaf('p-e', [surface('s-e', '')]), 'p-e');
    expect(buildPaneIds([w2, stashedWorkspace(), ptyLess])).toEqual(['p2a', 'p2b', 'p-vis', 'p-st', 'p-e']);
    expect(buildWorkspaceMirrorPayload(state(), () => 1).paneIds).toEqual(['p1', 'p2a', 'p2b']);
  });

  it('paneTags gives every pane, stashed ones included, its auto tag from the ordinals', () => {
    const st = stashedWorkspace();
    const numbered: Workspace = {
      ...st,
      wsOrdinal: 3,
      rootPane: { ...(st.rootPane as Extract<Pane, { type: 'leaf' }>), ordinal: 1 },
      stashedPanes: st.stashedPanes?.map((e) => ({ ...e, pane: { ...e.pane, ordinal: 2 } })),
    };
    expect(buildPaneTags([numbered])).toEqual({ 'p-vis': '#w3-1', 'p-st': '#w3-2' });
    expect(Object.keys(buildWorkspaceMirrorPayload(state(), () => 1).paneTags ?? {})).toEqual(['p1', 'p2a', 'p2b']);
  });
});

describe('buildFleetSnapshots — stashed panes (#977)', () => {
  it('keeps a running stashed worker in the snapshot the deck gates read', () => {
    const st: FleetSelectorState = {
      workspaces: [stashedWorkspace()],
      surfaceAgentStatus: { 'pty-st': 'running' as AgentStatus },
      surfaceActivity: {},
      surfaceAgent: { 'pty-st': { name: 'Claude Code', status: 'running' } },
    };
    const snaps = buildFleetSnapshots(st, 1);
    const ptys = snaps.flatMap((f) => f.panes.map((p) => p.ptyId));
    // Dropping this row told DeckHeartbeat / deck.completeWork the workspace
    // was quiescent while a stashed agent was still mid-task.
    expect(ptys).toContain('pty-st');
    expect(
      snaps.flatMap((f) => f.panes).find((p) => p.ptyId === 'pty-st')?.agentStatus,
    ).toBe('running');
  });
});

// ─── #1168 — a pane blocked on a question must reach the mirror too ───────────
//
// The deck heartbeat and the completion gate read this payload. A stop that
// asks a question writes `complete` AND the question in one broadcast, so
// before this the row said `complete` and the gate could finish over an agent
// that was waiting on an answer.
describe('buildFleetSnapshots — pending question (#1168)', () => {
  const ws = workspace('ws-1', 'alpha', leaf('p1', [surface('s1', 'pty-1')]), 'p1');

  it('reports awaiting_input for a question the stop delivered alongside complete', () => {
    const st = {
      workspaces: [ws],
      surfaceAgentStatus: { 'pty-1': 'complete' as AgentStatus },
      surfaceActivity: {},
      surfacePendingQuestion: { 'pty-1': 'Which branch should I target?' },
    } satisfies FleetSelectorState;
    const [fleet] = buildFleetSnapshots(st, 42);
    expect(fleet.panes).toHaveLength(1);
    expect(fleet.panes[0]).toMatchObject({ ptyId: 'pty-1', agentStatus: 'awaiting_input' });
  });

  it('reports a question that outlived its retained status', () => {
    // Focusing the pane clears `surfaceAgentStatus`; nothing clears the
    // question. The pane is still blocked, so the row still has to say so.
    const st = {
      workspaces: [ws],
      surfaceAgentStatus: {},
      surfaceActivity: {},
      surfacePendingQuestion: { 'pty-1': 'Which branch should I target?' },
    } satisfies FleetSelectorState;
    const [fleet] = buildFleetSnapshots(st, 42);
    expect(fleet.panes[0]).toMatchObject({ ptyId: 'pty-1', agentStatus: 'awaiting_input' });
  });

  it('leaves the base derivation alone when there is no question', () => {
    const st = {
      workspaces: [ws],
      surfaceAgentStatus: { 'pty-1': 'complete' as AgentStatus },
      surfaceActivity: {},
      surfacePendingQuestion: { 'pty-1': '   ' },
    } satisfies FleetSelectorState;
    const [fleet] = buildFleetSnapshots(st, 42);
    expect(fleet.panes[0]).toMatchObject({ ptyId: 'pty-1', agentStatus: 'complete' });
  });
});

describe('buildFleetSnapshots — open dialog outlives the focus clear (#1509)', () => {
  // Focusing a pane deletes its `surfaceAgentStatus` entry (the unread cue).
  // The dialog is still open, and the pane's own lifecycle status says so. The
  // deck's heartbeat and completion gate read this mirror: dropping the row
  // would tell them a workspace blocked on an approval is quiescent.
  it('keeps the blocked pane after focus moved to a new split', () => {
    const ws = workspace(
      'ws-1', 'alpha',
      branch('b', [leaf('pA', [surface('sA', 'pty-a')]), leaf('pB', [surface('sB', 'pty-b')])]),
      'pB',
      { agentName: 'Claude Code', agentStatus: 'running' },
    );
    const st: FleetSelectorState = {
      workspaces: [ws],
      surfaceAgentStatus: {},
      surfaceActivity: {},
      surfaceAgent: { 'pty-a': { name: 'Claude Code', status: 'awaiting_input' } },
    };
    const [fleet] = buildFleetSnapshots(st, 7);
    expect(fleet.panes.find((p) => p.ptyId === 'pty-a')).toMatchObject({ agentStatus: 'awaiting_input' });
    expect(fleet.panes.find((p) => p.ptyId === 'pty-b')?.agentStatus).not.toBe('awaiting_input');
  });

  it('attributes a background tab\'s open dialog to THAT tab, not the active one', () => {
    const st: FleetSelectorState = {
      workspaces: [w2],
      surfaceAgentStatus: {},
      surfaceActivity: {},
      surfaceAgent: {
        'pty-2a-first': { name: 'Codex', status: 'awaiting_input' },
        'pty-2a': { name: 'Codex', status: 'running' },
      },
      surfaceActivityAt: { 'pty-2a': 1_000 },
      agentClockMs: 1_000,
    };
    const [fleet] = buildFleetSnapshots(st, 7);
    expect(fleet.panes.find((p) => p.ptyId === 'pty-2a-first')).toMatchObject({ agentStatus: 'awaiting_input' });
    expect(fleet.panes.find((p) => p.ptyId === 'pty-2a')).toMatchObject({ agentStatus: 'running', isActivePane: true });
  });
});
