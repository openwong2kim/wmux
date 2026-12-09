// Adapted from stablyai/orca@f44bf463 (src/renderer/src/components/activity/inbox/use-activity-inbox-keyboard.ts), MIT
// Changed: letters matched on `e.code` and skipped while an IME composes;
// Home/End added; E archives (Backspace is not bound); focus moves at once.
//
// ─── The Inbox's row keys ──────────────────────────────────────────────────
//
// On a focused row: J/↓ and K/↑ move, Home/End jump to the ends, U toggles
// read, E archives and moves focus to the next row, X picks (Shift+X a
// range), Esc drops the picks, Shift+Esc marks all read. Enter is the row's
// own (it opens). The handler sits on the list element and acts only for a
// target inside it, with no Ctrl, ⌘ or Alt held and outside any text field,
// so a terminal never sees these keys and they never type into one.
import { useCallback } from 'react';
import type React from 'react';

export const INBOX_KEY_ATTR = 'data-inbox-key';

function rowOf(list: HTMLElement, key: string): HTMLElement | null {
  for (const el of list.querySelectorAll<HTMLElement>(`[${INBOX_KEY_ATTR}]`)) {
    if (el.getAttribute(INBOX_KEY_ATTR) === key) return el.querySelector<HTMLElement>('[data-inbox-row]');
  }
  return null;
}

export interface InboxKeyboardOptions {
  listRef: React.RefObject<HTMLElement | null>;
  /** Takes focus when archiving clears the last row, so focus stays in the panel. */
  fallbackFocusRef: React.RefObject<HTMLElement | null>;
  orderedKeys: readonly string[];
  onToggleRead: (key: string) => void;
  /** Archives the row; returns whether it left the list, so focus moves on. */
  onArchive: (key: string) => boolean;
  onPick: (key: string, range: boolean) => void;
  /** Opens the row's snooze choices, or unsnoozes a snoozed row. */
  onSnooze: (key: string) => void;
  /** Returns whether there were picks to drop, so Esc stays free otherwise. */
  onDropPicks: () => boolean;
  onMarkAllRead: () => void;
}

export function useInboxKeyboard(opts: InboxKeyboardOptions): (event: React.KeyboardEvent<HTMLElement>) => void {
  const { listRef, fallbackFocusRef, orderedKeys, onToggleRead, onArchive, onPick, onSnooze, onDropPicks, onMarkAllRead } = opts;
  return useCallback((event: React.KeyboardEvent<HTMLElement>) => {
    const target = event.target;
    const list = listRef.current;
    if (
      !(target instanceof Element) || !list || !list.contains(target)
      || event.metaKey || event.ctrlKey || event.altKey
      || event.nativeEvent.isComposing || event.key === 'Process'
      || target.closest('input, textarea, [contenteditable="true"], [contenteditable=""]')
    ) return;
    // Handled here, Esc never reaches the panel's own Esc (which closes it).
    if (event.key === 'Escape') {
      if (event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        onMarkAllRead();
      } else if (onDropPicks()) {
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }
    const key = target.closest(`[${INBOX_KEY_ATTR}]`)?.getAttribute(INBOX_KEY_ATTR) ?? null;
    if (key === null) return;
    const index = orderedKeys.indexOf(key);
    const moveTo = (next: string | undefined): void => {
      if (next !== undefined) rowOf(list, next)?.focus();
    };
    const code = event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End' ? event.key : event.code;
    switch (code) {
      case 'KeyJ':
      case 'ArrowDown':
        event.preventDefault();
        moveTo(orderedKeys[index + 1]);
        return;
      case 'KeyK':
      case 'ArrowUp':
        event.preventDefault();
        moveTo(orderedKeys[index - 1]);
        return;
      case 'Home':
        event.preventDefault();
        moveTo(orderedKeys[0]);
        return;
      case 'End':
        event.preventDefault();
        moveTo(orderedKeys[orderedKeys.length - 1]);
        return;
      case 'KeyU':
        event.preventDefault();
        onToggleRead(key);
        return;
      case 'KeyX':
        event.preventDefault();
        onPick(key, event.shiftKey);
        return;
      case 'KeyS':
        event.preventDefault();
        onSnooze(key);
        return;
      case 'KeyE': {
        event.preventDefault();
        const next = orderedKeys[index + 1] ?? orderedKeys[index - 1];
        if (!onArchive(key)) return;
        if (next === undefined) fallbackFocusRef.current?.focus({ preventScroll: true });
        else moveTo(next);
        return;
      }
    }
  }, [listRef, fallbackFocusRef, orderedKeys, onToggleRead, onArchive, onPick, onSnooze, onDropPicks, onMarkAllRead]);
}
