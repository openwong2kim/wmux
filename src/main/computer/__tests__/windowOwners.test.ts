import { describe, expect, it } from 'vitest';
import type { AppInfo, WindowInfo } from '../../../shared/computer/protocol';
import { OWNER_IDLE_MS, WindowOwners, inFront } from '../windowOwners';

const A = { key: 'a', label: 'agent A', ptyId: 'pty-a' };
const B = { key: 'b', label: 'agent B', ptyId: 'pty-b' };
const win = (id: string, more: Partial<WindowInfo> = {}): WindowInfo => ({
  id, appId: 'app', pid: 10, title: '', bounds: { x: 0, y: 0, width: 1, height: 1 }, ...more,
});
/** One finished action of `agent`. */
function act(owners: WindowOwners, agent: typeof A, window: WindowInfo, now: number, sent = true) {
  owners.settle(owners.claim(agent, agent.label, window, now), sent, now);
}

describe('WindowOwners', () => {
  it('gives a window to the first agent that acts in it, other windows of the app stay free', () => {
    const owners = new WindowOwners();
    act(owners, A, win('1'), 0);
    expect(owners.other(B, win('1'), 1)).toBe('agent A');
    expect(owners.other(A, win('1'), 1)).toBeUndefined();
    expect(owners.other(B, win('2'), 1)).toBeUndefined();
    expect(owners.other(B, win('1', { pid: 11 }), 1)).toBeUndefined();
  });

  it('counts a dialog with the window that owns it', () => {
    const owners = new WindowOwners();
    act(owners, A, win('1'), 0);
    expect(owners.other(B, win('2', { ownerId: '1' }), 1)).toBe('agent A');
  });

  it('keeps a pane its windows when it moves to another workspace, which changes its key', () => {
    const owners = new WindowOwners();
    act(owners, A, win('1'), 0);
    const moved = { ...A, key: 'a in ws-2' };
    expect(owners.other(moved, win('1'), 1)).toBeUndefined();
    expect(owners.owns(moved, win('1'), 1)).toBe(true);
  });

  it('frees a window its agent neither acts in nor looks at', () => {
    const owners = new WindowOwners();
    act(owners, A, win('1'), 0);
    owners.looked(B, win('1'), OWNER_IDLE_MS); // another agent's look keeps nothing
    owners.looked(A, win('1'), OWNER_IDLE_MS);
    expect(owners.other(B, win('1'), 2 * OWNER_IDLE_MS)).toBe('agent A');
    expect(owners.other(B, win('1'), 2 * OWNER_IDLE_MS + 1)).toBeUndefined();
    expect(owners.owns(A, win('1'), 2 * OWNER_IDLE_MS + 1)).toBe(false);
  });

  it('holds a window while an action is on its way, and leaves no trace of one that sent nothing', () => {
    const owners = new WindowOwners();
    const first = owners.claim(A, 'agent A', win('1'), 0);
    const second = owners.claim(A, 'agent A', win('1'), 0);
    owners.settle(first, false, 0);
    expect(owners.other(B, win('1'), OWNER_IDLE_MS * 3)).toBe('agent A');
    owners.settle(second, false, 1);
    expect(owners.other(B, win('1'), 1)).toBeUndefined();
    act(owners, A, win('1'), 2);
    act(owners, A, win('1'), 3, false); // an earlier action did go out
    expect(owners.other(B, win('1'), 4)).toBe('agent A');
  });

  it('ends with the pane or a stop, and an action that settles later does not bring it back', () => {
    const owners = new WindowOwners();
    const late = owners.claim(A, 'agent A', win('1'), 0);
    act(owners, B, win('2'), 0);
    owners.endPane('pty-a');
    expect(owners.other(B, win('1'), 1)).toBeUndefined();
    expect(owners.other(A, win('2'), 1)).toBe('agent B');
    act(owners, B, win('1'), 1);
    owners.settle(late, false, 2); // A's old claim must not free B's window
    expect(owners.other(A, win('1'), 2)).toBe('agent B');
    owners.clear();
    expect(owners.other(A, win('2'), 2)).toBeUndefined();
  });
});

describe('inFront', () => {
  const app = (frontmost?: boolean): AppInfo => ({ id: 'app', name: 'App', pid: 10, path: '/App', ...(frontmost && { frontmost }) });
  it('needs the front app and its focused window: on macOS every app has a focused window', () => {
    expect(inFront(app(true), win('1', { focused: true }))).toBe(true);
    expect(inFront(app(), win('1', { focused: true }))).toBe(false);
    expect(inFront(app(true), win('1'))).toBe(false);
  });
});
