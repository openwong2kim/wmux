// @vitest-environment jsdom
//
// The card of a pane that could not start: what it says and offers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ReconnectSettleInfo } from '../../../hooks/reconnectPtyWithRetry';

type Failed = (message: string | null, info?: ReconnectSettleInfo) => void;
const hook = vi.hoisted(() => ({ failed: undefined as Failed | undefined, retry: vi.fn() }));
vi.mock('../../../hooks/useTerminal', () => ({
  useTerminal: (_ref: unknown, options: { onRecoveryError?: Failed }) => {
    hook.failed = options.onRecoveryError;
    return {
      terminal: { current: null },
      terminalInstance: null,
      fit: vi.fn(),
      searchAddonRef: { current: null },
      findNext: vi.fn(),
      findPrevious: vi.fn(),
      clearSearch: vi.fn(),
      getScrollPosition: () => 0,
      scrollToLine: vi.fn(),
      retryConnection: hook.retry,
    };
  },
  copySelectionWithFeedback: vi.fn(),
  getPaneSyncUi: () => null,
  subscribePaneSyncUi: () => (): void => undefined,
}));
vi.mock('../SearchBar', () => ({ default: () => null }));
vi.mock('../ViCopyMode', () => ({ default: () => null }));
vi.mock('../BookmarkIndicator', () => ({ default: () => null }));
vi.mock('../ContextMenu', () => ({ default: () => null }));
vi.mock('../ScrollToBottomButton', () => ({ default: () => null }));

import TerminalComponent from '../Terminal';
import { loadLocale, setLocale } from '../../../i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('the card of a pane that could not start', () => {
  let host: HTMLDivElement;
  let root: Root;
  const promote = vi.fn();
  beforeEach(() => {
    promote.mockReset();
    hook.retry.mockReset();
    (window as unknown as { electronAPI: unknown }).electronAPI = { pty: { promote } };
    host = document.createElement('div');
    root = createRoot(host);
    act(() => root.render(<TerminalComponent ptyId="p-1" shell="pwsh.exe" cwd={'Z:\\repo'} />));
  });
  afterEach(() => {
    act(() => root.unmount());
    act(() => setLocale('en'));
  });
  const row = () => host.querySelector<HTMLElement>('.wmux-recovery-card .ui-notice');
  const card = (): string[] => [...row()?.querySelectorAll('p, button') ?? []].map((e) => e.textContent ?? '');
  const fails = (message: string | null, info?: ReconnectSettleInfo) => act(() => hook.failed?.(message, info));
  /** What the background process, or the distribution, says: in English. */
  const RAW = 'Z:\\repo is not available: technical words.';
  const KEPT = "This pane's conversation and scrollback are kept.";
  const HOME = 'Start fresh in home folder';

  /** Each reason, what the card says, and whether the pane tries again by itself. */
  const REASONS: Array<[string, ReconnectSettleInfo, string[], boolean]> = [
    ['a drive that does not answer', { cwdMissing: true, drive: 'silent', folder: 'Z:\\repo' },
      ['Z:\\repo is not available. Its drive does not answer.', `${KEPT} It starts by itself once the drive answers.`, 'Retry', HOME], true],
    ['a drive that is not connected', { cwdMissing: true, drive: 'missing', folder: 'Z:\\repo' },
      ['Z:\\repo is not available. Its drive is not connected.', `${KEPT} It starts by itself once the drive is connected.`, 'Retry', HOME], true],
    ['a folder that is gone from its distribution', { cwdMissing: true, folder: '/home/me/x' },
      ['/home/me/x no longer exists.', KEPT, 'Retry', HOME], false],
    ['a terminal wmux has no time for', { rateLimited: true }, ['wmux is busy and has not reattached this terminal yet.', KEPT, 'Retry'], true],
    ['a session that has not answered', { unconfirmed: true }, ['wmux has not reattached this terminal yet.', KEPT, 'Retry'], true],
  ];

  it.each(REASONS)('tells of %s in its own words', (_name, info, words, byItself) => {
    fails(RAW, info);
    expect(card()).toEqual(words);
    // Quiet where nothing is asked of the person.
    expect([row()?.dataset.tone, row()?.getAttribute('role')]).toEqual(byItself ? ['neutral', 'status'] : ['warning', 'alert']);
  });

  it('leaves no English on it in a window that is not', async () => {
    await act(async () => { await loadLocale('ko'); setLocale('ko'); });
    for (const [, info] of REASONS) {
      fails(null);
      fails(RAW, info);
      expect(card().join(' ').replace(info.folder ?? '', '').replaceAll('wmux', '')).not.toMatch(/[a-z]{2}/i);
      expect(card()).toContain('다시 시도');
    }
  });

  it('shows what was reported where it does not know the reason, and goes when the pane is back', () => {
    fails('The distribution "Ubuntu" is not installed.', { cwdMissing: false });
    expect(card()).toEqual(['This terminal could not start.', 'The distribution "Ubuntu" is not installed.', KEPT, 'Retry']);
    // An older background process names no folder.
    fails(RAW, { cwdMissing: true });
    expect(card()).toEqual(['This terminal could not start.', RAW, KEPT, 'Retry', HOME]);
    fails(null);
    expect(card()).toEqual([]);
  });

  it('opens the home folder only when told to, and keeps that way open when it fails', async () => {
    fails(RAW, { cwdMissing: true, drive: 'silent', folder: 'Z:\\repo' });
    const [retry, home] = row()?.querySelectorAll('button') ?? [];
    expect([retry.className, home.className].map((c) => /ui-btn-(\w+)/.exec(c)?.[1])).toEqual(['secondary', 'ghost']);
    promote.mockResolvedValue({ success: false, error: 'no more sessions' });
    await act(async () => { home.click(); });
    expect(promote.mock.calls).toEqual([['p-1', { fresh: true }]]);
    expect(card()).toEqual(['This terminal could not start.', 'no more sessions', KEPT, 'Retry', HOME]);
  });

  it('offers after a Retry that fails what it offered before', async () => {
    const retry = async () => { await act(async () => { row()?.querySelector('button')?.click(); }); };
    hook.retry.mockRejectedValue('no answer');
    fails(RAW, { cwdMissing: true, drive: 'silent', folder: 'Z:\\repo' });
    await retry();
    expect(card()).toEqual(['This terminal could not start.', 'no answer', KEPT, 'Retry', HOME]);
    fails(RAW, { unconfirmed: true });
    await retry();
    expect(card()).toEqual(['This terminal could not start.', 'no answer', KEPT, 'Retry']);
    expect(hook.retry).toHaveBeenCalledTimes(2);
  });
});
