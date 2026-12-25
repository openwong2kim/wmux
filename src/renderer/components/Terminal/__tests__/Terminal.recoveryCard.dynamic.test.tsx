// @vitest-environment jsdom
//
// The card of a pane that could not start: what it says and offers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

type Failed = (message: string | null, info?: { cwdMissing?: boolean; driveSilent?: boolean }) => void;
const hook = vi.hoisted(() => ({ failed: undefined as Failed | undefined }));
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
      retryConnection: vi.fn(),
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

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('the card of a pane that could not start', () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    host = document.createElement('div');
    root = createRoot(host);
    act(() => root.render(<TerminalComponent ptyId="p-1" shell="pwsh.exe" cwd={'Z:\\repo'} />));
  });
  afterEach(() => act(() => root.unmount()));
  const card = (): string[] => [...host.querySelectorAll('[role="alert"] p, [role="alert"] button')].map((e) => e.textContent ?? '');
  const SILENT = 'Z:\\repo is not available: its drive does not answer.';

  it('says that it starts by itself while its drive does not answer', () => {
    act(() => hook.failed?.(SILENT, { cwdMissing: true, driveSilent: true }));
    expect(card()).toEqual([SILENT, 'Your session and saved scrollback are retained. This pane starts by itself once the drive answers.', 'Retry connection', 'Start fresh in home']);
  });

  it('says no such thing of any other failure, and goes when the pane is back', () => {
    act(() => hook.failed?.(SILENT, { cwdMissing: true, driveSilent: true }));
    act(() => hook.failed?.('WSL recovery failed', { cwdMissing: false }));
    expect(card()).toEqual(['WSL recovery failed', 'Your session and saved scrollback are retained.', 'Retry connection']);
    act(() => hook.failed?.(null));
    expect(card()).toEqual([]);
  });
});
