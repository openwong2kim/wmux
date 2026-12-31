// The key that opens and closes the worker's terminal beside a bot's chat
// (keymap `toggleBotsTerminal`). It is the page's only while a chat with a
// terminal or a waiting task is on the screen: anywhere else, a worker-less
// chat included, it is no shortcut: a custom keybinding on it runs, and a pane
// gets no ^T from it (useKeyboard, useTerminal).
let source: (() => (() => void) | null) | null = null;

/** The open chat's toggle, read at the press; returns the way to take it back. */
export function onToggleBotsTerminal(read: () => (() => void) | null): () => void {
  source = read;
  return () => { if (source === read) source = null; };
}

/** What the key does now, or null: it is not the page's. */
export const botsTerminalToggle = (): (() => void) | null => source?.() ?? null;
