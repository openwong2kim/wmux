import { describe, it, expect, afterEach } from 'vitest';
import {
  getMoveRefusal,
  getSurfaceOwnRefusal,
  type MoveRefusalState,
} from '../moveSurfaceRefusal';
import { MAX_PANES_PER_WORKSPACE } from '../paneLimits';
import type { PaneBranch, PaneLeaf, Surface, Workspace } from '../../../../shared/types';
import type { A2aLinkOfferRecordV1, A2aLinkRecordV1 } from '../../../../shared/a2aRemote';
import type { PanePolicy } from '../../../../shared/browserPolicy';
import { markChatV2Covering } from '../../../components/ChatV2/coverage';
import { formatShadowWorkspaceId } from '../../../../shared/pcRail';

// Pure refusal rules for moveSurface (#3547, v1 table minus held-browser).
// Each test builds the smallest state that trips exactly one rule.

function sf(id: string, surfaceType?: Surface['surfaceType'], extra: Partial<Surface> = {}): Surface {
  return { id, ptyId: `pty-${id}`, title: '', shell: '', cwd: '', ...(surfaceType ? { surfaceType } : {}), ...extra };
}

function leaf(id: string, surfaces: Surface[]): PaneLeaf {
  return { id, type: 'leaf', surfaces, activeSurfaceId: surfaces[0]?.id ?? '' };
}

function branch(id: string, children: PaneLeaf[]): PaneBranch {
  return { id, type: 'branch', direction: 'horizontal', children, sizes: children.map(() => 100 / children.length) };
}

/** ws1: A = [t1, t2, b1] | B = [t3]; ws2: C = [t4]. */
function baseState(): MoveRefusalState {
  const ws1: Workspace = {
    id: 'ws1',
    name: 'one',
    rootPane: branch('root', [
      leaf('A', [sf('t1'), sf('t2'), sf('b1', 'browser')]),
      leaf('B', [sf('t3')]),
    ]),
    activePaneId: 'A',
    nextPaneOrdinal: 3,
  };
  const ws2: Workspace = {
    id: 'ws2',
    name: 'two',
    rootPane: leaf('C', [sf('t4')]),
    activePaneId: 'C',
  };
  return {
    workspaces: [ws1, ws2],
    readOnly: false,
    paneGate: 'ready',
    surfaceAgent: {},
    a2aRemote: { links: [], offers: [] },
  };
}

function link(paneId: string, state: A2aLinkRecordV1['state'] = 'active'): A2aLinkRecordV1 {
  return {
    v: 1, linkId: 'l1', version: 1, state,
    local: { kind: 'pane', workspaceId: 'ws1', paneId },
    remote: { hostId: 'h', kind: 'pane', workspaceId: 'rws', paneId: 'rp' },
    allow: { outbound: true, inbound: true },
    createdAt: '', updatedAt: '', proposer: 'local',
  };
}

function offer(paneId: string, state: A2aLinkOfferRecordV1['state'] = 'open', side: 'out' | 'in' = 'out'): A2aLinkOfferRecordV1 {
  return {
    v: 1, offerId: 'o1', side, hostId: 'h',
    end: { kind: 'pane', workspaceId: 'ws1', workspaceName: 'one', paneId },
    allow: { outbound: true, inbound: true }, state,
    createdAt: '', updatedAt: '', expiresAt: '',
  };
}

function policy(paneId: string, prot = true, hosts: PanePolicy['hosts'] = { mode: 'allowlist', allow: ['a.com'], block: [] }): PanePolicy {
  return { workspaceId: 'ws1', paneId, profileId: 'p1', protected: prot, hosts };
}

const toB = { kind: 'pane', paneId: 'B', strip: 'terminal' } as const;
const splitB = { kind: 'split', paneId: 'B', edge: 'right' } as const;

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

