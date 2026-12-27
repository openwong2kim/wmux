// @vitest-environment jsdom
//
// The ship button follows the branch: Commit (a message box), Push, Create PR
// (an editable title), Open PR; the menu holds the other valid steps; a
// blocked step is disabled with its reason.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createElement, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ShipButton } from '../ShipButton';

type Status = {
  branch: string | null; head: string; detached: boolean; upstream: string | null; ahead: number; behind: number; dirty: number;
  conflicts: number; inProgress: boolean;
  defaultBranch?: string | null; headSubject: string; pr: { state: 'open' | 'draft' | 'merged' | 'closed'; url: string } | null;
};
const HEAD = 'c'.repeat(40);
const PIN = { branch: 'feat/x', head: HEAD };
const base: Status = {
  branch: 'feat/x', head: HEAD, detached: false, upstream: 'origin/feat/x', ahead: 0, behind: 0, dirty: 0,
  conflicts: 0, inProgress: false, defaultBranch: 'main', headSubject: 'feat: add x', pr: null,
};

let container: HTMLDivElement;
let root: Root;
let status: Status;
const bridge = {
  shipStatus: vi.fn(async (): Promise<unknown> => ({ ok: true, status })),
  shipCommit: vi.fn(async () => ({ ok: true })),
  shipPush: vi.fn(async () => ({ ok: true })),
  shipCreatePr: vi.fn(async () => ({ ok: true, url: 'https://github.com/o/r/pull/9' })),
};

beforeEach(() => {
  status = { ...base };
  for (const f of Object.values(bridge)) f.mockClear();
  (window as unknown as { electronAPI: unknown }).electronAPI = { github: bridge };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

const flush = async () => { for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); }); };
const mount = async (over: Partial<Status> = {}, mergeActive = false) => {
  status = { ...base, ...over };
  act(() => root.render(createElement(ShipButton, { repoPath: '/r', mergeActive })));
  await flush();
};
const primary = () => container.querySelector('[data-git-ship-primary]') as HTMLButtonElement;

