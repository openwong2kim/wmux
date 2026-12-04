// @vitest-environment jsdom
// @wmux-lane unit — the platform is a faked electronAPI field and the preview is pure, so the host OS cannot change the result.
//
// #3574 — on Windows a batch-file launcher (`codex.cmd`) is handed the prompt
// file's path, not its text, so the dialog previews that form, not `$(cat …)`.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createElement, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import FanOutDialog from '../FanOutDialog';
import { useStore } from '../../../stores';

let container: HTMLDivElement;
let root: Root;
const win = window as unknown as { electronAPI?: unknown };
let savedApi: unknown;

beforeEach(() => {
  localStorage.clear();
  savedApi = win.electronAPI;
  win.electronAPI = { platform: 'win32' };
  useStore.setState({ defaultShell: 'powershell' });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(createElement(FanOutDialog, { onClose: vi.fn() })));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  win.electronAPI = savedApi;
});

const q = <T extends HTMLElement>(id: string): T | null => container.querySelector(`[data-testid="${id}"]`);
const preview = (): string => q('fanout-command-preview')?.textContent ?? '';

function setValue(id: string, value: string, proto: typeof HTMLInputElement | typeof HTMLTextAreaElement): void {
  const el = q<HTMLInputElement | HTMLTextAreaElement>(id) as HTMLInputElement | HTMLTextAreaElement;
  const setter = Object.getOwnPropertyDescriptor(proto.prototype, 'value')?.set;
  act(() => {
    setter?.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('FanOutDialog launch preview on Windows', () => {
  it('previews the prompt file path for a batch launcher and Get-Content for an exe', () => {
    setValue('fanout-prompt', 'do the thing', HTMLTextAreaElement);
    setValue('fanout-agent', 'codex.cmd', HTMLInputElement);
    expect(preview()).toBe('codex.cmd "Read your task from this file and follow it: <prompt file>"');
    setValue('fanout-agent', 'claude', HTMLInputElement);
    expect(preview()).toBe(`claude "$(Get-Content -Raw -Encoding UTF8 -LiteralPath '<prompt file>' | …)"`);
  });
});