describe('getMoveRefusal', () => {
  it('allows a plain terminal move into another pane', () => {
    expect(getMoveRefusal(baseState(), 'ws1', 't1', toB)).toBeNull();
  });

  it('read-only: a mirror refuses everything', () => {
    const s = { ...baseState(), readOnly: true };
    expect(getMoveRefusal(s, 'ws1', 't1', toB)).toBe('read-only');
  });

  it('read-only: a shadow (PC-rail) workspace refuses', () => {
    const s = baseState();
    const id = formatShadowWorkspaceId('pc1', 'rws')!;
    expect(id).toBeTruthy();
    s.workspaces[0] = { ...s.workspaces[0], id };
    expect(getMoveRefusal(s, id, 't1', toB)).toBe('read-only');
  });

  it('not-ready: refuses until the pane gate opens', () => {
    const s = { ...baseState(), paneGate: 'pending' as const };
    expect(getMoveRefusal(s, 'ws1', 't1', toB)).toBe('not-ready');
  });

  it('not-found: unknown workspace, surface or target pane', () => {
    const s = baseState();
    expect(getMoveRefusal(s, 'nope', 't1', toB)).toBe('not-found');
    expect(getMoveRefusal(s, 'ws1', 'nope', toB)).toBe('not-found');
    expect(getMoveRefusal(s, 'ws1', 't1', { kind: 'pane', paneId: 'nope', strip: 'terminal' })).toBe('not-found');
  });

  it.each(['editor', 'diff', 'git', 'review', 'preview', 'placeholder', 'remote-terminal'] as const)(
    'surface-type: %s does not move',
    (type) => {
      const s = baseState();
      (s.workspaces[0].rootPane as PaneBranch).children[0] = leaf('A', [sf('t1'), sf('x', type)]);
      expect(getMoveRefusal(s, 'ws1', 'x', { kind: 'pane', paneId: 'B', strip: 'work' })).toBe('surface-type');
    },
  );

  it('surface-type: a board moves (stashable)', () => {
    const s = baseState();
    (s.workspaces[0].rootPane as PaneBranch).children[0] = leaf('A', [sf('t1'), sf('x', 'board')]);
    expect(getMoveRefusal(s, 'ws1', 'x', { kind: 'pane', paneId: 'B', strip: 'work' })).toBeNull();
  });

  it('agent: a tab hosting an agent is refused for a tab-strip move', () => {
    const s = { ...baseState(), surfaceAgent: { 'pty-t1': { name: 'claude' } } };
    expect(getMoveRefusal(s, 'ws1', 't1', toB)).toBe('agent');
    expect(getMoveRefusal(s, 'ws1', 't1', { kind: 'split', paneId: 'A', edge: 'right' })).toBe('agent');
  });

  it('agent: the whole-pane shortcut (single-tab source onto another pane edge) is allowed', () => {
    const s = { ...baseState(), surfaceAgent: { 'pty-t3': { name: 'claude' } } };
    expect(getMoveRefusal(s, 'ws1', 't3', { kind: 'split', paneId: 'A', edge: 'left' })).toBeNull();
    // ...but not into a tab strip: that changes the agent's pane identity.
    expect(getMoveRefusal(s, 'ws1', 't3', { kind: 'pane', paneId: 'A', strip: 'terminal' })).toBe('agent');
  });

  it('chat: a tab in chat view is refused', () => {
    const s = baseState();
    (s.workspaces[0].rootPane as PaneBranch).children[0] = leaf('A', [sf('t1', undefined, { viewMode: 'chat' }), sf('t2')]);
    expect(getMoveRefusal(s, 'ws1', 't1', toB)).toBe('chat');
  });

  it('chat: a tab covered by chat-v2 is refused', () => {
    cleanups.push(markChatV2Covering('pty-t1'));
    expect(getMoveRefusal(baseState(), 'ws1', 't1', toB)).toBe('chat');
  });

  it('chat: another tab of the source pane in chat view refuses (chat-v2 owns the pane)', () => {
    const s = baseState();
    (s.workspaces[0].rootPane as PaneBranch).children[0] = leaf('A', [sf('t1'), sf('t2', undefined, { viewMode: 'chat' })]);
    expect(getMoveRefusal(s, 'ws1', 't1', toB)).toBe('chat');
    expect(getMoveRefusal(s, 'ws1', 't1', { kind: 'split', paneId: 'A', edge: 'right' })).toBe('chat');
  });

  it('chat: another tab of the source pane covered by chat-v2 refuses', () => {
    cleanups.push(markChatV2Covering('pty-t2'));
    expect(getMoveRefusal(baseState(), 'ws1', 't1', toB)).toBe('chat');
  });

  it('chat: the whole-pane shortcut stays exempt', () => {
    const s = baseState();
    (s.workspaces[0].rootPane as PaneBranch).children[1] = leaf('B', [sf('t3', undefined, { viewMode: 'chat' })]);
    expect(getMoveRefusal(s, 'ws1', 't3', { kind: 'split', paneId: 'A', edge: 'left' })).toBeNull();
  });

  it('same-pane reorder: agent, chat, remote-shared and policy rules do not apply', () => {
    const reorder = { kind: 'pane', paneId: 'A', strip: 'terminal' } as const;
    const agent = { ...baseState(), surfaceAgent: { 'pty-t1': { name: 'claude' } } };
    expect(getMoveRefusal(agent, 'ws1', 't1', reorder)).toBeNull();
    const chat = baseState();
    (chat.workspaces[0].rootPane as PaneBranch).children[0] = leaf('A', [sf('t1', undefined, { viewMode: 'chat' }), sf('t2')]);
    expect(getMoveRefusal(chat, 'ws1', 't1', reorder)).toBeNull();
    const shared = { ...baseState(), a2aRemote: { links: [link('A')], offers: [] } };
    expect(getMoveRefusal(shared, 'ws1', 't1', reorder)).toBeNull();
    expect(getMoveRefusal(baseState(), 'ws1', 't1', reorder, { policies: { A: policy('A') } })).toBeNull();
    expect(getMoveRefusal(baseState(), 'ws1', 't1', reorder, { policies: {} })).toBeNull();
  });

  it('remote-shared: a live remote link on the source pane refuses', () => {
    const s = { ...baseState(), a2aRemote: { links: [link('A')], offers: [] } };
    expect(getMoveRefusal(s, 'ws1', 't1', toB)).toBe('remote-shared');
  });

  it('remote-shared: an open outgoing share offer on the source pane refuses', () => {
    const s = { ...baseState(), a2aRemote: { links: [], offers: [offer('A')] } };
    expect(getMoveRefusal(s, 'ws1', 't1', toB)).toBe('remote-shared');
  });

  it('remote-shared: ended links/offers, incoming offers and other panes do not refuse', () => {
    const s = {
      ...baseState(),
      a2aRemote: {
        links: [link('A', 'revoked'), link('A', 'broken'), link('B')],
        offers: [offer('A', 'withdrawn'), offer('A', 'open', 'in')],
      },
    };
    expect(getMoveRefusal(s, 'ws1', 't1', toB)).toBeNull();
  });

  it('policy-locked: a protected source moving to an unprotected pane refuses', () => {
    expect(getMoveRefusal(baseState(), 'ws1', 'b1', { kind: 'pane', paneId: 'B', strip: 'work' }, {
      policies: { A: policy('A'), B: null },
    })).toBe('policy-locked');
  });

  it('policy-locked: a split always refuses a protected source (the new pane has no policy)', () => {
    expect(getMoveRefusal(baseState(), 'ws1', 'b1', { kind: 'split', paneId: 'A', edge: 'right' }, {
      policies: { A: policy('A') },
    })).toBe('policy-locked');
  });

  it('policy-locked: the same policy on both sides allows the move', () => {
    expect(getMoveRefusal(baseState(), 'ws1', 'b1', { kind: 'pane', paneId: 'B', strip: 'work' }, {
      policies: { A: policy('A'), B: policy('B') },
    })).toBeNull();
    expect(getMoveRefusal(baseState(), 'ws1', 'b1', { kind: 'pane', paneId: 'B', strip: 'work' }, {
      policies: { A: policy('A'), B: policy('B', true, { mode: 'allowlist', allow: ['other.com'], block: [] }) },
    })).toBe('policy-locked');
  });

  it('policy-locked: skipped when no policies are supplied, and an unprotected source passes', () => {
    expect(getMoveRefusal(baseState(), 'ws1', 'b1', { kind: 'pane', paneId: 'B', strip: 'work' })).toBeNull();
    expect(getMoveRefusal(baseState(), 'ws1', 'b1', { kind: 'pane', paneId: 'B', strip: 'work' }, {
      policies: { A: policy('A', false), B: null },
    })).toBeNull();
  });

  it('not-ready: policies supplied without the source pane (it changed after the fetch)', () => {
    expect(getMoveRefusal(baseState(), 'ws1', 't1', { kind: 'split', paneId: 'A', edge: 'right' }, {
      policies: { B: null },
    })).toBe('not-ready');
    expect(getSurfaceOwnRefusal(baseState(), 'ws1', 't1', { policies: {} })).toBe('not-ready');
  });

  it('not-ready: policies supplied without the destination pane', () => {
    expect(getMoveRefusal(baseState(), 'ws1', 't1', toB, { policies: { A: null } })).toBe('not-ready');
    // A split has no destination policy to read.
    expect(getMoveRefusal(baseState(), 'ws1', 't1', { kind: 'split', paneId: 'A', edge: 'right' }, {
      policies: { A: null },
    })).toBeNull();
  });

  it('stashed: a source or target pane in the stash refuses', () => {
    const s = baseState();
    s.workspaces[0].stashedPanes = [{ stashedAt: 0, pane: leaf('S', [sf('t9'), sf('t8')]) }];
    expect(getMoveRefusal(s, 'ws1', 't9', toB)).toBe('stashed');
    expect(getMoveRefusal(s, 'ws1', 't1', { kind: 'pane', paneId: 'S', strip: 'terminal' })).toBe('stashed');
    expect(getMoveRefusal(s, 'ws1', 't1', { kind: 'split', paneId: 'S', edge: 'right' })).toBe('stashed');
  });

  it('strip-mismatch: a terminal onto a work strip and the reverse', () => {
    const s = baseState();
    expect(getMoveRefusal(s, 'ws1', 't1', { kind: 'pane', paneId: 'B', strip: 'work' })).toBe('strip-mismatch');
    expect(getMoveRefusal(s, 'ws1', 'b1', { kind: 'pane', paneId: 'B', strip: 'terminal' })).toBe('strip-mismatch');
  });

  it('cross-workspace: the target pane lives in another workspace', () => {
    const s = baseState();
    expect(getMoveRefusal(s, 'ws1', 't1', { kind: 'pane', paneId: 'C', strip: 'terminal' })).toBe('cross-workspace');
    expect(getMoveRefusal(s, 'ws1', 't1', { kind: 'split', paneId: 'C', edge: 'right' })).toBe('cross-workspace');
  });

  it('pane-cap: a split at the cap refuses (stashed panes count)', () => {
    const s = baseState();
    const extra = Array.from({ length: MAX_PANES_PER_WORKSPACE - 3 }, (_, i) => ({ stashedAt: 0, pane: leaf(`S${i}`, [sf(`s${i}`)]) }));
    s.workspaces[0].stashedPanes = extra; // 2 visible + 17 stashed = 19
    expect(getMoveRefusal(s, 'ws1', 't1', { kind: 'split', paneId: 'A', edge: 'right' })).toBeNull();
    s.workspaces[0].stashedPanes = [...extra, { stashedAt: 0, pane: leaf('SX', [sf('sx')]) }];
    expect(getMoveRefusal(s, 'ws1', 't1', { kind: 'split', paneId: 'A', edge: 'right' })).toBe('pane-cap');
    // The whole-pane shortcut creates no pane, so the cap does not apply.
    expect(getMoveRefusal(s, 'ws1', 't3', { kind: 'split', paneId: 'A', edge: 'right' })).toBeNull();
  });

  it('no-op: same strip position, or a single-tab pane split against itself', () => {
    const s = baseState();
    // t2 is terminal #1 in A; moving it to index 1 lands where it is.
    expect(getMoveRefusal(s, 'ws1', 't2', { kind: 'pane', paneId: 'A', strip: 'terminal', index: 1 })).toBe('no-op');
    // Appending the last terminal of A to A's terminal strip.
    expect(getMoveRefusal(s, 'ws1', 't2', { kind: 'pane', paneId: 'A', strip: 'terminal' })).toBe('no-op');
    expect(getMoveRefusal(s, 'ws1', 'b1', { kind: 'pane', paneId: 'A', strip: 'work' })).toBe('no-op');
    expect(getMoveRefusal(s, 'ws1', 't3', { kind: 'split', paneId: 'B', edge: 'right' })).toBe('no-op');
    // A real reorder inside the same pane is not a no-op.
    expect(getMoveRefusal(s, 'ws1', 't1', { kind: 'pane', paneId: 'A', strip: 'terminal' })).toBeNull();
    // Splitting a multi-tab pane against itself is the "move to new pane" case.
    expect(getMoveRefusal(s, 'ws1', 't1', { kind: 'split', paneId: 'A', edge: 'right' })).toBeNull();
  });

  it('no-op: compares strip-relative positions, not absolute ones', () => {
    const s = baseState();
    // A = [t1, b1, t2]: t1 is terminal #0 even though b1 sits between the terminals.
    const a = (s.workspaces[0].rootPane as PaneBranch).children[0] as PaneLeaf;
    a.surfaces = [sf('t1'), sf('b1', 'browser'), sf('t2')];
    expect(getMoveRefusal(s, 'ws1', 't1', { kind: 'pane', paneId: 'A', strip: 'terminal', index: 0 })).toBe('no-op');
    expect(getMoveRefusal(s, 'ws1', 't2', { kind: 'pane', paneId: 'A', strip: 'terminal', index: 1 })).toBe('no-op');
    expect(getMoveRefusal(s, 'ws1', 't2', { kind: 'pane', paneId: 'A', strip: 'terminal', index: 9 })).toBe('no-op');
    // Actual reorders stay allowed.
    expect(getMoveRefusal(s, 'ws1', 't1', { kind: 'pane', paneId: 'A', strip: 'terminal', index: 1 })).toBeNull();
    expect(getMoveRefusal(s, 'ws1', 't2', { kind: 'pane', paneId: 'A', strip: 'terminal', index: 0 })).toBeNull();
  });

  it('split onto B from a multi-tab source is allowed', () => {
    expect(getMoveRefusal(baseState(), 'ws1', 't1', splitB)).toBeNull();
  });
});

