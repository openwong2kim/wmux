// Behavioral tests for the pane/surface lifecycle MCP tools (issue #285).
//
// registerPaneLifecycleTools takes injectable deps (callRpc +
// resolveCallerWorkspaceId), so we capture each registered handler with a
// minimal McpServer stand-in and assert the exact (method, params) it forwards
// — without booting the PID-map walk or a live pipe. Mirrors the harness in
// index.channel.test.ts. The first-party allowlist coverage lives in
// src/main/mcp/__tests__/firstParty.test.ts (source-scan lockstep) and the
// index.ts wiring guard lives in workspaceRouting.test.ts.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  createPaneLifecycleToolCatalog,
  registerPaneLifecycleTools,
  type PaneLifecycleDeps,
} from '../paneLifecycle';
import type { WmuxToolProfile } from '../toolCatalog';
import {
  expectCommanderCatalogLockstep,
  expectCoreCatalogLockstep,
  expectFrozenCatalog,
} from './catalogAssertions';

type ToolHandler = (args: Record<string, unknown>) => Promise<{
  content: { type: 'text'; text: string }[];
}>;

// Mutated per-test (read lazily by the resolver stub).
let callerWs = 'ws-caller';

const mockCallRpc = vi.fn(async () => ({
  content: [{ type: 'text' as const, text: 'ok' }],
}));
const mockResolveWs = vi.fn(async () => callerWs);

function collectTools(profile: WmuxToolProfile = 'full'): Map<string, ToolHandler> {
  const tools = new Map<string, ToolHandler>();
  const server = {
    registerTool: (
      name: string,
      _config: unknown,
      handler: ToolHandler,
    ) => {
      tools.set(name, handler);
    },
  };
  const deps: PaneLifecycleDeps = {
    callRpc: mockCallRpc,
    resolveCallerWorkspaceId: mockResolveWs,
  };
  registerPaneLifecycleTools(server as never, deps, {
    profile,
    context: {
      principal: { kind: 'unattributed' },
    },
  });
  return tools;
}

const tools = collectTools();
const paneSplit = tools.get('pane_split');
const paneClose = tools.get('pane_close');
const paneFocus = tools.get('pane_focus');
const surfaceNew = tools.get('surface_new');
const surfaceClose = tools.get('surface_close');

if (!paneSplit || !paneClose || !paneFocus || !surfaceNew || !surfaceClose) {
  throw new Error('pane lifecycle tools failed to register');
}

beforeEach(() => {
  mockCallRpc.mockClear();
  mockResolveWs.mockClear();
  callerWs = 'ws-caller';
});

describe('paneLifecycle tools: registration', () => {
  it('registers every lifecycle tool', () => {
    for (const name of ['pane_split', 'pane_close', 'pane_focus', 'surface_new', 'surface_close', 'pane_stash', 'pane_unstash', 'surface_move']) {
      expect(tools.get(name), `${name} should be registered`).toBeDefined();
    }
  });

  it('preserves the full ordering and narrows commander without a monkey-patch', () => {
    // #977 — the two layout tools are APPENDED, so the original five keep
    // their positions and the public ordering stays a stable prefix.
    const fullNames = [
      'pane_split',
      'pane_close',
      'pane_focus',
      'surface_new',
      'surface_close',
      'pane_stash',
      'pane_unstash',
      // #3547 — appended after the layout pair; full + core only.
      'surface_move',
    ];
    const commanderNames = [...collectTools('commander').keys()];

    expect([...tools.keys()]).toEqual(fullNames);
    // Both layout tools are in the commander profile while pane_close is not:
    // neither destroys anything, and unstash is the remedy pane_focus names.
    expect(commanderNames).toEqual([
      'pane_split', 'pane_focus', 'surface_new', 'pane_stash', 'pane_unstash',
    ]);
  });

  it('keeps the legacy commander manifest and migrated profiles in lockstep', () => {
    const specs = createPaneLifecycleToolCatalog({
      callRpc: mockCallRpc,
      resolveCallerWorkspaceId: mockResolveWs,
    });
    expectCommanderCatalogLockstep(specs);
    expectCoreCatalogLockstep(specs);
    expectFrozenCatalog(specs);
  });
});

