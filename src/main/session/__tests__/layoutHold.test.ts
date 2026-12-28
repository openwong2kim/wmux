import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { SessionData } from '../../../shared/types';
import { createLayoutHoldReporter, LAYOUT_HOLD_RENEW_MS } from '../layoutHold';

const leaf = (...ptyIds: string[]) => ({ type: 'leaf', surfaces: ptyIds.map((ptyId) => ({ ptyId })) });
const layoutOf = (shown: string[], stashed: string[] = []): SessionData => ({
  activeWorkspaceId: 'w1',
  workspaces: [
    { id: 'w1', rootPane: { type: 'branch', children: shown.map((id) => leaf(id, '')) } },
    { id: 'w2', rootPane: leaf('hidden'), stashedPanes: stashed.map((id) => ({ pane: leaf(id) })) },
  ],
}) as unknown as SessionData;

function setup() {
  let at = 0;
  const makeClient = () => ({ isConnected: true, rpc: vi.fn().mockResolvedValue({ ok: true }) });
  const state = { client: makeClient() as ReturnType<typeof makeClient> | null };
  return { state, makeClient, report: createLayoutHoldReporter(() => state.client, () => at), pass: (ms: number) => { at += ms; } };
}

describe('createLayoutHoldReporter', () => {
  it('reports shown, hidden and stashed terminals, once per change', () => {
    const { state, report } = setup();
    report(layoutOf(['a'], ['put-away']));
    report(layoutOf(['a'], ['put-away']));
    expect(state.client!.rpc.mock.calls).toEqual([['daemon.holdSession', { ids: [], layout: ['a', 'hidden', 'put-away'] }]]);
    report(layoutOf(['a']));
    expect(state.client!.rpc).toHaveBeenLastCalledWith('daemon.holdSession', { ids: [], layout: ['a', 'hidden'] });
    report({ ...layoutOf(['a']), floatingPanePtyId: 'floating' });
    expect(state.client!.rpc).toHaveBeenLastCalledWith('daemon.holdSession', { ids: [], layout: ['a', 'floating', 'hidden'] });
  });

  it('marks a report from an unknown prior layout so existing holds are preserved', () => {
    const { state } = setup();
    const report = createLayoutHoldReporter(() => state.client, () => 0, () => true);
    report(layoutOf(['a']));
    expect(state.client!.rpc.mock.calls).toEqual([[
      'daemon.holdSession',
      { ids: [], layout: ['a', 'hidden'], layoutUnknown: true },
    ]]);
  });

  it('main passes the session recovery state to the layout hold reporter', () => {
    const main = fs.readFileSync(path.join(__dirname, '..', '..', 'index.ts'), 'utf8');
    expect(main).toMatch(
      /createLayoutHoldReporter\(\(\) => daemonClient, Date\.now, \(\) => sessionManager\.hasUnknownPriorLayout\(\)\)/,
    );
  });

  it('renews an unchanged layout every hour', () => {
    const { state, report, pass } = setup();
    report(layoutOf(['a']));
    pass(LAYOUT_HOLD_RENEW_MS - 1);
    report(layoutOf(['a']));
    expect(state.client!.rpc).toHaveBeenCalledTimes(1);
    pass(1);
    report(layoutOf(['a']));
    expect(state.client!.rpc).toHaveBeenCalledTimes(2);
  });

  it('reports again to a new connection and after a failure, and waits while there is none', async () => {
    const { state, makeClient, report } = setup();
    const first = state.client!;
    first.rpc.mockRejectedValueOnce(new Error('closed'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    report(layoutOf(['a']));
    await vi.waitFor(() => expect(warn).toHaveBeenCalled(), { timeout: 5_000 });
    warn.mockRestore();
    report(layoutOf(['a']));
    expect(first.rpc).toHaveBeenCalledTimes(2);
    state.client = null;
    report(layoutOf(['a']));
    state.client = makeClient();
    report(layoutOf(['a']));
    expect(state.client.rpc).toHaveBeenCalledTimes(1);
  });
});
