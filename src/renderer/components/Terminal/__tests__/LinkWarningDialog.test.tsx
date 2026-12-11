// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import LinkWarningDialog from '../LinkWarningDialog';
import { useStore } from '../../../stores';
import type { LinkWarningKind } from '../../../stores/slices/uiSlice';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const HREF = 'https://example.com/a';
let container: HTMLDivElement;
let root: Root;
const open = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  open.mockClear();
  useStore.setState({ linkWarning: null, linkWarningEnabled: true, remoteLinkWarningEnabled: true });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(<LinkWarningDialog />));
});
afterEach(() => { act(() => root.unmount()); container.remove(); vi.useRealTimers(); });

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const show = (kind: LinkWarningKind) => act(() => useStore.getState().showLinkWarning({ href: HREF, kind, open }));
const press = (id: string) => act(() => byId(id)!.click());
const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
/** Open ignores clicks just after the dialog appears; wait that out. */
const pressOpen = () => { wait(400); press('link-warning-open'); };
const settings = () => {
  const s = useStore.getState();
  return [s.linkWarningEnabled, s.remoteLinkWarningEnabled];
};

describe('LinkWarningDialog', () => {
  it('renders nothing until a link asks', () => {
    expect(byId('link-warning')).toBeNull();
  });

  it('shows the exact destination', () => {
    show('local');
    expect(byId('link-warning')!.textContent).toContain(HREF);
  });

  it('sits above the floating pane, which is at z-index 200', () => {
    show('local');
    expect(byId('link-warning')!.parentElement!.className).toContain('z-[var(--z-modal-top)]');
  });

  it('gives Cancel the initial focus, so Enter opens nothing', () => {
    show('local');
    expect(document.activeElement).toBe(byId('link-warning-cancel'));
  });

  it('Open without the box leaves both warnings on', () => {
    show('local');
    pressOpen();
    expect(open).toHaveBeenCalledTimes(1);
    expect(settings()).toEqual([true, true]);
    expect(byId('link-warning')).toBeNull();
  });

  it.each([
    ['local', "Don't show again for local terminals"],
    ['remote', "Don't show again for remote machine panes"],
  ] as const)('the checkbox on a %s link says what it turns off', (kind, label) => {
    show(kind);
    expect(byId('link-warning-dont-show')!.closest('label')!.textContent).toBe(label);
  });

  it.each([
    ['local', [false, true]],
    ['remote', [true, false]],
  ] as const)('"Don\'t show again" on a %s link turns off only that warning', (kind, expected) => {
    show(kind);
    press('link-warning-dont-show');
    pressOpen();
    expect(open).toHaveBeenCalledTimes(1);
    expect(settings()).toEqual(expected);
  });

  it('Cancel with the box ticked saves and opens nothing', () => {
    show('local');
    press('link-warning-dont-show');
    press('link-warning-cancel');
    expect(open).not.toHaveBeenCalled();
    expect(settings()).toEqual([true, true]);
    expect(byId('link-warning')).toBeNull();
  });

  it('ignores Open right after appearing, so a double-click cannot confirm', () => {
    show('local');
    press('link-warning-dont-show');
    press('link-warning-open');
    wait(399);
    press('link-warning-open');
    expect(open).not.toHaveBeenCalled();
    expect(settings()).toEqual([true, true]);
    expect(byId('link-warning')).not.toBeNull();
    wait(1);
    press('link-warning-open');
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('does not look disabled while it ignores clicks', () => {
    show('local');
    expect(byId('link-warning-open')!.hasAttribute('disabled')).toBe(false);
  });

  it('starts the delay again for the next warning', () => {
    show('local');
    wait(400);
    press('link-warning-cancel');
    show('local');
    press('link-warning-open');
    expect(open).not.toHaveBeenCalled();
  });

  it('opens synchronously inside the click', () => {
    show('local');
    wait(400);
    act(() => {
      byId('link-warning-open')!.click();
      expect(open).toHaveBeenCalledTimes(1);
    });
  });

  it('Cancel works at once', () => {
    show('local');
    press('link-warning-cancel');
    expect(byId('link-warning')).toBeNull();
  });

  it('Escape cancels at once', () => {
    show('local');
    act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(byId('link-warning')).toBeNull();
    expect(open).not.toHaveBeenCalled();
  });

  it('a backdrop click cancels at once', () => {
    show('local');
    act(() => { byId('link-warning')!.parentElement!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
    expect(byId('link-warning')).toBeNull();
    expect(open).not.toHaveBeenCalled();
  });

  it('shows the whole host on its own line above the full address', () => {
    const host = `login.example.com.${'a'.repeat(60)}.evil.test:8443`;
    const href = `https://${host}/${'p'.repeat(300)}`;
    act(() => useStore.getState().showLinkWarning({ href, kind: 'local', open }));
    const line = byId('link-warning-host')!;
    expect(line.textContent).toBe(host);
    expect(line.className).toContain('break-all');
    expect(line.className).not.toMatch(/truncate|ellipsis|line-clamp|overflow-/);
    const url = byId('link-warning-url')!;
    expect(url.textContent).toBe(href);
    expect(line.compareDocumentPosition(url) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('starts the next warning with the box unticked', () => {
    show('local');
    press('link-warning-dont-show');
    press('link-warning-cancel');
    show('local');
    expect(byId('link-warning-dont-show')!.getAttribute('aria-checked')).toBe('false');
  });
});
