import type { WebContents } from 'electron';
import { hostWindowOf, ownSizeOf } from '../browser-session/guestPage';
import { PhoneBrowserError } from '../../shared/phoneBrowserPreview';

const active = new Set<number>();

/** How one phone input takes a tab's input lock. Stream input only; absent, as before. */
export interface PhoneBrowserInputOptions {
  /** An overlapping input is `browser-input-busy` rather than the generic failure. */
  codeBusy?: boolean;
  /** Runs with the lock held, before anything focuses or raises the tab. */
  beforeFocus?: () => Promise<void>;
}

/** CDP text insertion requires focus even when Tab changed the active DOM node. */
export async function withPhoneBrowserInputFocus<T>(contents: WebContents, operation: () => Promise<T>, options: PhoneBrowserInputOptions = {}): Promise<T> {
  if (contents.isDestroyed()) throw new Error('Browser input unavailable');
  if (active.has(contents.id)) throw options.codeBusy ? new PhoneBrowserError('browser-input-busy') : new Error('Browser input unavailable');
  active.add(contents.id);
  let emulated = false;
  try {
    await options.beforeFocus?.();
    contents.focus();
    await contents.debugger.sendCommand('Page.bringToFront');
    const state = await contents.debugger.sendCommand('Runtime.evaluate', {
      expression: 'document.hasFocus()', returnByValue: true,
    }) as {result?:{value?:unknown}};
    if (state.result?.value !== true) {
      await contents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', {enabled:true});
      emulated = true;
    }
    return await operation();
  } finally {
    try {
      if (emulated && !contents.isDestroyed()) {
        await contents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', {enabled:false});
      }
    } finally { active.delete(contents.id); }
  }
}

/** Update Chromium's pointer hit-test target before dispatching a wheel event. */
export async function dispatchPhoneBrowserScroll(contents: WebContents, event: {x:number;y:number;deltaX:number;deltaY:number}): Promise<void> {
  await contents.debugger.sendCommand('Input.dispatchMouseEvent', {
    type:'mouseMoved',x:event.x,y:event.y,button:'none',buttons:0,
  });
  await contents.debugger.sendCommand('Input.dispatchMouseEvent', {type:'mouseWheel',...event});
}

/**
 * The entry one step back (-1) or forward (+1) in the guest's own history, or
 * null when there is none. `go` moves to that same entry only: the policy
 * check before it is asynchronous, so it refuses once the history has moved.
 */
export function phoneBrowserHistoryEntry(contents: WebContents, offset: -1 | 1): { url: string; go: () => void } | null {
  const history = contents.navigationHistory;
  // Null past either end at runtime, whatever the type says.
  const urlAt = (index: number) => (history.getEntryAtIndex(index) as { url?: unknown } | null)?.url;
  if (!history.canGoToOffset(offset)) return null;
  const index = history.getActiveIndex() + offset;
  const url = urlAt(index);
  if (typeof url !== 'string') return null;
  return {
    url,
    go: () => {
      if (contents.isDestroyed() || history.getActiveIndex() + offset !== index || urlAt(index) !== url) {
        throw new Error('Browser page changed; refresh before input');
      }
      history.goToIndex(index);
    },
  };
}

/** Read the real embedded widget bounds from wmux's renderer, not the web page. */
export async function phoneBrowserNativeBounds(contents: WebContents): Promise<{width:number;height:number}> {
  const own = ownSizeOf(contents);
  if (own) return { width: own.width / contents.getZoomFactor(), height: own.height / contents.getZoomFactor() };
  const host = hostWindowOf(contents)?.webContents;
  if (!host || host.isDestroyed()) throw new Error('Browser host unavailable');
  const bounds = await host.executeJavaScript(`(() => {
    for (const view of document.querySelectorAll('webview')) {
      try {
        if (view.getWebContentsId() === ${contents.id}) {
          const rect = view.getBoundingClientRect();
          return {width:rect.width,height:rect.height};
        }
      } catch {}
    }
    return null;
  })()`) as {width?:unknown;height?:unknown} | null;
  if (!bounds || typeof bounds.width !== 'number' || typeof bounds.height !== 'number' ||
      !Number.isFinite(bounds.width) || !Number.isFinite(bounds.height) || bounds.width <= 0 || bounds.height <= 0) throw new Error('Browser bounds unavailable');
  const scale = host.getZoomFactor() / contents.getZoomFactor();
  return {width:bounds.width * scale,height:bounds.height * scale};
}
