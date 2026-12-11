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
  open.mockClear();
  useStore.setState({ linkWarning: null, linkWarningEnabled: true, remoteLinkWarningEnabled: true });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(<LinkWarningDialog />));
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const show = (kind: LinkWarningKind) => act(() => useStore.getState().showLinkWarning({ href: HREF, kind, open }));
const press = (id: string) => act(() => byId(id)!.click());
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
    press('link-warning-open');
    expect(open).toHaveBeenCalledTimes(1);
    expect(settings()).toEqual([true, true]);
    expect(byId('link-warning')).toBeNull();
  });

  it.each([
    ['local', [false, true]],
    ['remote', [true, false]],
  ] as const)('"Don\'t show again" on a %s link turns off only that warning', (kind, expected) => {
    show(kind);
    press('link-warning-dont-show');
    press('link-warning-open');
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

  it('starts the next warning with the box unticked', () => {
    show('local');
    press('link-warning-dont-show');
    press('link-warning-cancel');
    show('local');
    expect(byId('link-warning-dont-show')!.getAttribute('aria-checked')).toBe('false');
  });
});
