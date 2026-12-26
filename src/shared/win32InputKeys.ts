// win32-input-mode key records (`CSI Vk ; Sc ; Uc ; Kd ; Cs ; Rc _`), shared
// by every process that writes keys into a ConPTY pane.
//
// ConPTY asks its terminal for win32-input-mode (`CSI ? 9001 h`) at the start
// of every session on Windows. Measured on Claude Code 2.1.293 (#1915): a lone
// `\x1b` written to such a pane left the AskUserQuestion picker and the Bash
// permission dialog on screen, while the record pair below closed both at
// once. The likely reason (inferred, not observed) is that a bare ESC is
// ambiguous to conhost's input parser, which may hold it as the first byte of
// an escape sequence. Note the desktop's measurement that a bare ESC does
// interrupt a RUNNING turn (renderer/terminal/escapeKeys.ts, #1373): both
// results stand, and this file does not explain the difference.
//
// Each constant is a key-down record followed by the matching key-up record
// (Kd = 0, Uc = 0), the shape a terminal in win32-input-mode sends.

/** Escape: VK_ESCAPE 27, scan 1, Unicode 27, no modifiers. */
export const ESCAPE_WIN32 = '\x1b[27;1;27;1;0;1_\x1b[27;1;0;0;0;1_';

/** Ctrl+Break: VK_CANCEL 3, scan 70, no character, left Ctrl held. No byte stands for this key. */
export const CTRL_BREAK_WIN32 = '\x1b[3;70;0;1;8;1_\x1b[3;70;0;0;8;1_';