describe('ShipButton', () => {
  it('uncommitted changes → Commit, which asks for a message and commits it', async () => {
    await mount({ dirty: 2 });
    expect(primary().textContent).toBe('Commit');
    act(() => primary().click());
    const box = document.querySelector('[data-git-ship-text]') as HTMLTextAreaElement;
    expect(document.querySelector('[data-testid="git-ship-commit"]')?.textContent).toContain('2 changed file');
    // Typing goes into the message right away, not to the close button.
    expect(document.activeElement).toBe(box);
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(box, 'fix: thing');
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { (document.querySelector('[data-git-ship-submit]') as HTMLButtonElement).click(); });
    await flush();
    expect(bridge.shipCommit).toHaveBeenCalledWith('/r', 'fix: thing', PIN);
    expect(document.querySelector('[data-testid="git-ship-commit"]')).toBeNull();
    // The step is read again after it lands.
    expect(bridge.shipStatus.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('says when it reads again by itself: only the counts moved, nobody opened or pressed anything', async () => {
    const show = async (props: { repoPath?: string; refreshKey?: number; changeKey?: string }) => { act(() => root.render(createElement(ShipButton, { repoPath: '/r', mergeActive: false, ...props }))); await flush(); return bridge.shipStatus.mock.lastCall; };
    expect(await show({})).toEqual(['/r']);
    expect(await show({ changeKey: '1:0:0' })).toEqual(['/r', false, true]);
    expect(await show({ changeKey: '1:0:0', refreshKey: 1 })).toEqual(['/r']);
    expect(await show({ changeKey: '2:0:0', refreshKey: 1, repoPath: '/other' })).toEqual(['/other']);
    // The counts move before the opened page has its answer: somebody still waits.
    bridge.shipStatus.mockImplementationOnce(() => new Promise(() => undefined));
    expect(await show({})).toEqual(['/r']);
    expect(await show({ changeKey: '3:0:0' })).toEqual(['/r']);
    expect(await show({ changeKey: '4:0:0' })).toEqual(['/r', false, true]);
  });

  it('committed, not pushed → Push', async () => {
    await mount({ ahead: 1 });
    expect(primary().textContent).toBe('Push');
    await act(async () => { primary().click(); });
    await flush();
    expect(bridge.shipPush).toHaveBeenCalledWith('/r', PIN);
  });

  it('pushed, no PR → Create PR with the last commit subject as an editable title, then opens it', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    try {
      await mount();
      expect(primary().textContent).toBe('Create PR');
      act(() => primary().click());
      const input = document.querySelector('[data-git-ship-text]') as HTMLInputElement;
      expect(input.value).toBe('feat: add x');
      await act(async () => { (document.querySelector('[data-git-ship-submit]') as HTMLButtonElement).click(); });
      await flush();
      expect(bridge.shipCreatePr).toHaveBeenCalledWith('/r', 'feat: add x', PIN);
      expect(open).toHaveBeenCalledWith('https://github.com/o/r/pull/9', '_blank');
    } finally {
      open.mockRestore();
    }
  });

  it('a PR open → Open PR', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    try {
      await mount({ pr: { state: 'open', url: 'https://github.com/o/r/pull/3' } });
      expect(primary().textContent).toBe('Open PR');
      act(() => primary().click());
      expect(open).toHaveBeenCalledWith('https://github.com/o/r/pull/3', '_blank');
    } finally {
      open.mockRestore();
    }
  });

  it('the menu offers the other steps that can run, and Open PR stays beside the button', async () => {
    await mount({ dirty: 1, ahead: 1, pr: { state: 'open', url: 'https://github.com/o/r/pull/3' } });
    expect(primary().textContent).toBe('Commit');
    expect(container.querySelector('[data-git-open-pr]')).not.toBeNull();
    act(() => (container.querySelector('[data-git-ship-more]') as HTMLButtonElement).click());
    const items = [...container.querySelectorAll('[data-git-ship-item]')].map((b) => b.getAttribute('data-git-ship-item'));
    expect(items).toEqual(['push', 'openPr']);
  });

  it('a merge session or no upstream disables the step and says why', async () => {
    await mount({ dirty: 1 }, true);
    expect(primary().disabled).toBe(true);
    expect(container.querySelector('[data-git-ship-reason]')?.textContent).toBe('A merge session is running');
    act(() => root.unmount());
    root = createRoot(container);
    await mount({ ahead: 1, upstream: null });
    expect(primary().textContent).toBe('Push');
    expect(primary().disabled).toBe(true);
    expect(container.querySelector('[data-git-ship-reason]')?.textContent).toBe('No upstream branch to push to');
  });

  it('a failed push says so and keeps the step', async () => {
    bridge.shipPush.mockResolvedValueOnce({ ok: false, error: 'rejected' } as never);
    await mount({ ahead: 1 });
    await act(async () => { primary().click(); });
    await flush();
    expect(primary().textContent).toBe('Push');
  });

  it('stays on screen while a refresh re-reads the step', async () => {
    await mount({ ahead: 1 });
    let release!: (v: unknown) => void;
    bridge.shipStatus.mockImplementationOnce(() => new Promise((r) => { release = r; }) as never);
    act(() => root.render(createElement(ShipButton, { repoPath: '/r', mergeActive: false, refreshKey: 1 })));
    await flush();
    expect(primary()?.textContent).toBe('Push');
    await act(async () => { release({ ok: true, status: { ...base } }); });
    await flush();
    expect(primary().textContent).toBe('Create PR');
  });

  it('a write is pinned to the branch + HEAD seen when the dialog opened', async () => {
    await mount({ dirty: 1 });
    act(() => primary().click());
    // The status moves on while the dialog is open; the commit still names what was seen.
    status = { ...status, head: 'd'.repeat(40) };
    const box = document.querySelector('[data-git-ship-text]') as HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    act(() => { setter.call(box, 'msg'); box.dispatchEvent(new Event('input', { bubbles: true })); });
    await act(async () => { (document.querySelector('[data-git-ship-submit]') as HTMLButtonElement).click(); });
    expect(bridge.shipCommit).toHaveBeenCalledWith('/r', 'msg', PIN);
  });

  it('Enter that finishes an IME composition does not create the PR', async () => {
    await mount();
    act(() => primary().click());
    const input = document.querySelector('[data-git-ship-text]') as HTMLInputElement;
    const ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true });
    act(() => { input.dispatchEvent(ev); });
    expect(bridge.shipCreatePr).not.toHaveBeenCalled();
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    expect(bridge.shipCreatePr).toHaveBeenCalledTimes(1);
  });

  describe('while the default branch is not known here', () => {
    /** The answer to the next press; the reads without a press go on as before. */
    const pressed = () => {
      let answer!: (over: Partial<Status>) => Promise<void>;
      bridge.shipStatus.mockImplementation(((_repo: string, ask?: boolean) => (ask
        ? new Promise((resolve) => { answer = async (over) => { resolve({ ok: true, status: { ...status, ...over } }); await flush(); }; })
        : Promise.resolve({ ok: true, status }))) as never);
      return { answer: (over: Partial<Status>) => answer(over) };
    };
    /** Every read waits for its own answer, in the order they were asked for. */
    const eachAnswered = () => {
      const waiting: Array<{ ask: boolean; answer: (over: Partial<Status>) => Promise<void>; fail: () => Promise<void> }> = [];
      bridge.shipStatus.mockImplementation(((_repo: string, ask = false) => new Promise((resolve) => {
        const settle = async (value: unknown) => { await act(async () => { resolve(value); }); await flush(); };
        waiting.push({ ask, answer: (over) => settle({ ok: true, status: { ...base, defaultBranch: undefined, ...over } }), fail: () => settle({ ok: false, error: 'no answer' }) });
      })) as never);
      return waiting;
    };
    const reasons = () => [...container.querySelectorAll('[data-git-ship-reason]')].map((el) => el.textContent);
    const press = async (el: Element | null) => { await act(async () => { (el as HTMLButtonElement).click(); }); await flush(); };
    const inMenu = async (action: string) => {
      await press(container.querySelector('[data-git-ship-more]'));
      await press(container.querySelector(`[data-git-ship-item="${action}"]`));
    };
    afterEach(() => { bridge.shipStatus.mockImplementation(async () => ({ ok: true, status })); });

    it('Create PR asks the remote when it is pressed, then for the title', async () => {
      const remote = pressed();
      await mount({ defaultBranch: undefined });
      expect(bridge.shipStatus.mock.calls).toEqual([['/r']]);
      expect([primary().textContent, primary().disabled, reasons()]).toEqual(['Create PR', false, []]);
      await press(primary());
      expect(bridge.shipStatus.mock.calls).toEqual([['/r'], ['/r', true]]);
      expect([primary().textContent, primary().disabled]).toEqual(['Loading…', true]);
      expect(document.querySelector('[data-git-ship-text]')).toBeNull();
      await remote.answer({ defaultBranch: 'main', head: 'd'.repeat(40) });
      expect((document.querySelector('[data-git-ship-text]') as HTMLInputElement).value).toBe('feat: add x');
      // The PR is made from what the answer showed.
      await press(document.querySelector('[data-git-ship-submit]'));
      expect(bridge.shipCreatePr).toHaveBeenCalledWith('/r', 'feat: add x', { branch: 'feat/x', head: 'd'.repeat(40) });
    });

    it('keeps what a later read showed, and makes the PR from that', async () => {
      const remote = pressed();
      await mount({ defaultBranch: undefined });
      await press(primary());
      const before = { ...status, defaultBranch: 'main' };
      status = { ...status, head: 'e'.repeat(40), headSubject: 'feat: add y' };
      act(() => root.render(createElement(ShipButton, { repoPath: '/r', mergeActive: false, changeKey: 'moved' })));
      await flush();
      await remote.answer(before);
      expect((document.querySelector('[data-git-ship-text]') as HTMLInputElement).value).toBe('feat: add y');
      await press(document.querySelector('[data-git-ship-submit]'));
      expect(bridge.shipCreatePr).toHaveBeenCalledWith('/r', 'feat: add y', { branch: 'feat/x', head: 'e'.repeat(40) });
    });

    it('takes the answers in the order they were asked for', async () => {
      const waiting = eachAnswered();
      const show = async (changeKey: string) => { act(() => root.render(createElement(ShipButton, { repoPath: '/r', mergeActive: false, changeKey }))); await flush(); };
      await show('1');
      await waiting[0].answer({});
      // A read from before the press comes back first, with the commit that was there then.
      await show('2');
      await press(primary());
      expect(waiting.map((w) => w.ask)).toEqual([false, false, true]);
      await waiting[1].answer({ head: 'a'.repeat(40), headSubject: 'feat: before' });
      // One from after it comes back last: it cannot know what the remote told.
      await show('3');
      await waiting[2].answer({ defaultBranch: 'feat/x', head: 'b'.repeat(40), headSubject: 'feat: pressed' });
      expect([primary().disabled, reasons()]).toEqual([true, ['On the default branch']]);
      await waiting[3].answer({ dirty: 0 });
      expect([primary().disabled, reasons()]).toEqual([true, ['On the default branch']]);
      // The next one knows what is known here now, which is nothing: Create PR asks again.
      await show('4');
      await waiting[4].answer({});
      expect([primary().disabled, reasons()]).toEqual([false, []]);
      // Now the read from before the press is the last to come back.
      await show('5');
      await press(primary());
      await waiting[6].answer({ defaultBranch: 'feat/x' });
      await waiting[5].answer({ defaultBranch: 'main', dirty: 3 });
      expect([primary().textContent, primary().disabled, reasons()]).toEqual(['Create PR', true, ['On the default branch']]);
    });

    it('keeps a later read where the press itself gets no answer, and never one of another repository', async () => {
      const waiting = eachAnswered();
      const show = async (repoPath: string, changeKey = '') => { act(() => root.render(createElement(ShipButton, { repoPath, mergeActive: false, changeKey }))); await flush(); };
      await show('/r');
      await waiting[0].answer({});
      await press(primary());
      await show('/r', 'moved');
      await waiting[2].answer({ dirty: 1 });
      await waiting[1].fail();
      expect([primary().textContent, reasons()]).toEqual(['Commit', []]);
      // Pressed in the menu, away and back again before the answer.
      await inMenu('createPr');
      await show('/other');
      await waiting[4].answer({ ahead: 9 });
      expect(primary().textContent).toBe('Loading…');
      await show('/r');
      await waiting[3].answer({ dirty: 1, defaultBranch: 'feat/x' });
      expect([primary().textContent, reasons()]).toEqual(['Commit', ['Create PR: On the default branch']]);
    });

    it('leaves the focus with someone who went on elsewhere', async () => {
      const remote = pressed();
      await mount({ defaultBranch: undefined });
      const other = document.body.appendChild(document.createElement('input'));
      try {
        for (const stays of [true, false]) {
          await press(primary());
          if (stays) other.focus(); else other.blur();
          await remote.answer({ defaultBranch: 'main' });
          const dialog = document.querySelector('[data-testid="git-ship-createPr"]')!;
          expect(document.activeElement === other).toBe(stays);
          expect(dialog.contains(document.activeElement)).toBe(!stays);
          await press([...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Cancel') ?? null);
          act(() => root.render(createElement(ShipButton, { repoPath: '/r', mergeActive: false, refreshKey: stays ? 1 : 2 })));
          await flush();
        }
      } finally {
        other.remove();
      }
    });

    it('on the default branch the button says so after the press and is off', async () => {
      const remote = pressed();
      await mount({ defaultBranch: undefined });
      await press(primary());
      await remote.answer({ defaultBranch: 'feat/x' });
      expect(document.querySelector('[data-git-ship-text]')).toBeNull();
      expect([primary().textContent, primary().disabled, reasons()]).toEqual(['Create PR', true, ['On the default branch']]);
    });

    it('pressed in the menu it says beside the button why not, until the next step', async () => {
      const remote = pressed();
      await mount({ defaultBranch: undefined, dirty: 1 });
      await inMenu('createPr');
      await remote.answer({ defaultBranch: 'feat/x' });
      expect([primary().textContent, primary().disabled, reasons()]).toEqual(['Commit', false, ['Create PR: On the default branch']]);
      await press(primary());
      expect(document.querySelector('[data-testid="git-ship-commit"]')).not.toBeNull();
      expect(reasons()).toEqual([]);
    });

    it('a remote that does not tell can be asked again', async () => {
      const remote = pressed();
      await mount({ defaultBranch: undefined });
      await press(primary());
      await remote.answer({ defaultBranch: null });
      expect([primary().disabled, reasons()]).toEqual([true, ['The default branch is unknown']]);
      act(() => root.render(createElement(ShipButton, { repoPath: '/r', mergeActive: false, refreshKey: 1 })));
      await flush();
      expect([primary().textContent, primary().disabled, reasons()]).toEqual(['Create PR', false, []]);
    });

    it('a call that fails, or a repository left meanwhile, leaves the button ready', async () => {
      const remote = pressed();
      await mount({ defaultBranch: undefined });
      await press(primary());
      act(() => root.render(createElement(ShipButton, { repoPath: '/other', mergeActive: false })));
      await flush();
      await remote.answer({ defaultBranch: 'main' });
      expect([primary().textContent, primary().disabled]).toEqual(['Create PR', false]);
      expect(document.querySelector('[data-git-ship-text]')).toBeNull();
      bridge.shipStatus.mockImplementation((async (_repo: string, ask?: boolean) => { if (ask) throw new Error('gone'); return { ok: true, status }; }) as never);
      await press(primary());
      expect(reasons()).toEqual(['Could not read the branch']);
    });
  });

  it('conflicted files block Commit with the reason', async () => {
    await mount({ dirty: 2, conflicts: 1 });
    expect(primary().disabled).toBe(true);
    expect(container.querySelector('[data-git-ship-reason]')?.textContent).toBe('Conflicted files: resolve them first');
  });

  it('a failed status read shows a disabled button with the reason instead of nothing', async () => {
    bridge.shipStatus.mockResolvedValueOnce({ ok: false, error: 'fatal: not a git repository' });
    act(() => root.render(createElement(ShipButton, { repoPath: '/r', mergeActive: false })));
    await flush();
    expect(primary().disabled).toBe(true);
    expect(container.querySelector('[data-git-ship-reason]')?.textContent).toBe('Could not read the branch');
  });

  it('a status answer for the previous repo does not land on the new one', async () => {
    let releaseA!: (v: unknown) => void;
    bridge.shipStatus.mockImplementationOnce(() => new Promise((r) => { releaseA = r; }));
    act(() => root.render(createElement(ShipButton, { repoPath: '/a', mergeActive: false })));
    await flush();
    status = { ...base, ahead: 1 };
    act(() => root.render(createElement(ShipButton, { repoPath: '/b', mergeActive: false })));
    await flush();
    expect(primary().textContent).toBe('Push');
    await act(async () => { releaseA({ ok: true, status: { ...base, dirty: 5 } }); });
    await flush();
    expect(primary().textContent).toBe('Push');
  });
});
