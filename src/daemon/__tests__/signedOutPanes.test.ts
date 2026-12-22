import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildFanoutCallerNudge } from '../../shared/fanoutCallerNudge';
import { deliverCallerNudge } from '../callerNudgeDelivery';
import { isAppOnlyDaemonMethod } from '../../shared/daemonFirstParty';
import { SignedOutPanes } from '../signedOutPanes';

describe('SignedOutPanes and the caller line', () => {
  let panes: SignedOutPanes;
  const line = buildFanoutCallerNudge([{ taskId: 'wtask-1-abcdefgh', kind: 'agent.stop_failure' }]);
  const nudgeCaller = async () => (await deliverCallerNudge(line, {
    usageHeld: () => panes.has('caller'),
    input: () => ({ hasDraft: () => false, isKeyInputQuietFor: () => true }),
    deliver: vi.fn(async () => 'sent' as const),
  })).result;
  beforeEach(() => { panes = new SignedOutPanes(); });

  it("a worker's failed sign-in in the same folder does not hold an idle caller", async () => {
    panes.note('worker', 'claude', null);
    panes.note('', 'claude', null);
    expect(await nudgeCaller()).toBe('sent');
  });

  it("the caller's own failure holds it until its account works", async () => {
    panes.note('caller', 'claude', null);
    expect(await nudgeCaller()).toBe('held');
    panes.works('claude', '/accounts/b');
    panes.works('codex', null);
    expect(await nudgeCaller()).toBe('held');
    panes.works('claude', null);
    expect(await nudgeCaller()).toBe('sent');
  });

  it('only the app may say an account signed in', () => {
    expect(isAppOnlyDaemonMethod('daemon.agentAuth.signedIn')).toBe(true);
  });

  it('an agent restarted in the pane is not held by the old mark', async () => {
    panes.note('caller', 'claude', null);
    panes.drop('caller');
    expect(await nudgeCaller()).toBe('sent');
  });
});
