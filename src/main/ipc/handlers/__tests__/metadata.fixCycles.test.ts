// The fix-cycle cap in the failing sink (#1904): past the cap neither the
// `pr.ci` bus event (what a brain workspace reads) nor the owner pane's line
// goes out; the owner is told once per head; Resume nudges once; green resets.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import type { PTYManager } from '../../../pty/PTYManager';
import { IPC } from '../../../../shared/constants';
import { notePrCiObservation, registerMetadataHandlers } from '../metadata.handler';
import { setPrFixCycleCap } from '../../../metadata/prFixCycleSetting';
import { setPrStatusEnabled } from '../../../metadata/prStatusSetting';
import type { PrCiEmit } from '../../../metadata/PrCiRouter';
import type { PrStatus } from '../../../../shared/types';

const { handle, routers, emit, ownerEvent, toast } = vi.hoisted(() => ({
  handle: vi.fn(),
  routers: [] as Array<{ failing: (e: PrCiEmit) => void }>,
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
    constructor(_resolve: unknown, failing: (e: PrCiEmit) => void) {
      routers.push({ failing });
    }
  },
}));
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
const win = { isDestroyed: () => false, webContents: { send: vi.fn() } } as unknown as BrowserWindow;
const prCiEmits = () => emit.mock.calls.filter(([e]) => (e as { type: string }).type === 'pr.ci').length;
const handler = (channel: string) => handle.mock.calls.findLast(([c]) => c === channel)?.[1] as (event: unknown, ...args: unknown[]) => Promise<unknown>;

describe('the fix-cycle cap in the failing sink', () => {
  let dispose: () => void;
  beforeEach(() => {
    vi.clearAllMocks();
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
});
