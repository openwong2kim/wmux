// @vitest-environment jsdom
//
// #3547 PR 2 — a <webview> swallows dragover, so while a tab is being dragged
// the browser panel lays a transparent shield over it; the pane under it can
// then take the drop. The shield is there only during the drag, so the page is
// never blocked otherwise.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import BrowserPanel from '../BrowserPanel';
import { useStore } from '../../../stores';

const act = React.act;
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  act(() => { useStore.setState({ locale: 'en', tabMoveDragActive: false }); });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(React.createElement(BrowserPanel, {
      surfaceId: 'surf-s',
      workspaceId: 'ws-test',
      initialUrl: 'https://example.com',
      partition: 'persist:wmux-default',
      isActive: true,
      onClose: vi.fn(),
    }));
  });
});

afterEach(() => {
  act(() => { root.unmount(); });
  container.remove();
  act(() => { useStore.setState({ tabMoveDragActive: false }); });
});

const shield = () => container.querySelector<HTMLElement>('[data-tab-drag-shield]');

describe('BrowserPanel tab-drag shield', () => {
  it('covers the webview only while a tab drag is active', () => {
    const webview = container.querySelector('webview[data-surface-id="surf-s"]');
    expect(webview).not.toBeNull();
    expect(shield()).toBeNull();

    act(() => { useStore.getState().setTabMoveDragActive(true); });
    expect(shield()).not.toBeNull();
    // Over the webview, in the same positioned container, with no fill.
    expect(shield()!.parentElement).toBe(webview!.parentElement);
    expect(shield()!.className).toContain('absolute');
    expect(shield()!.className).toContain('inset-0');
    expect(shield()!.style.zIndex).toBe('10');
    expect(shield()!.style.backgroundColor).toBe('');
    expect(shield()!.getAttribute('aria-hidden')).toBe('true');

    act(() => { useStore.getState().setTabMoveDragActive(false); });
    expect(shield()).toBeNull();
  });
});
