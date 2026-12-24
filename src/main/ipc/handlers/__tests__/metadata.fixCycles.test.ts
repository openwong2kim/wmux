// The fix-cycle cap in the failing sink (#1904): past the cap neither the
// `pr.ci` bus event (what a brain workspace reads) nor the owner pane's line
// goes out; the owner is told once per head; Resume nudges once; green resets.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import type { PTYManager } from '../../../pty/PTYManager';
import { IPC } from '../../../../shared/constants';
import { notePrCiObservation, registerMetadataHandlers, removeBranch, removeCwd, runHiddenPrTick, updateBranch, updateCwd } from '../metadata.handler';
import { setPrFixCycleCap } from '../../../metadata/prFixCycleSetting';
import { setPrStatusEnabled } from '../../../metadata/prStatusSetting';
import type { PrCiEmit } from '../../../metadata/PrCiRouter';
import type { PrStatus } from '../../../../shared/types';

const { handle, routers, emit, ownerEvent, toast, prGet } = vi.hoisted(() => ({
  prGet: vi.fn(),
  handle: vi.fn(),
  routers: [] as Array<{ failing: (e: PrCiEmit) => void; cancelled: (e: PrCiEmit) => boolean }>,
  emit: vi.fn(),
  ownerEvent: vi.fn(),
  toast: vi.fn(),
}));
vi.mock('electron', () => ({
  ipcMain: { removeHandler: vi.fn(), handle, on: vi.fn(), removeAllListeners: vi.fn() },
  BrowserWindow: {},
}));
vi.mock('../../../metadata/PrCiRouter', () => ({
  PrCiRouter: class {
    note = vi.fn(async () => undefined);
    forget = vi.fn();
    constructor(_resolve: unknown, failing: (e: PrCiEmit) => void, _passed: unknown, cancelled: (e: PrCiEmit) => boolean) {
      routers.push({ failing, cancelled });
    }
  },
}));
vi.mock('../../../metadata/MetadataCollector', () => ({ MetadataCollector: class { getGitBranch = vi.fn(async () => null); } }));
vi.mock('../../../metadata/PrStatusCache', () => ({
  prStatusCache: { get: (...a: unknown[]) => prGet(...a), lookupFailed: () => false },
}));
vi.mock('../../../metadata/GitSyncStatusCache', () => ({ gitSyncStatusCache: { get: async () => null } }));
vi.mock('../../../metadata/PrReviewRouter', () => ({ PrReviewRouter: class { note = vi.fn(); forget = vi.fn(); } }));
vi.mock('../../../events/EventBus', () => ({ eventBus: { emit } }));
vi.mock('../../../deck/prOwnerNotify', () => ({ publishPrOwnerEvent: ownerEvent }));
vi.mock('../../../notification/dispatchNotification', () => ({ dispatchNotification: toast }));
vi.mock('../../mainWindowSender', () => ({ isMainWindowSender: () => true }));
// The store's file: nothing on disk is read or written.
vi.mock('../../../../daemon/config', () => ({ getWmuxDir: () => '/nonexistent/wmux-fix-cycles-test' }));
vi.mock('../../../surfaces/safeWrite/atomicWrite', () => ({ writeFileAtomic: vi.fn() }));

const URL = 'https://github.com/o/r/pull/7';
const red = (headSha: string, ptyId = 'p1'): PrCiEmit => ({ workspaceId: 'ws', ptyId, prNumber: 7, url: URL, headSha });
const mgr = { get: () => undefined } as unknown as PTYManager;
let visible = true;
const win = {
  isDestroyed: () => false,
  isVisible: () => visible,
  isMinimized: () => false,
  webContents: { isLoading: () => false, send: vi.fn(), isDestroyed: () => false },
} as unknown as BrowserWindow;
const prCiEmits = () => emit.mock.calls.filter(([e]) => (e as { type: string }).type === 'pr.ci').length;
const handler = (channel: string) => handle.mock.calls.findLast(([c]) => c === channel)?.[1] as (event: unknown, ...args: unknown[]) => Promise<unknown>;

