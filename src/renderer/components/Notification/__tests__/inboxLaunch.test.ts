import { describe, expect, it, vi } from 'vitest';
import { inboxLaunchView, runInboxLaunch, type InboxLaunchDeps } from '../inboxLaunch';
import type { CatchUpListResult, CatchUpTurn } from '../../../../shared/inboxCatchUp';

const turn: CatchUpTurn = {
  id: 'e1', sessionId: 'pty-1', workspace: 'ws', agent: 'claude', outcome: 'completed', at: 1, text: 'done', earlier: 0,
};
const withRows: CatchUpListResult = { ok: true, turns: [turn], more: 0, seen: null, lookedAt: null, newest: { id: 'e1', at: 1 } };
const noRows: CatchUpListResult = { ok: true, turns: [], more: 0, seen: null, lookedAt: 5, newest: null };
const refused: CatchUpListResult = { ok: false, code: 'refused', message: 'Only the wmux window can do this.' };

describe('inboxLaunchView', () => {
  it('opens nothing while the setting is off', () => {
    expect(inboxLaunchView(false, withRows)).toBeNull();
    expect(inboxLaunchView(false, noRows)).toBeNull();
  });
  it('opens Catch up when there are new rows', () => {
    expect(inboxLaunchView(true, withRows)).toBe('catchUp');
  });
  it('opens the Inbox list when there are none, or Catch up cannot be read', () => {
    expect(inboxLaunchView(true, noRows)).toBe('inbox');
    expect(inboxLaunchView(true, { ok: false, code: 'unavailable', message: 'x' })).toBe('inbox');
  });
  it('does nothing for a secondary window (refused, or no bridge)', () => {
    expect(inboxLaunchView(true, refused)).toBeNull();
    expect(inboxLaunchView(true, null)).toBeNull();
  });
});

function deps(over: Partial<InboxLaunchDeps> = {}): InboxLaunchDeps & { open: ReturnType<typeof vi.fn> } {
  const open = vi.fn();
  return {
    enabled: () => true,
    peek: async () => withRows,
    panelVisible: () => false,
    onPanelChange: () => () => undefined,
    claim: () => true,
    release: () => undefined,
    blocked: () => false,
    expired: () => false,
    cancelled: () => false,
    displayed: async () => true,
    ...over,
    open,
  };
}

describe('runInboxLaunch', () => {
  it('opens on the view the peek decides, without moving the marker', async () => {
    const d = deps();
    await expect(runInboxLaunch(d)).resolves.toBe('catchUp');
    expect(d.open).toHaveBeenCalledWith('catchUp');
  });
  it('does not peek while the setting is off', async () => {
    const peek = vi.fn(async () => withRows);
    const d = deps({ enabled: () => false, peek });
    await expect(runInboxLaunch(d)).resolves.toBeNull();
    expect(peek).not.toHaveBeenCalled();
    expect(d.open).not.toHaveBeenCalled();
  });
  it('runs once per window: a second claim opens nothing', async () => {
    const d = deps({ claim: () => false });
    await expect(runInboxLaunch(d)).resolves.toBeNull();
    expect(d.open).not.toHaveBeenCalled();
  });
  it('leaves a panel the person opened or closed during the peek alone', async () => {
    let changed: (() => void) | null = null;
    const d = deps({
      onPanelChange: (fn) => { changed = fn; return () => { changed = null; }; },
      peek: async () => { changed?.(); return withRows; },
    });
    await expect(runInboxLaunch(d)).resolves.toBeNull();
    expect(d.open).not.toHaveBeenCalled();
  });
  it('waits while a dialog is on screen, without claiming the check', async () => {
    const claim = vi.fn(() => true);
    const d = deps({ blocked: () => true, claim });
    await expect(runInboxLaunch(d)).resolves.toBeNull();
    expect(claim).not.toHaveBeenCalled();
    expect(d.open).not.toHaveBeenCalled();
  });
  it('gives the claim back when a dialog came up during the read', async () => {
    let up = false;
    const release = vi.fn();
    const d = deps({ blocked: () => up, release, peek: async () => { up = true; return withRows; } });
    await expect(runInboxLaunch(d)).resolves.toBeNull();
    expect(release).toHaveBeenCalledTimes(1);
    expect(d.open).not.toHaveBeenCalled();
  });
  it('gives up once the launch moment has passed, and never runs again', async () => {
    let claimed = false;
    const d = deps({ expired: () => true, claim: () => { if (claimed) return false; claimed = true; return true; } });
    await expect(runInboxLaunch(d)).resolves.toBeNull();
    expect(claimed).toBe(true);
    expect(d.open).not.toHaveBeenCalled();
  });
  it('opens nothing when the run was cancelled during the read, and gives the claim back', async () => {
    let gone = false;
    const release = vi.fn();
    const d = deps({ cancelled: () => gone, release, peek: async () => { gone = true; return withRows; } });
    await expect(runInboxLaunch(d)).resolves.toBeNull();
    expect(release).toHaveBeenCalledTimes(1);
    expect(d.open).not.toHaveBeenCalled();
  });
  it('a rejected read opens nothing: it is not known to be the main window', async () => {
    const d = deps({ peek: () => Promise.reject(new Error('no handler')) });
    await expect(runInboxLaunch(d)).resolves.toBeNull();
    expect(d.open).not.toHaveBeenCalled();
  });
  it('a window main reports not displayed (minimized, locked) waits, giving the claim back', async () => {
    const release = vi.fn();
    const d = deps({ displayed: async () => false, release });
    await expect(runInboxLaunch(d)).resolves.toBeNull();
    expect(release).toHaveBeenCalledTimes(1);
    expect(d.open).not.toHaveBeenCalled();
  });
  it('a secondary window opens nothing', async () => {
    const d = deps({ peek: async () => refused });
    await expect(runInboxLaunch(d)).resolves.toBeNull();
    expect(d.open).not.toHaveBeenCalled();
    const bridgeless = deps({ peek: null });
    await expect(runInboxLaunch(bridgeless)).resolves.toBeNull();
    expect(bridgeless.open).not.toHaveBeenCalled();
  });
});
