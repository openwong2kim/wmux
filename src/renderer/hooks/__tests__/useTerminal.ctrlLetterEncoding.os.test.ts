import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Source-level regression locks for the #1228 review fixes (C1 + C2):
 *
 * C1 — keyboard-protocol negotiation state is liveness-scoped and survives
 * pane park/re-adoption. A terminal adopted after a restructure must seed
 * `keyboardRef` from the state its previous mount parked (else a live Codex
 * falls back to LF, #1152), and the state must reset when process-truth /
 * OSC 133 says the foreground command died (else a Codex that armed win32
 * input mode without resetting it leaves junk encoding for the next app,
 * same staleness class as #1210).
 *
 * C2 — every directly-written control byte (newline, Escape, disabled
 * shortcut ctrl, catch-all ctrl) feeds `noteUserKeystroke`, so the interrupt
 * observer, resume-hint retraction, and input scheduler all see it. Before
 * this, direct writes fed only the dead-input watchdog and a directly-written
 * Ctrl+C skipped the renderer interrupt edge.
 *
 * jsdom can't faithfully run xterm's custom key handler, so like the
 * macCtrlPassthrough lock we pin the source.
 */

const SRC = readFileSync(
  path.resolve(process.cwd(), 'src/renderer/hooks/useTerminal.ts'),
  'utf8',
);

const handlerStart = SRC.indexOf('attachCustomKeyEventHandler');
const handlerEnd = SRC.indexOf('// Right-click behavior', handlerStart);
const HANDLER = SRC.slice(handlerStart, handlerEnd);

describe('useTerminal ctrl-letter encoding + keyboard-state lifecycle (source-level lock)', () => {
  it('locates the custom key event handler', () => {
    expect(handlerStart).toBeGreaterThan(-1);
    expect(handlerEnd).toBeGreaterThan(handlerStart);
  });

  it('Ctrl+C copy branch is matched before the catch-all SIGINT encoder', () => {
    // Copy-with-selection must win: if the catch-all resolveCtrlLetterByte ran
    // first, a selected Ctrl+C would send 0x03 and never copy.
    const copyBranch = HANDLER.indexOf("resolveCtrlLetterByte(e) === '\\x03'");
    const catchAll = HANDLER.indexOf('const ctrlByte = resolveCtrlLetterByte(e)');
    expect(copyBranch).toBeGreaterThan(-1);
    expect(catchAll).toBeGreaterThan(-1);
    expect(copyBranch).toBeLessThan(catchAll);
  });

  it('the catch-all ctrl write runs the keystroke side effects', () => {
    // #1228 C2: the SIGINT path (Dvorak Ctrl+C, #1227) must feed the
    // interrupt observer via noteUserKeystroke, not just the watchdog.
    expect(HANDLER).toMatch(
      /if \(ctrlByte\) \{\s*e\.preventDefault\(\);\s*window\.electronAPI\.pty\.write\(ptyId, ctrlLetterForPane\(ctrlByte\)\);\s*noteUserKeystroke\(ctrlByte\);\s*return false;/,
    );
  });

  it('Ctrl+Break goes only to a pane whose shell takes it, while something runs, after every shortcut check', () => {
    const branch = HANDLER.indexOf('if (isCtrlBreak(e) && ctrlBreakPanes.has(ptyId) && !atPromptRef.current) {');
    expect(branch).toBeGreaterThan(HANDLER.indexOf('customKeybindings.some((kb) => kb.key === combo)'));
    expect(branch).toBeGreaterThan(HANDLER.indexOf('resolveShortcut(e, bindings)'));
    expect(SRC.split('CTRL_BREAK_WIN32').length - 1).toBe(3); // the import, the write and its side effects
    // The panes are learned on a Windows host only.
    expect(SRC).toMatch(/if \(hostPlatform\(\) === 'win32'\) learnPtyShells\(ptyId\);/);
    expect(SRC.match(/learnPtyShells\(ptyId\);/g)).toHaveLength(1);
  });

  it('Windows Ctrl+Alt+letter is written after every shortcut check (#2136)', () => {
    // xterm drops the chord on Windows (AltGr rule), so wmux writes ESC + the
    // control byte. Shortcuts, the prefix key and custom keybindings must win
    // first, and the write runs the keystroke side effects.
    const branch = HANDLER.indexOf('const ctrlAltBytes = resolveCtrlAltLetterBytes(e, xtermIsWindows);');
    expect(branch).toBeGreaterThan(-1);
    expect(branch).toBeGreaterThan(HANDLER.indexOf('resolveShortcut(e, bindings)'));
    expect(branch).toBeGreaterThan(HANDLER.indexOf('isPrefixTrigger(e,'));
    expect(branch).toBeGreaterThan(HANDLER.indexOf('customKeybindings.some((kb) => kb.key === combo)'));
    // Ahead of the kitty step-aside: xterm would drop the chord even there.
    expect(branch).toBeLessThan(HANDLER.lastIndexOf('if (xtermEncodesKey(e, kittyNegotiated())) return true;'));
    expect(HANDLER).toMatch(
      /if \(ctrlAltBytes\) \{\s*e\.preventDefault\(\);\s*window\.electronAPI\.pty\.write\(ptyId, ctrlAltBytes\);\s*noteUserKeystroke\(ctrlAltBytes\);\s*return false;/,
    );
    expect(SRC).toMatch(/const xtermIsWindows = navigator\.platform\.startsWith\('Win'\);/);
  });

  it('released-shortcut branch encodes the logical ctrl byte before returning true', () => {
    // #1152 / #1455: a built-in switched off or moved in Settings must reach
    // the PTY as a control byte, not bubble dead. resolveCtrlLetterByte runs
    // before the return.
    const guard = SRC.indexOf('resolveShortcut(e, defaultShortcutBindings()) !== null');
    const encode = SRC.indexOf('const releasedCtrl = resolveCtrlLetterByte(e);', guard);
    const passThrough = SRC.indexOf('return true;', encode);
    expect(guard).toBeGreaterThan(-1);
    expect(encode).toBeGreaterThan(guard);
    expect(passThrough).toBeGreaterThan(encode);
  });

  it('all eight direct-write sites feed noteUserKeystroke (C2)', () => {
    // Helper definition lives before attachCustomKeyEventHandler, so exactly
    // the eight call sites (newline, Escape, released ctrl, stale-Meta text
    // (#1950), ⌘Backspace line delete, Windows Ctrl+Alt+letter, Ctrl+Break,
    // catch-all ctrl) are inside the handler slice.
    const calls = HANDLER.match(/noteUserKeystroke\(/g) ?? [];
    expect(calls.length).toBe(8);
    expect(HANDLER).toMatch(/noteUserKeystroke\(staleMetaText\);/);
    expect(HANDLER).toMatch(/noteUserKeystroke\(ctrlAltBytes\);/);
    expect(HANDLER).toMatch(/noteUserKeystroke\(lineDeleteByte\);/);
    expect(HANDLER).toMatch(/noteUserKeystroke\(newlineByte\);/);
    expect(HANDLER).toMatch(/noteUserKeystroke\(escapeByte\);/);
    expect(HANDLER).toMatch(/noteUserKeystroke\(releasedCtrl\);/);
    expect(HANDLER).toMatch(/noteUserKeystroke\(CTRL_BREAK_WIN32\);/);
    expect(HANDLER).toMatch(/noteUserKeystroke\(ctrlByte\);/);
  });

  it('Shift+Enter falls back to LF when the pane never negotiated a protocol (#1152)', () => {
    expect(HANDLER).toMatch(/shiftEnterFallback:\s*'lf'/);
    expect(HANDLER).not.toMatch(/shiftEnterFallback:\s*'csi-u'/);
  });

  it('Escape is encoded from keyboard protocol and written directly, not only on IME 229 (#1152)', () => {
    expect(HANDLER).toMatch(/isBareEscape\(e\)/);
    expect(HANDLER).toMatch(/encodeEscape\(keyboardRef\.current\)/);
    expect(HANDLER).not.toMatch(/e\.keyCode === 229/);
  });

  it('an adopted terminal seeds keyboard state from the parked WeakMap (C1)', () => {
    // Seeding is refused when the pane's foreground command is known dead at
    // adopt time — the alive→dead edge can fire inside the park→adopt window
    // where no subscription observes it, so the seed keys on the same
    // liveness the reset uses.
    expect(SRC).toMatch(
      /const parkedKnownGone = seedState\.agentAliveByPtyId\[ptyId\] === false/,
    );
    expect(SRC).toMatch(
      /\|\| seedState\.commandRunningByPtyId\[ptyId\] === false/,
    );
    expect(SRC).toMatch(
      /adopted && !parkedKnownGone\s*\n\s*\? parkedKeyboardByTerminal\.get\(terminal\) \?\? INITIAL_REMOTE_KEYBOARD_STATE/,
    );
    expect(SRC).toMatch(/parkedKeyboardByTerminal\.set\(terminal, keyboardRef\.current\)/);
  });

  it('keyboard state resets when the foreground command or agent dies (C1)', () => {
    // Process-truth (agentAliveByPtyId) and OSC 133 (commandRunningByPtyId)
    // alive→dead edges are the same ones #1210 clears agent identity on.
    expect(SRC).toMatch(
      /commandRunningByPtyId\[ptyId\], prev\.commandRunningByPtyId\[ptyId\]/,
    );
    expect(SRC).toMatch(
      /agentAliveByPtyId\[ptyId\], prev\.agentAliveByPtyId\[ptyId\]/,
    );
    expect(SRC).toMatch(/parkedKeyboardByTerminal\.delete\(terminal\)/);
  });

  it('the liveness subscription is torn down on unmount, park or dispose (C1)', () => {
    const park = SRC.indexOf('parkTerminal(ptyId, terminal, parkElement, disposeTerminal);');
    const unsub = SRC.indexOf('unsubscribeKeyboardLiveness();', park);
    const tail = SRC.indexOf('terminalRef.current = null;', unsub);
    expect(park).toBeGreaterThan(-1);
    expect(unsub).toBeGreaterThan(park);
    expect(tail).toBeGreaterThan(unsub);
  });
});