describe('pane_split (CREATE family)', () => {
  it('forwards an explicit workspaceId and defaults direction to horizontal', async () => {
    await paneSplit({ workspaceId: 'ws-explicit' });
    expect(mockCallRpc).toHaveBeenCalledWith('pane.split', {
      direction: 'horizontal',
      workspaceId: 'ws-explicit',
    });
    // Explicit ws is honored verbatim — the caller resolver is not consulted.
    expect(mockResolveWs).not.toHaveBeenCalled();
  });

  it('forwards an explicit direction', async () => {
    await paneSplit({ workspaceId: 'ws-explicit', direction: 'vertical' });
    expect(mockCallRpc).toHaveBeenCalledWith('pane.split', {
      direction: 'vertical',
      workspaceId: 'ws-explicit',
    });
  });

  it('resolves the caller workspace when workspaceId is omitted (DR-1)', async () => {
    callerWs = 'ws-caller';
    await paneSplit({});
    expect(mockResolveWs).toHaveBeenCalledTimes(1);
    expect(mockCallRpc).toHaveBeenCalledWith('pane.split', {
      direction: 'horizontal',
      workspaceId: 'ws-caller',
    });
  });

  it('omits workspaceId on a true identity miss (renderer active-ws fallback)', async () => {
    callerWs = '';
    await paneSplit({});
    expect(mockCallRpc).toHaveBeenCalledWith('pane.split', { direction: 'horizontal' });
  });

  it('returns the callRpc result verbatim (ptyWarning passthrough)', async () => {
    mockCallRpc.mockResolvedValueOnce({
      content: [{ type: 'text', text: '{"ok":true,"paneId":"p9","ptyWarning":"bg spawn skipped"}' }],
    });
    const res = await paneSplit({ workspaceId: 'w' });
    expect(res).toEqual({
      content: [{ type: 'text', text: '{"ok":true,"paneId":"p9","ptyWarning":"bg spawn skipped"}' }],
    });
  });
});

describe('pane_close / pane_focus (ADDRESS family) map the pane id → { id }', () => {
  it('pane_close maps paneId → pane.close { id }', async () => {
    await paneClose({ paneId: 'p1' });
    expect(mockCallRpc).toHaveBeenCalledWith('pane.close', { id: 'p1' });
  });

  it('pane_focus maps paneId → pane.focus { id }', async () => {
    await paneFocus({ paneId: 'p2' });
    expect(mockCallRpc).toHaveBeenCalledWith('pane.focus', { id: 'p2' });
  });

  it('the address family never resolves a workspace (id-addressed, all-ws)', async () => {
    await paneClose({ paneId: 'p1' });
    await paneFocus({ paneId: 'p2' });
    await surfaceClose({ surfaceId: 's1' });
    expect(mockResolveWs).not.toHaveBeenCalled();
  });
});

describe('surface_new (CREATE family)', () => {
  it('forwards an explicit workspaceId, no shell/cwd', async () => {
    await surfaceNew({ workspaceId: 'ws-explicit' });
    expect(mockCallRpc).toHaveBeenCalledWith('surface.new', { workspaceId: 'ws-explicit' });
    expect(mockResolveWs).not.toHaveBeenCalled();
  });

  it('resolves the caller workspace when omitted (DR-1)', async () => {
    callerWs = 'ws-caller';
    await surfaceNew({});
    expect(mockResolveWs).toHaveBeenCalledTimes(1);
    expect(mockCallRpc).toHaveBeenCalledWith('surface.new', { workspaceId: 'ws-caller' });
  });

  it('omits workspaceId on a true identity miss', async () => {
    callerWs = '';
    await surfaceNew({});
    expect(mockCallRpc).toHaveBeenCalledWith('surface.new', {});
  });

  it('passes shell and cwd through', async () => {
    await surfaceNew({ workspaceId: 'ws-x', shell: 'pwsh', cwd: 'C:/tmp' });
    expect(mockCallRpc).toHaveBeenCalledWith('surface.new', {
      workspaceId: 'ws-x',
      shell: 'pwsh',
      cwd: 'C:/tmp',
    });
  });
});

describe('surface_close (ADDRESS family)', () => {
  it('maps surfaceId → surface.close { id }', async () => {
    await surfaceClose({ surfaceId: 's1' });
    expect(mockCallRpc).toHaveBeenCalledWith('surface.close', { id: 's1' });
  });
});