describe('getSurfaceOwnRefusal', () => {
  it('null for a movable tab', () => {
    expect(getSurfaceOwnRefusal(baseState(), 'ws1', 't1')).toBeNull();
  });

  it('reports the tab-only reasons', () => {
    expect(getSurfaceOwnRefusal({ ...baseState(), readOnly: true }, 'ws1', 't1')).toBe('read-only');
    expect(getSurfaceOwnRefusal({ ...baseState(), paneGate: 'pending' }, 'ws1', 't1')).toBe('not-ready');
    expect(getSurfaceOwnRefusal({ ...baseState(), surfaceAgent: { 'pty-t1': { name: 'codex' } } }, 'ws1', 't1')).toBe('agent');
    expect(getSurfaceOwnRefusal({ ...baseState(), a2aRemote: { links: [link('A')], offers: [] } }, 'ws1', 't1')).toBe('remote-shared');
    expect(getSurfaceOwnRefusal(baseState(), 'ws1', 'b1', { policies: { A: policy('A') } })).toBe('policy-locked');
    const s = baseState();
    (s.workspaces[0].rootPane as PaneBranch).children[0] = leaf('A', [sf('t1'), sf('e', 'editor')]);
    expect(getSurfaceOwnRefusal(s, 'ws1', 'e')).toBe('surface-type');
  });

  it('a browser surface with a stray surfaceAgent entry is not an agent', () => {
    expect(getSurfaceOwnRefusal({ ...baseState(), surfaceAgent: { 'pty-b1': { name: 'claude' } } }, 'ws1', 'b1')).toBeNull();
  });
});