describe('the fix-cycle cap in the failing sink', () => {
  let dispose: () => void;
  beforeEach(() => {
    vi.clearAllMocks();
    prGet.mockResolvedValue(null);
    visible = true;
    routers.length = 0;
    setPrStatusEnabled(true);
    setPrFixCycleCap(2);
    dispose = registerMetadataHandlers(mgr, () => win, { localPtyOwnership: false });
  });
  afterEach(() => dispose());

  it('nudges below the cap; at it sends no pr.ci and no pane line, and tells the owner once', () => {
    const failing = routers[0].failing;
    failing(red('a'));
    expect(prCiEmits()).toBe(1);
    expect(ownerEvent).toHaveBeenCalledTimes(1);
    failing(red('b'));
    // A second pane, then a later reading, on the same head.
    failing(red('b', 'p2'));
    failing(red('b'));
    failing(red('c'));
    expect(prCiEmits()).toBe(1);
    expect(ownerEvent).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast.mock.calls[0][2]).toEqual(expect.objectContaining({ title: 'PR #7 is still failing', type: 'warning' }));
  });

  it('Resume nudges once about the head that paused it, and the count starts over', async () => {
    const failing = routers[0].failing;
    failing(red('a'));
    failing(red('b'));
    const resume = handler(IPC.PR_CI_TODO_RESUME);
    vi.clearAllMocks();
    expect(await resume({}, URL)).toBe(true);
    expect(prCiEmits()).toBe(1);
    expect(ownerEvent).toHaveBeenCalledWith(expect.objectContaining({ kind: 'pr.ci_failed', headSha: 'b' }));
    failing(red('c'));
    expect(ownerEvent).toHaveBeenCalledTimes(2);
  });

  it('a cancelled check counts no cycle, says so in its own words, and stays quiet once nudges are paused', () => {
    const { failing, cancelled } = routers[0];
    expect(cancelled(red('a'))).toBe(true);
    cancelled(red('b'));
    cancelled(red('c'));
    expect(ownerEvent.mock.calls.map(([e]) => (e as { kind: string }).kind)).toEqual(Array(3).fill('pr.checks_cancelled'));
    expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'pr.ci', checks: 'failing', cancelled: true }));
    failing(red('d')); // the first cycle: still a nudge
    expect(ownerEvent).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'pr.ci_failed' }));
    failing(red('e')); // the cap: paused
    vi.clearAllMocks();
    expect(cancelled(red('f'))).toBe(false);
    expect(ownerEvent).not.toHaveBeenCalled();
    expect(prCiEmits()).toBe(0);
  });

  it('Resume does not say "CI failed" when the last reading was only a cancelled check', async () => {
    routers[0].failing(red('a'));
    routers[0].failing(red('b'));
    routers[0].cancelled(red('c'));
    const resume = handler(IPC.PR_CI_TODO_RESUME);
    vi.clearAllMocks();
    expect(await resume({}, URL)).toBe(true);
    expect(ownerEvent).not.toHaveBeenCalled();
  });

  it('Resume tells nobody about a PR that merged meanwhile', async () => {
    routers[0].failing(red('a'));
    routers[0].failing(red('b'));
    notePrCiObservation('p1', { number: 7, state: 'merged', checks: 'failing', url: URL, headSha: 'b' });
    const resume = handler(IPC.PR_CI_TODO_RESUME);
    vi.clearAllMocks();
    expect(await resume({}, URL)).toBe(true);
    expect(ownerEvent).not.toHaveBeenCalled();
    expect(prCiEmits()).toBe(0);
  });

  it('a router reply that lands after a re-registration touches neither store nor nudges', () => {
    const stale = routers[0].failing;
    dispose();
    dispose = registerMetadataHandlers(mgr, () => win, { localPtyOwnership: false });
    vi.clearAllMocks();
    stale(red('a'));
    stale(red('b'));
    expect(prCiEmits()).toBe(0);
    expect(ownerEvent).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
    // The live registration still counts from zero: its first red head nudges.
    routers[routers.length - 1].failing(red('a'));
    expect(ownerEvent).toHaveBeenCalledTimes(1);
  });

  it('Dismiss starts the count over without a nudge', async () => {
    const failing = routers[0].failing;
    failing(red('a'));
    failing(red('b'));
    const dismiss = handler(IPC.PR_CI_TODO_DISMISS);
    vi.clearAllMocks();
    expect(await dismiss({}, URL)).toBe(true);
    expect(ownerEvent).not.toHaveBeenCalled();
    failing(red('c'));
    expect(ownerEvent).toHaveBeenCalledTimes(1);
  });

  it('a green reading from any feed resets the count', () => {
    const failing = routers[0].failing;
    failing(red('a'));
    notePrCiObservation('p9', { number: 7, state: 'open', checks: 'passing', url: URL } as PrStatus);
    failing(red('b'));
    expect(ownerEvent).toHaveBeenCalledTimes(2);
    expect(toast).not.toHaveBeenCalled();
  });

  describe('reset by a reading from the poll and the hidden tick', () => {
    const PR = { number: 7, state: 'open', url: URL } as const;
    beforeEach(() => {
      // The poll's timer starts at registration: register again under fake timers.
      dispose();
      vi.useFakeTimers();
      dispose = registerMetadataHandlers(mgr, () => win, { localPtyOwnership: false });
      updateCwd('pty-f1', '/repo');
      updateBranch('pty-f1', 'feat/a');
    });
    afterEach(() => {
      removeCwd('pty-f1');
      removeBranch('pty-f1');
      vi.useRealTimers();
    });

    // Cap 2: after one red head, a reset means the next two red heads escalate
    // only on the second; without it the first would.
    const escalatesOnlyOnSecond = () => {
      const failing = routers[routers.length - 1].failing;
      failing(red('b'));
      expect(toast).not.toHaveBeenCalled();
      failing(red('c'));
      expect(toast).toHaveBeenCalledTimes(1);
    };

    it('the visible poll', async () => {
      routers[routers.length - 1].failing(red('a'));
      prGet.mockResolvedValue({ ...PR, checks: 'passing' });
      await vi.advanceTimersByTimeAsync(5_000);
      escalatesOnlyOnSecond();
    });

    it('the hidden-window tick', async () => {
      prGet.mockResolvedValue({ ...PR, checks: 'failing' });
      await vi.advanceTimersByTimeAsync(5_000);
      routers[routers.length - 1].failing(red('a'));
      visible = false;
      prGet.mockResolvedValue({ ...PR, state: 'merged', checks: 'failing' });
      await runHiddenPrTick(Date.now() + 86_400_000);
      escalatesOnlyOnSecond();
    });
  });
});