describe('paneLifecycle tools: pane names', () => {
  it('resolves a #pane name to the paneId before the RPC on every pane-addressed tool', async () => {
    const named = new Map<string, ToolHandler>();
    const resolvePaneId = vi.fn(async (ref: string) => (ref === '#w1-2' ? 'pane-real' : ref));
    registerPaneLifecycleTools(
      { registerTool: (name: string, _c: unknown, h: ToolHandler) => { named.set(name, h); } } as never,
      { callRpc: mockCallRpc, resolveCallerWorkspaceId: mockResolveWs, resolvePaneId },
      { profile: 'full', context: { principal: { kind: 'unattributed' } } },
    );
    await named.get('pane_close')?.({ paneId: '#w1-2' });
    await named.get('pane_focus')?.({ paneId: '#w1-2' });
    await named.get('pane_stash')?.({ paneId: '#w1-2', restore: true });
    await named.get('pane_unstash')?.({ paneId: '#w1-2' });
    expect(mockCallRpc.mock.calls.map((c) => (c as unknown[]).slice(0, 2))).toEqual([
      ['pane.close', { id: 'pane-real' }],
      ['pane.focus', { id: 'pane-real' }],
      ['pane.unstash', { id: 'pane-real' }],
      ['pane.unstash', { id: 'pane-real' }],
    ]);
  });
});

describe('surface_move (#3547)', () => {
  const surfaceMove = tools.get('surface_move');
  if (!surfaceMove) throw new Error('surface_move failed to register');

  it('maps toPaneId to a pane target in the caller workspace', async () => {
    await surfaceMove({ surfaceId: 's1', toPaneId: 'p2', strip: 'work', index: 1 });
    expect(mockCallRpc).toHaveBeenCalledWith('surface.move', {
      workspaceId: 'ws-caller',
      surfaceId: 's1',
      toPaneId: 'p2',
      strip: 'work',
      index: 1,
    });
  });

  it('maps edge to a split beside toPaneId', async () => {
    await surfaceMove({ surfaceId: 's1', toPaneId: 'p2', edge: 'right' });
    expect(mockCallRpc).toHaveBeenCalledWith('surface.move', {
      workspaceId: 'ws-caller',
      surfaceId: 's1',
      split: { paneId: 'p2', edge: 'right' },
    });
  });

  it('omits workspaceId on a true identity miss', async () => {
    callerWs = '';
    await surfaceMove({ surfaceId: 's1', toPaneId: 'p2' });
    expect(mockCallRpc).toHaveBeenCalledWith('surface.move', { surfaceId: 's1', toPaneId: 'p2' });
  });

  it('refuses strip or index with edge, as main does', async () => {
    const res = await surfaceMove({ surfaceId: 's1', toPaneId: 'p2', edge: 'right', index: 0 }) as { isError?: boolean; content: { text: string }[] };
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/^surface\.move: invalid: /);
    expect(mockCallRpc).not.toHaveBeenCalled();
  });

  it('resolves a #pane name in toPaneId, for both target shapes', async () => {
    const named = new Map<string, ToolHandler>();
    const resolvePaneId = vi.fn(async (ref: string) => (ref === '#w1-2' ? 'pane-real' : ref));
    registerPaneLifecycleTools(
      { registerTool: (name: string, _c: unknown, h: ToolHandler) => { named.set(name, h); } } as never,
      { callRpc: mockCallRpc, resolveCallerWorkspaceId: mockResolveWs, resolvePaneId },
      { profile: 'full', context: { principal: { kind: 'unattributed' } } },
    );
    await named.get('surface_move')?.({ surfaceId: 's1', toPaneId: '#w1-2' });
    await named.get('surface_move')?.({ surfaceId: 's1', toPaneId: '#w1-2', edge: 'bottom' });
    expect(mockCallRpc.mock.calls.map((c) => (c as unknown[])[1])).toEqual([
      { workspaceId: 'ws-caller', surfaceId: 's1', toPaneId: 'pane-real' },
      { workspaceId: 'ws-caller', surfaceId: 's1', split: { paneId: 'pane-real', edge: 'bottom' } },
    ]);
    // A #name is looked up in the caller's own workspace, so the same label in
    // another workspace is neither ambiguous nor picked.
    expect(resolvePaneId).toHaveBeenCalledWith('#w1-2', 'ws-caller');
  });

  it('looks a #name up everywhere only when the caller workspace is unknown', async () => {
    callerWs = '';
    const named = new Map<string, ToolHandler>();
    const resolvePaneId = vi.fn(async (ref: string) => ref);
    registerPaneLifecycleTools(
      { registerTool: (name: string, _c: unknown, h: ToolHandler) => { named.set(name, h); } } as never,
      { callRpc: mockCallRpc, resolveCallerWorkspaceId: mockResolveWs, resolvePaneId },
      { profile: 'full', context: { principal: { kind: 'unattributed' } } },
    );
    await named.get('surface_move')?.({ surfaceId: 's1', toPaneId: '#w1-2' });
    expect(resolvePaneId).toHaveBeenCalledWith('#w1-2', undefined);
  });

  it('is not in the commander profile', () => {
    expect(collectTools('commander').has('surface_move')).toBe(false);
  });
});
