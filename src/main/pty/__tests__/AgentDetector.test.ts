import { describe, it, expect, vi, afterEach } from 'vitest';
import { AgentDetector, CRITICAL_REPEAT_WINDOW_MS, CRITICAL_SEEN_MAX } from '../AgentDetector';
import { hasElevatedRisk } from '../../../shared/criticalPatterns';
import piCapture from './fixtures/pi-1.4.0-capture.json';

describe('AgentDetector', () => {
  // Helper: feed both banner AND prompt to open the Claude compound gate (#850).
  // Uses `bypass permissions on` as the gate-opening prompt so that
  // `shift+tab to cycle` tests can still emit without dedup collision.
  // Resets emission state after gate open so all patterns are fresh.
  function claudeGated() {
    const det = new AgentDetector();
    const cb = vi.fn();
    det.onEvent(cb);
    det.feed('Claude Code v2.1.172\n');        // banner signal
    det.feed('  bypass permissions on\n');     // prompt signal → gate opens
    det.resetEmissionState();
    cb.mockClear();
    return { det, cb };
  }

  describe('#1392 — versioned splash opens the gate without a permission footer', () => {
    // `claude --permission-mode default` draws no `bypass permissions on` /
    // `shift+tab to cycle` footer, so the compound gate's prompt signal never
    // arrives. The launch splash (logo glyphs + `Claude Code v…` on one row)
    // is product chrome that stands in for both signals.
    // The row as Claude Code 2.1.274 actually paints it (captured from a live
    // pane's PTY buffer): OSC title, cursor-home, colour, the logo glyphs, a
    // CHA move (`ESC[12G`) instead of spaces, bold, the name, another CHA,
    // then the version. No whitespace survives the ANSI strip.
    const SPLASH = "\r\n\u001b7\u001b[r\u001b8\u001b[?25h\u001b[?25l\u001b[?2004h\u001b[?2031h\u001b[?1004h\u001b[>0q\u001b[?u\u001b[c\u001b[>4m\u001b[<u\u001b[?1004l\u001b[?2031l\u001b[?2004l\u001b[?2004h\u001b[?2031h\u001b[?1004h\u001b[?1049h\u001b[2J\u001b[H\u001b[?1000h\u001b[?1002h\u001b[?1003h\u001b[?1006h\u001b[?25l\u001b]0;\u2733 Claude Code\u0007\u001b[H\r\u001b[1B\u001b[38;2;215;119;87m \u2590\u001b[48;2;0;0;0m\u259b\u2588\u2588\u2588\u259b\u2588\u001b[12G\u001b[39m\u001b[49m\u001b[1mClaude Code\u001b[24G\u001b[22m\u001b[38;2;153;153;153mv2.1.274" + '\n';

    it('splash line alone activates Claude Code', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      det.feed(SPLASH);
      expect(det.getLastAgent()).toBe('Claude Code');
      expect(cb.mock.calls.map((c: unknown[]) => (c[0] as { status: string }).status)).toContain('running');
    });

    it('a plainly spaced splash (older builds / other terminals) counts too', () => {
      const det = new AgentDetector();
      det.feed(' \u2590\u259b\u2588\u2588\u2588\u259b\u2588   Claude Code v2.1.172\n');
      expect(det.getLastAgent()).toBe('Claude Code');
    });

    it('a versioned banner WITHOUT the logo glyphs stays banner-only (#850 contract)', () => {
      const det = new AgentDetector();
      det.feed('Claude Code v2.1.274\n');          // a README / changelog / cat line
      det.feed('# Claude Code v2.1.274 release\n');
      expect(det.getLastAgent()).toBeNull();
    });

    it('a source line quoting the splash does not open the gate', () => {
      const det = new AgentDetector();
      det.feed("const SPLASH = ' \u2590\u259b\u2588 Claude Code v2.1.274';\n");
      expect(det.getLastAgent()).toBeNull();
    });
  });

  describe('agent status emission', () => {
    it('compound gate: banner + prompt together emit running then waiting', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      det.feed('Claude Code v2.1.172\n');        // banner only — no emit
      expect(cb).not.toHaveBeenCalled();
      det.feed('  shift+tab to cycle modes\n');  // prompt → gate opens
      expect(det.getLastAgent()).toBe('Claude Code');
      const statuses = cb.mock.calls.map((c: unknown[]) => (c[0] as { status: string }).status);
      expect(statuses).toContain('running');
      expect(statuses).toContain('waiting');
      // re-feeding the banner does not re-fire (activeAgents guard)
      cb.mockClear();
      det.feed('Claude Code v2.1.172\n');
      expect(cb).not.toHaveBeenCalled();
    });

    it('compound gate: incomplete banner line (no newline) collects evidence', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      det.feed('Claude Code v2.1.172'); // no newline — banner seen via tail check
      expect(cb).not.toHaveBeenCalled(); // no prompt yet
      det.feed('\n  shift+tab to cycle\n');
      expect(det.getLastAgent()).toBe('Claude Code');
    });

    // ── #935: the gate against the wire, not against a hand-typed fixture ──
    //
    // Every fixture above spells the footer with literal spaces on its own
    // line. Claude Code does neither. Captured from a live pane (v2.1.235):
    // spaces are cursor advances, and the whole bottom region arrives as one
    // newline-free run whose rows are placed with CUP escapes. Both of those
    // kept the compound gate shut on every real Claude pane, which made the
    // detector's entire Claude block — waiting AND the approval awaiting_input
    // regexes — dead code against the shipping product.
    const ESC = String.fromCharCode(27);
    /** Join with cursor-forward-1 where the TUI would have written a space. */
    const cuf = (...words: string[]) => words.join(`${ESC}[1C`);
    /** Position the following text at a screen row, as a full-screen TUI does. */
    const at = (row: number) => `${ESC}[${row};3H`;
    const FOOTER_WIRE = `⏵⏵${ESC}[1C${cuf('bypass', 'permissions', 'on', '(shift+tab', 'to', 'cycle)')}`;

    it('#935 opens the gate on the wire form Claude emits (cursor-drawn spaces)', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      det.feed('Claude Code v2.1.235\n');
      expect(cb).not.toHaveBeenCalled();
      det.feed(`${FOOTER_WIRE}\n`);
      expect(det.getLastAgent()).toBe('Claude Code');
      const statuses = cb.mock.calls.map((c: unknown[]) => (c[0] as { status: string }).status);
      expect(statuses).toContain('running');
      expect(statuses).toContain('waiting');
    });

    it('#935 opens the gate when the footer shares one cursor-addressed blob', () => {
      // The real bottom region: a Claude warning carrying `=`, the mode footer,
      // and the user's own echoed prompt carrying `;`. No newline anywhere in
      // it. Split on newlines alone this is ONE ~900-char "line", and
      // SOURCE_LINE_RE rejects it as source because of characters that belong
      // to neither the footer nor any code.
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      det.feed('Claude Code v2.1.235\n');
      const blob = [
        at(44) + cuf('Transcript', 'saving', 'is', 'off', '-', 'restart', 'with', 'CLAUDE_CODE_FORCE_SESSION_PERSISTENCE=1'),
        at(46) + FOOTER_WIRE,
        at(48) + cuf('Opus', '5', '(high)'),
        at(50) + '> Run `sleep 8; echo s1`, then `sleep 8; echo s2`.',
      ].join('');
      det.feed(`${blob}\n`);
      expect(det.getLastAgent()).toBe('Claude Code');
      const statuses = cb.mock.calls.map((c: unknown[]) => (c[0] as { status: string }).status);
      expect(statuses).toContain('waiting');
    });

    it('emits "waiting" for "shift+tab to cycle" Claude prompt', () => {
      const { det, cb } = claudeGated();
      det.feed('  shift+tab to cycle modes\n');
      expect(cb).toHaveBeenCalledTimes(1);
      expect(cb.mock.calls[0][0]).toMatchObject({ agent: 'Claude Code', status: 'waiting' });
    });

    it('does NOT read Claude Code 2.1.289\'s mid-turn tip as idle', () => {
      const { det, cb } = claudeGated();
      det.feed('  ⎿  Tip: Hit shift+tab to cycle between manual mode, auto-accept edit mode, and plan mode\n');
      // ANSI-stripped, the TUI's cell moves leave no spaces.
      det.feed('⎿Tip:Hitshift+tabtocyclebetweenmanualmode\n');
      expect(cb).not.toHaveBeenCalled();
      // The idle footer still is.
      det.feed('  ⏵⏵ accept edits on (shift+tab to cycle)\n');
      expect(cb.mock.calls.map((c: unknown[]) => (c[0] as { status: string }).status)).toContain('waiting');
    });

    it('does not read the footer Claude Code repaints during a turn as idle', () => {
      const footer = (mode: string, tail: string) => `\x1b[3G⏵⏵\x1b[6G${mode} (shift+tab\x1b[33Gto\x1b[36Gcycle)${tail}\r\n`;
      const running = '\x1b[43G·\x1b[45Gesc\x1b[49Gto\x1b[52Ginterrupt\x1b[62G·\x1b[64G←\x1b[66G2\x1b[68Gagents';
      for (const mode of ['accept edits on', 'bypass permissions on']) {
        const det = new AgentDetector(); det.feed('╭─── Claude Code v2.1.358 ───╮\r\n');
        const seen: string[] = []; det.onEvent((e) => seen.push(e.status));
        det.feed(footer(mode, running)); det.feed(`  ⏵⏵ ${mode} (shift+tab to cycle) · esc to interrupt · ← 2 agents\r\n`);
        // Cut by a narrow pane.
        for (const cut of ['esc to inte…', 'esc to i…', 'esc to …', 'esc t…', 'esc…', 'es…', 'e…']) det.feed(`  ⏵⏵ ${mode} · 3 shells · /tasks to see subagents · ${cut}\r\n`);
        expect(seen, mode).not.toContain('waiting');
        // Idle, with other text behind it on the same line.
        det.feed(footer(mode, ' · ← 2 agents   order by created_at desc id'));
        expect(seen, mode).toContain('waiting');
      }
    });

    it('REGRESSION (R3): does NOT match "esc to interrupt" — Claude in-flight hint, not idle', () => {
      const { det, cb } = claudeGated();
      det.feed('press esc to interrupt\n');
      expect(cb).not.toHaveBeenCalled();
    });

    it('REGRESSION (R2): Aider "Applied edit to" emits "complete" (was "completed")', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      det.feed('aider v0.50.0\n');
      det.feed('Applied edit to src/foo.ts\n');
      expect(cb).toHaveBeenCalledWith(expect.objectContaining({
        agent: 'Aider',
        status: 'complete',
      }));
    });
  });

  describe('OSC-title gate (live incident 2026-07-17, Fable-era Claude Code)', () => {
    it('OSC title serves as banner evidence; gate opens on first Claude-specific prompt', () => {
      // The current TUI renders no visible "Claude Code" text — the name only
      // appears in the window title escape. The OSC title is banner evidence;
      // the waiting prompt provides prompt evidence, opening the compound gate.
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      det.feed('\x1b]0;✳ Claude Code\x07\n');
      expect(cb).not.toHaveBeenCalled(); // banner only — no prompt yet
      det.feed('  bypass permissions on\n');
      const statuses = cb.mock.calls.map((c: unknown[]) => (c[0] as { status: string }).status);
      expect(statuses).toContain('running');
      expect(statuses).toContain('waiting');
    });

    it('OSC title in an incomplete line (no newline) collects banner evidence', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      det.feed('\x1b]0;⠂ Claude Code\x07'); // no newline — tail path
      expect(cb).not.toHaveBeenCalled(); // banner only
      det.feed('\n  bypass permissions on\n');
      expect(det.getLastAgent()).toBe('Claude Code');
    });
  });

  describe('Claude file-edit approval prompts (live incident 2026-07-17)', () => {
    // Uses the top-level claudeGated() helper (banner + prompt → gate open).
    // #1506: each question is followed by the dialog's first option row. A
    // question on its own can be transcript text, which a redraw prints again.

    it('emits awaiting_input for a one-line overwrite prompt with filename', () => {
      const { det, cb } = claudeGated();
      det.feed('│ Do you want to overwrite calculator.html? │\n│ ❯ 1. Yes │\n');
      expect(cb).toHaveBeenCalledTimes(1);
      expect(cb.mock.calls[0][0]).toMatchObject({
        agent: 'Claude Code', status: 'awaiting_input', message: 'Edit approval requested',
      });
    });

    it('emits awaiting_input for create and make-this-edit variants', () => {
      const { det, cb } = claudeGated();
      det.feed('  Do you want to create src/app.ts?\n ❯ 1. Yes\n');
      det.feed('  Do you want to make this edit to src/app.ts?\n ❯ 1. Yes\n');
      const statuses = cb.mock.calls.map((c) => c[0].status);
      expect(statuses).toEqual(['awaiting_input', 'awaiting_input']);
    });

    it('space-collapsed rendering still matches (cursor-move drawing eats spaces)', () => {
      // Observed in the 2026-07-17 pane buffer: after ANSI strip the prompt
      // read `Doyouwanttooverwrite` — same phenomenon as the `ClaudeCode`
      // banner gate note.
      const { det, cb } = claudeGated();
      det.feed('Doyouwanttooverwrite calculator.html?\n❯1.Yes\n');
      expect(cb).toHaveBeenCalledTimes(1);
      expect(cb.mock.calls[0][0]).toMatchObject({ status: 'awaiting_input' });
    });

    it('narrow-pane wrap (verb ends the line, filename on next line) still matches', () => {
      const { det, cb } = claudeGated();
      det.feed('╌╌ Do you want to overwrite\n');
      det.feed(' calculator.html?\n');
      det.feed(' ❯ 1. Yes\n');
      // The verb-terminated first line, its wrapped filename and the option
      // row read as one dialog.
      expect(cb).toHaveBeenCalledTimes(1);
      expect(cb.mock.calls[0][0]).toMatchObject({ status: 'awaiting_input' });
    });

    it('does NOT match conversational mentions (whole-line anchored)', () => {
      const { det, cb } = claudeGated();
      det.feed('  If it asks "Do you want to overwrite calculator.html?" pick no and stop.\n');
      det.feed('  Do you want to overwrite it, or should I keep the old file around instead\n');
      expect(cb).not.toHaveBeenCalled();
    });
  });

  describe('usage-limit rows', () => {
    it('reports a Codex limit row with the reset from a wrapped row, and only on a Codex pane', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onUsageLimit(cb);
      det.feed("■ You've hit your usage limit. Upgrade to Pro or\n");
      expect(cb).not.toHaveBeenCalled(); // no Codex gate yet: someone else's text

      det.feed('│ >_ OpenAI Codex (v0.145.0)\n');
      det.feed("\x1b[31m■\x1b[0m You've hit your usage limit. Upgrade to Pro or\n");
      det.feed('try again in 2 hours.\n');
      expect(cb).toHaveBeenCalledTimes(2);
      expect(cb.mock.calls[0][0]).toMatchObject({ provider: 'codex' });
      expect(cb.mock.calls[1][0].resetsAt).toBeGreaterThan(Date.now() + 7_000_000);
    });

    it('reports Gemini CLI\'s limit dialog with the reset from the row under it, and only on a Gemini pane', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onUsageLimit(cb);
      det.feed('│ Usage limit reached for gemini-2.5-pro.          │\n│ Access resets at 2:00 PM.                        │\n');
      expect(cb).not.toHaveBeenCalled(); // no Gemini gate yet: someone else's text

      det.feed('│ >   Type your message or @path/to/file                        │\n');
      det.feed('│ We are currently experiencing high demand for gemini-2.5-pro. │\n');
      expect(cb).not.toHaveBeenCalled(); // capacity, not a usage limit
      det.feed('│ Usage limit reached for gemini-2.5-pro.          │\n│ Access resets at 2:00 PM.                        │\n');
      expect(cb).toHaveBeenCalledTimes(2);
      expect(cb.mock.calls[0][0]).toEqual({ provider: 'gemini', message: 'Usage limit reached for gemini-2.5-pro.' });
      expect(cb.mock.calls[1][0]).toMatchObject({ provider: 'gemini', message: 'Usage limit reached for gemini-2.5-pro.' });
      expect(new Date(cb.mock.calls[1][0].resetsAt).getHours()).toBe(14);
      // Answered with Stop: the error row it leaves is a limit too.
      det.feed('✕ [API Error: You have exhausted your daily quota on this model.]\n');
      expect(cb).toHaveBeenCalledTimes(3);
      expect(cb.mock.calls[2][0]).toMatchObject({ provider: 'gemini' });
    });

    it('reports agy\'s quota refusal only on an agy pane', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onUsageLimit(cb);
      det.feed('You have exhausted your quota on this model. Your quota will reset after 2h.\n');
      expect(cb).not.toHaveBeenCalled(); // no agy gate yet

      det.feed('  ▄▀▀▄        Antigravity CLI 1.2.13\n');
      det.feed('You have exhausted your quota on this model. Your quota will reset after 2h.\n');
      expect(cb).toHaveBeenCalledTimes(1);
      expect(cb.mock.calls[0][0]).toMatchObject({ provider: 'agy' });
      expect(cb.mock.calls[0][0].resetsAt).toBeGreaterThan(Date.now() + 7_000_000);
    });

    it('does not report a Gemini row on an agy pane', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onUsageLimit(cb);
      det.feed('  ▄▀▀▄        Antigravity CLI 1.2.13\n');
      det.feed('Usage limit reached for gemini-2.5-pro.\n');
      expect(cb).not.toHaveBeenCalled();
    });
  });

  describe('provider-wait rows', () => {
    it('reports Codex\'s retry row only on a Codex pane, and clears on its next status row', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onProviderWait(cb);
      det.feed('• Reconnecting... 2/5 (4m 58s • esc to interrupt)\n└ Selected model is at capacity. Please try a different model.\n');
      expect(cb).not.toHaveBeenCalled(); // no Codex gate yet

      det.feed('│ >_ OpenAI Codex (v0.174.0)\n');
      det.feed('\x1b[2m•\x1b[0m Reconnecting... 2/5 (4m 58s • esc to interrupt)\n  └ Selected model is at capacity. Please try a different model.\n');
      expect(cb.mock.calls.at(-1)?.[0]).toMatchObject({ provider: 'codex', retry: 2, maxRetries: 5, reason: 'capacity' });
      det.feed('• Working (5m 02s • esc to interrupt)\n');
      expect(cb.mock.calls.at(-1)?.[0]).toBeNull();
    });
  });

  describe('shell return clears launch-owned screen evidence', () => {
    it('does not attach an old Claude question to a new launch option row', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      det.feed('Claude Code\nbypass permissions on\nDo you want to proceed?\n');
      det.feed('\u001b]133;D;0\u0007');
      det.feed('Claude Code\nbypass permissions on\n');
      cb.mockClear();
      det.feed('❯ 1. Yes\n');
      expect(cb).not.toHaveBeenCalled();
    });

    it('does not report Codex quota text after the owner returned to the shell', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onUsageLimit(cb);
      det.feed('>_ OpenAI Codex (v0.149.1)\n');
      det.feed('\u001b]133;A\u0007');
      det.feed("■ You've hit your usage limit. Try again in 2 hours.\n");
      expect(cb).not.toHaveBeenCalled();
    });

    it('does not carry a wrapped quota message into a fresh Codex launch', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onUsageLimit(cb);
      det.feed('>_ OpenAI Codex (v0.149.1)\n');
      det.feed("■ You've hit your usage limit. Upgrade to Pro or\n");
      expect(cb).toHaveBeenCalledTimes(1);
      det.feed('\u001b]133;A\u0007>_ OpenAI Codex (v0.149.1)\n');
      cb.mockClear();
      det.feed('try again in 2 hours.\n');
      expect(cb).not.toHaveBeenCalled();
    });
  });

  describe('interrupted-turn row', () => {
    const ROW = '  \x1b[2m⎿\x1b[0m  Interrupted · What should Claude do instead?\n';

    it('reports Claude Code\'s interrupt row on every sighting', () => {
      const { det } = claudeGated();
      const cb = vi.fn();
      det.onInterrupted(cb);
      det.feed(ROW);
      expect(cb).toHaveBeenCalledTimes(1);
      expect(cb.mock.calls[0][0]).toEqual({ agent: 'Claude Code' });
      // A redraw prints it again; consumers filter on the preceding Escape.
      det.feed(ROW);
      expect(cb).toHaveBeenCalledTimes(2);
    });

    it('ignores the sentence quoted in a reply, and on a pane Claude does not own', () => {
      const { det } = claudeGated();
      const cb = vi.fn();
      det.onInterrupted(cb);
      det.feed('⏺ Claude printed "Interrupted · What should Claude do instead?" there.\n');
      det.feed('  Interrupted · What should Claude do instead?\n');
      expect(cb).not.toHaveBeenCalled();

      const bare = new AgentDetector();
      const bareCb = vi.fn();
      bare.onInterrupted(bareCb);
      bare.feed(ROW);
      expect(bareCb).not.toHaveBeenCalled();
    });

    // Recorded from Claude Code 2.1.301 (120x40, fullscreen renderer): a single
    // Esc while a Bash tool ran. The previous frame already showed
    // `  ⎿  $ ping ...` on that row, so the diff skips the gutter with
    // `CSI 4 C` (the `⎿` is never written again), moves down with `CSI 1 B`,
    // and ends the row with a CUP instead of a newline. Nothing follows it
    // until the next spinner frame, seconds later.
    const LIVE_FRAME_BEFORE = '\u001b[?25l\u001b[H\r\u001b[10C\u001b[8B\u001b[1m1\u001b[22m shell\u001b[19Gcommand'
      + '\u001b[38;2;153;153;153m · 10s\u001b[39m…\u001b[K\r\u001b[5C\u001b[2B\u001b[K\r\u001b[23B\u001b[K\r\u001b[3B❯ '
      + '\u001b[40;1H\u001b[37;3H\u001b[?25h';
    const LIVE_INTERRUPTED_FRAME = '\u001b[?25l\u001b[H\r\u001b[8B \u001b[3G\u001b[38;2;153;153;153mRan \u001b[1m1\u001b[22m'
      + ' shell command \u001b[39m\u001b[K\r\u001b[4C\u001b[1B\u001b[38;2;153;153;153m Interrupted · What should Claude do instead?'
      + '\u001b[39m\u001b[40;1H\u001b[37;3H\u001b[?25h';

    it('reports the row as Claude Code draws it live, from the frame that draws it', () => {
      const { det } = claudeGated();
      const cb = vi.fn();
      det.onInterrupted(cb);
      det.feed(LIVE_FRAME_BEFORE);
      expect(cb).not.toHaveBeenCalled();
      det.feed(LIVE_INTERRUPTED_FRAME);
      expect(cb).toHaveBeenCalledTimes(1);
      expect(cb.mock.calls[0][0]).toEqual({ agent: 'Claude Code' });
    });

    it('does not take a cursor-placed row that never had the gutter', () => {
      const { det } = claudeGated();
      const cb = vi.fn();
      det.onInterrupted(cb);
      // Placed by CUP at its first column: a reply row, not the tool-result row.
      det.feed('\u001b[12;3HInterrupted\u001b[1C·\u001b[1CWhat\u001b[1Cshould\u001b[1CClaude\u001b[1Cdo\u001b[1Cinstead?\u001b[40;1H');
      expect(cb).not.toHaveBeenCalled();
    });
  });

  describe('Codex approval prompts (Phase 2 — clean-room transcribed from Codex CLI 0.145.0)', () => {
    const gated = () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      det.feed('│ >_ OpenAI Codex (v0.145.0)\n');
      cb.mockClear();
      return { det, cb };
    };

    it('emits awaiting_input for the command-approval prompt', () => {
      const { det, cb } = gated();
      det.feed('  Would you like to run the following command?\n');
      expect(cb).toHaveBeenCalledTimes(1);
      expect(cb.mock.calls[0][0]).toMatchObject({
        agent: 'Codex CLI', status: 'awaiting_input', message: 'Command approval requested',
      });
    });

    it('emits awaiting_input for the edit-approval prompt', () => {
      const { det, cb } = gated();
      det.feed('  Would you like to make the following edits?\n');
      expect(cb).toHaveBeenCalledTimes(1);
      expect(cb.mock.calls[0][0]).toMatchObject({
        agent: 'Codex CLI', status: 'awaiting_input', message: 'Edit approval requested',
      });
    });

    it('trust prompt fires even on first boot BEFORE the banner (gate opens on the same line)', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      // First boot in an untrusted dir: no banner yet. The line is wrapped
      // by the TUI, so text continues after the question mark.
      det.feed('  Do you trust the contents of this directory? Working with untrusted contents comes with higher risk of prompt\n');
      // gate 'running' + awaiting_input, in that order
      const statuses = cb.mock.calls.map((c) => c[0].status);
      expect(statuses).toContain('awaiting_input');
      const ev = cb.mock.calls.find((c) => c[0].status === 'awaiting_input')![0];
      expect(ev).toMatchObject({ agent: 'Codex CLI', message: 'Directory trust prompt' });
    });

    it('codex-cli 0.157 "Trust this folder?" screen before the banner reads as awaiting_input, not idle', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      det.feed('  Folder access\n\n  Trust this folder?\n  /work/repo\n\n› 1. Trust and continue\n  2. Quit\n\n  Press enter to continue\n');
      const ev = cb.mock.calls.find((c) => c[0].status === 'awaiting_input')?.[0];
      expect(ev).toMatchObject({ agent: 'Codex CLI', message: 'Directory trust prompt' });
      // Prose naming the question is not the dialog.
      const prose = new AgentDetector();
      const proseCb = vi.fn();
      prose.onEvent(proseCb);
      prose.feed('  When Codex asks "Trust this folder?" pick Trust and continue.\n');
      expect(proseCb).not.toHaveBeenCalled();
    });

    it('codex-cli 0.162.1 "Trust this folder? Codex can …" row reads as awaiting_input; other words after it do not', () => {
      // The captured screen's rows, drawn as lines with no banner first.
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      det.feed('  Folder access\r\n\r\n  Trust this folder? Codex can read, edit, and run files here, subject to your permission settings. Folder settings\r\n'
        + '› 1. Trust and continue\r\n  2. Back to Agent Command Center\r\n\r\n  enter continue · esc back\r\n');
      expect(cb.mock.calls.map((c) => c[0])).toEqual([
        { agent: 'Codex CLI', status: 'running', message: 'Agent started' },
        { agent: 'Codex CLI', status: 'awaiting_input', message: 'Directory trust prompt' },
      ]);
      // A narrow pane wraps right after `Codex`.
      const narrow = new AgentDetector();
      const narrowCb = vi.fn();
      narrow.onEvent(narrowCb);
      narrow.feed('  Trust this folder? Codex\r\n  can read, edit, and run files here,\r\n');
      expect(narrowCb.mock.calls.map((c) => c[0].status)).toEqual(['running', 'awaiting_input']);
      // The bare question is also Kimi Code CLI's: no other sentence after it makes it Codex's.
      const other = new AgentDetector();
      const otherCb = vi.fn();
      other.onEvent(otherCb);
      other.feed('  Trust this folder? Tool approvals follow your permission settings.\r\n');
      expect(otherCb).not.toHaveBeenCalled();
    });

    it('does NOT match conversational mentions (end-anchored whole line)', () => {
      const { det, cb } = gated();
      det.feed('  If Codex prints "Would you like to run the following command?" then pick no.\n');
      det.feed('  I asked: would you like to make the following edits? and it said yes\n');
      expect(cb).not.toHaveBeenCalled();
    });
  });

  describe('REGRESSION (R1): subscribe/unsubscribe lifecycle', () => {
    it('onEvent returns an unsubscribe function', () => {
      const det = new AgentDetector();
      const unsub = det.onEvent(() => undefined);
      expect(typeof unsub).toBe('function');
    });

    it('onCritical returns an unsubscribe function', () => {
      const det = new AgentDetector();
      const unsub = det.onCritical(() => undefined);
      expect(typeof unsub).toBe('function');
    });

    it('unsubscribe stops the callback from receiving further events', () => {
      const { det, cb } = claudeGated();
      det.feed('  shift+tab to cycle\n');
      expect(cb).toHaveBeenCalledTimes(1);

      // claudeGated registered cb — find and unsubscribe it
      // Re-register a fresh cb to test unsubscribe
      const cb2 = vi.fn();
      const unsub = det.onEvent(cb2);
      det.resetEmissionState();
      det.feed('  shift+tab to cycle\n');
      expect(cb2).toHaveBeenCalledTimes(1);

      unsub();
      det.resetEmissionState();
      det.feed('  shift+tab to cycle\n');
      expect(cb2).toHaveBeenCalledTimes(1); // no new calls
    });

    it('unsubscribe leaves OTHER callbacks intact', () => {
      const det = new AgentDetector();
      const a = vi.fn();
      const b = vi.fn();
      const unsubA = det.onEvent(a);
      det.onEvent(b);
      unsubA();
      // open compound gate with both signals
      det.feed('Claude Code\n  shift+tab to cycle\n');
      b.mockClear();
      det.resetEmissionState();
      det.feed('  shift+tab to cycle\n');
      expect(a).not.toHaveBeenCalled();
      expect(b).toHaveBeenCalledTimes(1);
    });
  });

  describe('emission dedup with cycle reset', () => {
    it('dedups consecutive identical "waiting" matches', () => {
      const { det, cb } = claudeGated();
      det.feed('  shift+tab to cycle\n');
      det.feed('  shift+tab to cycle\n');
      det.feed('  shift+tab to cycle\n');
      expect(cb).toHaveBeenCalledTimes(1);
    });

    it('after resetEmissionState(), the same prompt fires again (turn N+1)', () => {
      const { det, cb } = claudeGated();
      det.feed('  shift+tab to cycle\n');
      expect(cb).toHaveBeenCalledTimes(1);

      det.resetEmissionState();
      det.feed('  shift+tab to cycle\n');
      expect(cb).toHaveBeenCalledTimes(2);
    });

    it('different status fires even without reset (e.g. waiting → complete)', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      det.feed('aider v0.50.0\n');
      cb.mockClear();
      det.feed('aider>\n');
      det.feed('Applied edit to src/foo.ts\n');
      expect(cb).toHaveBeenCalledTimes(2);
      expect(cb.mock.calls[0][0].status).toBe('waiting');
      expect(cb.mock.calls[1][0].status).toBe('complete');
    });
  });

  describe('Gemini CLI gate is line-level chrome, not a substring', () => {
    it('opens the gate on the empty composer placeholder (every session, every footer config)', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      det.feed('\u2502 >   Type your message or @path/to/file                        \u2502\n');
      expect(det.getLastAgent()).toBe('Gemini CLI');
      const agents = cb.mock.calls.map((c) => (c[0] as { agent: string }).agent);
      expect(agents).toContain('Gemini CLI');
    });

    it('opens the gate on the voice-mode placeholder and the YOLO prompt glyph', () => {
      for (const row of [
        '>   Type your message or hold space to talk (Esc to exit)\n',
        '*   Type your message or @path/to/file\n',
      ]) {
        const det = new AgentDetector();
        det.feed(row);
        expect(det.getLastAgent(), row).toBe('Gemini CLI');
      }
    });

    it('opens the gate on the footer model column, in its current and older shapes', () => {
      for (const row of [
        '~/repo  main*  no sandbox  gemini-2.5-pro  12% used\n',
        '~/repo \u00b7 no sandbox \u00b7 gemini-2.5-pro \u00b7 12%\n',
        '~/repo   no sandbox (see /docs)   gemini-2.5-pro (88% context left)\n',
      ]) {
        const det = new AgentDetector();
        det.feed(row);
        expect(det.getLastAgent(), row).toBe('Gemini CLI');
      }
    });

    it('opens the gate on the update notice', () => {
      const det = new AgentDetector();
      det.feed('Gemini CLI update available! 0.1.9 \u2192 0.2.0\n');
      expect(det.getLastAgent()).toBe('Gemini CLI');
    });

    it('does NOT open the gate on a Claude table row or prose that starts with "Gemini CLI"', () => {
      const det = new AgentDetector();
      det.feed('\u2502 Gemini CLI \u2502 Google \u2502 Apache-2.0 \u2502\n');
      det.feed("  Gemini CLI is Google's open-source agent and it\n");
      det.feed('\u23fa Claude ran with gemini-2.5-pro as the judge model.\n');
      expect(det.getLastAgent()).toBeNull();
    });

    it('does NOT open the gate on a model name followed by a percentage inside other output', () => {
      for (const row of [
        '\u23fa Claude ran with gemini-2.5-pro 95% of the time.\n',
        '~/code/gemini-cli 45% | Opus\n',
        '\u2502 gemini-2.5-pro \u2502 63% \u2502 fast \u2502\n',
        'added @google/gemini-cli 100% done\n',
        // Comparison tables: the column rules must not be read as footer gaps.
        '\u2502 gemini-2.5-pro \u2502 63% \u2502\n',
        '\u2502 Gemini \u2502 gemini-2.5-pro \u2502 63% \u2502\n',
        '| gemini-2.5-pro | 63% |\n',
        '| gemini-2.5-pro | 63%\n',
        // An aligned two-column table has no column before the model.
        'gemini-2.5-pro      63%\n',
      ]) {
        const det = new AgentDetector();
        det.feed(row);
        expect(det.getLastAgent(), row).toBeNull();
      }
    });

    it('opens the gate on a footer row whose column gaps are cursor moves', () => {
      const det = new AgentDetector();
      det.feed('~/repo\u001b[3Cno sandbox\u001b[3Cgemini-2.5-pro\u001b[3C12% used\n');
      expect(det.getLastAgent()).toBe('Gemini CLI');
    });

    it('opens the gate on a composer row drawn with cursor moves (no literal spaces)', () => {
      const det = new AgentDetector();
      det.feed('>\u001b[3CType\u001b[1Cyour\u001b[1Cmessage\u001b[1Cor\u001b[1C@path/to/file\n');
      expect(det.getLastAgent()).toBe('Gemini CLI');
    });

    it('does NOT open the gate on a Claude reply, a shell command or a package name that names Gemini', () => {
      // Reddit report: a Claude-only pane came back after a reboot offering
      // "Resume Gemini" — the substring gate had taken the pane over on text
      // like these while Claude's compound gate was still unconfirmed.
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      det.feed('⏺ I compared it with the gemini model and Claude was faster.\n');
      det.feed('$ cd ~/projects/gemini \n');
      det.feed('GEMINI_API_KEY=xxx gemini pro\n');
      det.feed('⏺ Install Gemini CLI with npm i -g @google/gemini-cli\n');
      expect(det.getLastAgent()).toBeNull();
      expect(cb).not.toHaveBeenCalled();
    });

    it('does NOT open the gate after Claude exited and the shell echoes "gemini"', () => {
      const det = new AgentDetector();
      det.feed('\u001b]0;✳ Claude Code\u0007');
      det.feed('? for shortcuts                       bypass permissions on (shift+tab to cycle)\n');
      expect(det.getLastAgent()).toBe('Claude Code');
      det.feed('\u001b]133;A\u0007');
      det.feed('$ ls gemini \n');
      expect(det.getLastAgent()).toBe('Claude Code');
    });
  });

  describe('Grok CLI (live capture 2026-08-16)', () => {
    it('opens the gate on the version banner and reports waiting on the footer', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      det.feed('Grok 4.6 is here!\n');
      expect(det.getLastAgent()).toBe('Grok');
      const agents = cb.mock.calls.map((c) => (c[0] as { agent: string }).agent);
      expect(agents).toContain('Grok');
      const statuses = cb.mock.calls.map((c) => (c[0] as { status: string }).status);
      expect(statuses).toContain('running');
      expect(statuses).toContain('waiting');
    });

    it('opens the gate on Help improve Grok (startup menu footer)', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      det.feed('Help improve Grok                    [Opt out] [Opt in]\n');
      expect(det.getLastAgent()).toBe('Grok');
    });

    it('does not open the gate on a bare Grok mention', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      det.feed('we should compare this against Grok later\n');
      expect(det.getLastAgent()).toBeNull();
      expect(cb).not.toHaveBeenCalled();
    });

    it('opens the gate on the live composer footer (Grok N.N (high) always-approve)', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      det.feed('  ╰───────────────────────────── Grok 4.6 (high) · always-approve ─╯  \n');
      expect(det.getLastAgent()).toBe('Grok');
    });

    it('does not flip to Claude when the Grok pane dumps this repo\'s detector source', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      det.feed('  Help improve Grok                               [Opt out] [Opt in]  \n');
      expect(det.getLastAgent()).toBe('Grok');
      cb.mockClear();
      // Exact shapes that live in AgentDetector.ts — a coding agent reading
      // this file used to open Claude's compound gate and steal the pane.
      det.feed("    agent: 'Claude Code',\n");
      det.feed('const CLAUDE_PROMPT_RE = /bypass permissions on|shift\\+tab to cycle/;\n');
      det.feed('      det.feed(\'  shift+tab to cycle\\n\');\n');
      expect(det.getLastAgent()).toBe('Grok');
      expect(det.getActiveAgents()).not.toContain('Claude Code');
      expect(cb).not.toHaveBeenCalled();
    });
  });

  describe('screen identity requires provider chrome', () => {
    const mentions = [
      'Documentation: compare opencode with other tools.\n',
      'Try gh copilot for this example.\n',
      'Installation guide: aider --help\n',
      'README: Antigravity CLI is another tool.\n',
      '% opencode --help\n',
      '$ gh copilot suggest\n',
      '$ aider --help\n',
      'opencode\n',
      'copilot-cli\n',
      'OC | a title printed as plain text\n',
      '"Welcome to GitHub Copilot CLI!"\n',
      'aider v0.86.1 is mentioned in docs\n',
      'Aider v0.86.1 is mentioned in docs\n',
      '$ aider --model sonnet\n',
      'Antigravity CLI 1.2.13 is mentioned in docs\n',
      'Welcome to the Antigravity CLI. is the welcome message\n',
      'Welcome to GitHub Copilot CLI! is the welcome message\n',
      'Do you trust the contents of this project?\n',
      'π - proj\n',
    ];

    it.each(mentions)('does not start an agent from shell output, at any split: %j', (output) => {
      // An anchored regex must not match the banner-shaped prefix before the
      // rest of the row arrives. All partitions include the unsplit baseline.
      for (let split = 0; split <= output.length; split++) {
        const det = new AgentDetector();
        const cb = vi.fn();
        det.onEvent(cb);
        det.feed(output.slice(0, split));
        det.feed(output.slice(split));
        expect(cb).not.toHaveBeenCalled();
        expect(det.getLastAgent()).toBeNull();
        expect(det.getActiveAgents()).toEqual([]);
      }
    });

    it.each([
      ['Aider', 'aider v0.86.1\n'],
      ['Aider', 'Aider v0.86.1\r\n'],
      ['Aider', '\u001b[1mAider v0.86.1\u001b[0m\r\n'],
      ['Aider', 'Aider v0.86.2.dev42+g1a2b3c4\r\n'],
      ['Antigravity CLI', '  ▄▀▀▄        Antigravity CLI 1.2.13\r\n'],
      ['Antigravity CLI', 'Welcome to the Antigravity CLI. You are currently not signed in.\n'],
      ['GitHub Copilot CLI', 'Welcome to GitHub Copilot CLI!\n'],
      ['GitHub Copilot CLI', 'Welcome to GitHub Copilot in the CLI!\n'],
      ['GitHub Copilot CLI', '\u001b[2;1H│ Welcome to GitHub Copilot CLI! │\u001b[3;1H'],
      // Live local opencode 1.18.30 startup capture, 2026-10-19, --pure,
      // empty temporary XDG directories, no prompt sent: OSC 0 / BEL.
      ['OpenCode', '\u001b]0;OpenCode\u0007'],
      // The session title form is source-verified in upstream tui/app.tsx.
      ['OpenCode', '\u001b]2;OC | New session\u001b\\'],
      // Pi 1.4.0 live capture: OSC 0 / BEL. The session-name form is
      // interactive-mode setTitle in the same build.
      ['Pi', '\u001b]0;π - proj\u0007'],
      ['Pi', '\u001b]2;π - fix tests - proj\u001b\\'],
      // At `/` or a drive root the basename is empty.
      ['Pi', '\u001b]0;π - \u0007'],
      // A session name has no length bound.
      ['Pi', `\u001b]0;π - ${'a long session name '.repeat(15)}- proj\u0007`],
    ])('keeps %s provider chrome detection independent of chunk splits (%j)', (agent, output) => {
      for (let split = 0; split <= output.length; split++) {
        const det = new AgentDetector();
        const cb = vi.fn();
        det.onEvent(cb);
        det.feed(output.slice(0, split));
        det.feed(output.slice(split));
        expect(det.getLastAgent()).toBe(agent);
        expect(cb.mock.calls.map((c) => c[0]).filter((event) => event.message === 'Agent started'))
          .toEqual([{ agent, status: 'running', message: 'Agent started' }]);
      }
    });

    it('does not accept an incomplete or unrelated OSC title', () => {
      const det = new AgentDetector();
      det.feed('\u001b]0;OpenCode');
      expect(det.getLastAgent()).toBeNull();
      det.feed(' documentation\u0007\n');
      expect(det.getLastAgent()).toBeNull();
    });
  });

  describe('Antigravity CLI (agy 1.2.13, live capture 2026-09-29)', () => {
    const FOOTER_TAIL = '                                                                     accept-edits · Gemini 3.8 Flash · high';

    function agyGated() {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      det.feed('  ▄▀▀▄        Antigravity CLI 1.2.13\n');
      return { det, cb };
    }

    it('opens the gate on the version banner', () => {
      const { det, cb } = agyGated();
      expect(det.getLastAgent()).toBe('Antigravity CLI');
      expect(cb.mock.calls[0][0]).toMatchObject({ agent: 'Antigravity CLI', status: 'running' });
    });

    it('opens the gate on the signed-out splash', () => {
      const det = new AgentDetector();
      det.feed(' Welcome to the Antigravity CLI. You are currently not signed in.\n');
      expect(det.getLastAgent()).toBe('Antigravity CLI');
    });

    it('reports the project trust screen as awaiting_input', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      det.feed(' Welcome to the Antigravity CLI. You are currently not signed in.\n');
      det.feed('Do you trust the contents of this project?\n');
      expect(cb.mock.calls.map((c) => c[0].status)).toContain('awaiting_input');
    });

    it('does not infer agy identity from a generic trust question before any banner', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      det.feed('Do you trust the contents of this project?\n');
      expect(det.getLastAgent()).toBeNull();
      expect(cb).not.toHaveBeenCalled();
    });

    it('does not open on the trust question quoted inside another line', () => {
      const det = new AgentDetector();
      det.feed(`det.feed('Do you trust the contents of this project?\\n');\n`);
      det.feed('agy asks "Do you trust the contents of this project?" on first run\n');
      expect(det.getLastAgent()).toBeNull();
    });

    it('reads the footer: esc to cancel is running, ? for shortcuts is waiting', () => {
      const { det, cb } = agyGated();
      cb.mockClear();
      det.feed(`esc to cancel${FOOTER_TAIL}\n`);
      det.feed(`? for shortcuts${FOOTER_TAIL}\n`);
      expect(cb.mock.calls.map((c) => c[0].status)).toEqual(['running', 'waiting']);
    });

    it('does not take over a live Claude pane that mentions Antigravity CLI', () => {
      const { det, cb } = claudeGated();
      det.feed('We could dispatch this card to the Antigravity CLI worker instead.\n');
      det.feed(`? for shortcuts${FOOTER_TAIL}\n`);
      expect(det.getLastAgent()).toBe('Claude Code');
      expect(cb.mock.calls.map((c) => c[0].agent)).not.toContain('Antigravity CLI');
    });
  });

  describe('Pi (pi-coding-agent 1.4.0, live capture 2026-10-26)', () => {
    const { startup, working, replyEnd, tool, trust } = piCapture.chunks;

    it('takes the pane from the startup title and nothing later in the session emits', () => {
      // Every read cut across the title and 64 units around it, and every
      // 61st elsewhere. A cut at each of the ~3,200 offsets built ~3,200
      // detectors, each opening its own native row scanner, which took 5-7 s
      // on a loaded CI runner, past the 5 s unit timeout. The rest of the
      // screen is CUP rows and SGR; AgentDetector.nativeParity.test.ts feeds
      // the same reads cut at seeded random points.
      const titleStart = startup.indexOf('\u001b]0;');
      const titleEnd = startup.indexOf('\u0007', titleStart) + 1;
      expect(titleStart).toBeGreaterThan(0);
      const splits = new Set([0, startup.length]);
      for (let split = Math.max(0, titleStart - 64); split <= Math.min(startup.length, titleEnd + 64); split++) splits.add(split);
      for (let split = 0; split <= startup.length; split += 61) splits.add(split);
      for (const split of splits) {
        const det = new AgentDetector();
        const cb = vi.fn();
        det.onEvent(cb);
        det.feed(startup.slice(0, split));
        det.feed(startup.slice(split));
        expect(det.getLastAgent()).toBe('Pi');
        expect(cb.mock.calls.map((c) => c[0])).toEqual([{ agent: 'Pi', status: 'running', message: 'Agent started' }]);
      }
      // A streamed reply, then a bash tool call Pi runs without asking: every
      // row is CUP-placed on the alternate screen, so no status or approval.
      // Critical lines are not asserted: with no CR/LF the whole screen stays
      // in the line buffer and reaches the critical scan only as one stale
      // line at exit, a gap of every CUP-only screen, not of this profile.
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      for (const chunk of [startup, working, replyEnd, tool]) {
        for (let i = 0; i < chunk.length; i += 512) det.feed(chunk.slice(i, i + 512));
      }
      expect(cb.mock.calls.map((c) => c[0].message)).toEqual(['Agent started']);
    });

    it.each([
      ['buries it under more than 16 KB of CUP-only rows', 0],
      ['is cut at 16 KB inside it', 5],
    ] as const)('keeps Pi\'s title when one read %s', (_label, cutIntoTitle) => {
      // Pi writes its title once; a resumed session at 300x90 drew 26 KB of
      // frame right after it, with no line break.
      const title = '\u001b]0;π - proj\u0007';
      const rows = Array.from({ length: 200 }, (_, i) => `\u001b[${(i % 90) + 1};1H\u001b[2K ${'x'.repeat(200)}`).join('');
      const before = cutIntoTitle ? rows.slice(0, 2000) : '';
      // The line buffer keeps its last 16 KB: size the rest so the cut lands
      // `cutIntoTitle` characters into the title (0: the whole title is cut).
      const after = rows.slice(0, 16 * 1024 + (cutIntoTitle || 300) - (cutIntoTitle ? title.length : 0));
      const det = new AgentDetector();
      det.feed(before + title + after);
      expect(det.getLastAgent()).toBe('Pi');
    });

    it('never reads the project-trust question off the stream, even on a seeded pane', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      det.feed(trust);
      // Drawn before Pi's title: the screen alone does not know whose it is.
      expect(cb).not.toHaveBeenCalled();

      // Seeded, the live selector is left to quiet recovery of the grid, and
      // the question printed on a line of its own (`pi -p`, a shell after Pi
      // exits) is no approval at all.
      for (const output of [trust, 'Trust project folder?\r\n']) {
        const seeded = new AgentDetector();
        const seededCb = vi.fn();
        seeded.onEvent(seededCb);
        seeded.seedTrustedIdentity('pi', seeded.getIdentityEpoch());
        seeded.feed(output);
        expect(seededCb).not.toHaveBeenCalled();
      }
    });
  });

  describe('feed() line splitting', () => {
    it('splits on \\n', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      // banner + prompt in one feed — compound gate opens on the prompt line
      det.feed('Claude Code\n  shift+tab to cycle\n');
      // running (gate open) + waiting (prompt replay) = 2 emit
      expect(cb).toHaveBeenCalledTimes(2);
    });

    // The gate replay stores a match to dedup against the ordinary pattern
    // pass. CLAUDE_PROMPT_RE is an alternation (earliest POSITION wins) while
    // the pattern pass tries the waiting patterns in ARRAY order — so a footer
    // carrying both fragments with "shift+tab to cycle" FIRST used to store a
    // different text than the pass produced, and the same prompt emitted
    // 'waiting' twice.
    it('emits waiting exactly once when the footer carries BOTH prompt fragments', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      det.feed('Claude Code\n  shift+tab to cycle | bypass permissions on\n');
      expect(cb).toHaveBeenCalledTimes(2); // running + waiting, not 3
      expect(cb.mock.calls.filter(([e]) => e.status === 'waiting')).toHaveLength(1);
    });

    it('emits waiting exactly once for bypass permissions on alone', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      det.feed('Claude Code\n  bypass permissions on\n');
      expect(cb).toHaveBeenCalledTimes(2); // running + waiting
      expect(cb.mock.calls.filter(([e]) => e.status === 'waiting')).toHaveLength(1);
    });

    it('splits on lone \\r (carriage return redraw)', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      det.feed('Claude Code\r  shift+tab to cycle\r');
      expect(cb).toHaveBeenCalledTimes(2); // running + waiting
    });

    it('keeps \\r\\n intact (no double-split)', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      det.feed('Claude Code\r\n  shift+tab to cycle\r\n');
      expect(cb).toHaveBeenCalledTimes(2); // running + waiting
    });
  });

  describe('ANSI strip', () => {
    it('handles private-mode prefix sequences like \\x1b[?25h', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      // banner + prompt with ANSI escapes
      det.feed('\x1b[?25hClaude Code starting\n');
      det.feed('\x1b[?25l  shift+tab to cycle\n');
      // compound gate opens on the prompt → running + waiting (replay)
      const statuses = cb.mock.calls.map((c: unknown[]) => (c[0] as { status: string }).status);
      expect(statuses).toContain('running');
      expect(statuses).toContain('waiting');
    });
  });

  describe('getters', () => {
    it('getActiveAgents() returns gates that matched in this session', () => {
      const det = new AgentDetector();
      // Claude compound gate needs both signals
      det.feed('Claude Code\n  shift+tab to cycle\n');
      // Claude exits: the shell draws its prompt (OSC 133) and aider starts.
      det.feed('\u001b]133;A\u0007% aider\n');
      det.feed('aider v0.50.0\n');
      expect(det.getActiveAgents().sort()).toEqual(['Aider', 'Claude Code'].sort());
    });

    it('getLastAgent() returns the most recently emitted agent name', () => {
      const det = new AgentDetector();
      det.feed('aider v0.50.0\n');
      det.feed('aider>\n');
      expect(det.getLastAgent()).toBe('Aider');
    });

    it('getLastAgent() returns null before any event has fired', () => {
      const det = new AgentDetector();
      expect(det.getLastAgent()).toBeNull();
    });
  });

  describe('critical action detection (unchanged behaviour, regression guard)', () => {
    it('fires onCritical for "rm -rf /" patterns', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onCritical(cb);
      det.feed('$ rm -rf /tmp/junk\n');
      expect(cb).toHaveBeenCalledWith(expect.objectContaining({
        action: 'rm -rf',
        riskLevel: 'critical',
      }));
    });

    // #605 — `action` is a label, so two very different force-pushes used to
    // produce byte-identical events. The matched line is what a heads-up needs.
    it('carries the matched line, so two hits of one label are distinguishable', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onCritical(cb);

      det.feed('$ git push --force origin main\n');
      expect(cb).toHaveBeenCalledWith(expect.objectContaining({
        action: 'git push --force',
        matchedLine: '$ git push --force origin main',
      }));

      det.feed('$ git push -f scratch\n');
      expect(cb).toHaveBeenLastCalledWith(expect.objectContaining({
        action: 'git push --force',
        matchedLine: '$ git push -f scratch',
      }));
    });

    it('strips ANSI and control bytes out of the matched line', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onCritical(cb);

      det.feed('\x1b[31m$ rm -rf\t/tmp/junk\x07\x1b[0m\n');
      expect(cb.mock.calls[0][0].matchedLine).toBe('$ rm -rf /tmp/junk');
    });

    it('caps the matched line at the 80 chars the dedup key uses', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onCritical(cb);

      det.feed(`$ rm -rf /tmp/${'x'.repeat(200)}\n`);
      expect(cb.mock.calls[0][0].matchedLine).toHaveLength(80);
    });

    it('dedups lines that differ only by a control byte', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onCritical(cb);

      // Same visible command, one with a stray tab: they normalize to the same
      // matchedLine, so the dedup key must match and only one emission fires.
      det.feed('$ rm -rf /tmp/junk\n');
      det.feed('$ rm -rf\t/tmp/junk\n');
      expect(cb).toHaveBeenCalledTimes(1);
      expect(cb.mock.calls[0][0].matchedLine).toBe('$ rm -rf /tmp/junk');
    });
  });

  describe('critical lines: one report per line per pane within ten minutes', () => {
    const LINES = [
      '⏺ Bash(rm -rf build/cache)\n',
      '  ⎿  $ git push --force origin main\n',
      '  DELETE FROM sessions WHERE stale = 1\n',
    ];

    afterEach(() => { vi.useRealTimers(); });

    it('three rows a TUI keeps redrawing fire once each, across activity cycles', () => {
      vi.useFakeTimers();
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onCritical(cb);
      for (let redraw = 0; redraw < 20; redraw++) {
        for (const line of LINES) det.feed(line);
        det.resetEmissionState(); // every redraw is a new activity cycle
        vi.advanceTimersByTime(10_000);
      }
      expect(cb.mock.calls.map((c) => c[0].action)).toEqual(['rm -rf', 'git push --force', 'DELETE FROM']);
    });

    it('a new dangerous line still fires at once', () => {
      vi.useFakeTimers();
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onCritical(cb);
      for (const line of LINES) det.feed(line);
      det.feed('$ rm -rf /tmp/other\n');
      expect(cb).toHaveBeenCalledTimes(4);
      expect(cb).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'rm -rf', matchedLine: '$ rm -rf /tmp/other' }));
    });

    it('the same line fires again once ten minutes have passed', () => {
      vi.useFakeTimers();
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onCritical(cb);
      det.feed(LINES[0]!);
      vi.advanceTimersByTime(CRITICAL_REPEAT_WINDOW_MS - 1);
      det.feed(LINES[0]!);
      expect(cb).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1);
      det.feed(LINES[0]!);
      expect(cb).toHaveBeenCalledTimes(2);
    });

    it('two long lines that differ past the 80 shown characters both fire', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onCritical(cb);
      const dir = `/tmp/${'x'.repeat(100)}`;
      det.feed(`$ rm -rf ${dir}/a\n`);
      det.feed(`$ rm -rf ${dir}/b\n`);
      expect(cb).toHaveBeenCalledTimes(2);
      expect(cb.mock.calls[0][0].matchedLine).toBe(cb.mock.calls[1][0].matchedLine);
    });

    it('a clock set back does not stretch the window', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-10-11T12:00:00Z'));
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onCritical(cb);
      det.feed(LINES[0]!);
      vi.setSystemTime(new Date('2026-10-11T11:00:00Z'));
      det.feed(LINES[0]!);
      expect(cb).toHaveBeenCalledTimes(2);
    });

    it('remembers at most CRITICAL_SEEN_MAX lines, dropping the oldest', () => {
      vi.useFakeTimers();
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onCritical(cb);
      for (let i = 0; i <= CRITICAL_SEEN_MAX; i++) det.feed(`$ rm -rf /tmp/n${i}\n`);
      expect(cb).toHaveBeenCalledTimes(CRITICAL_SEEN_MAX + 1);
      det.feed('$ rm -rf /tmp/n1\n'); // still remembered
      expect(cb).toHaveBeenCalledTimes(CRITICAL_SEEN_MAX + 1);
      det.feed('$ rm -rf /tmp/n0\n'); // the oldest was let go
      expect(cb).toHaveBeenCalledTimes(CRITICAL_SEEN_MAX + 2);
    });

    it.each([
      '⏺ Bash(grep -rn "git push --force" src)',
      '$ rg \'rm -rf /tmp\' docs',
      '$ echo DROP TABLE users',
      '$ printf "%s\\n" "npm publish"',
    ])('a search or print argument does not fire: %s', (line) => {
      expect(hasElevatedRisk(line)).toBe(true); // the line does name an action
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onCritical(cb);
      det.feed(`${line}\n`);
      expect(cb).not.toHaveBeenCalled();
    });

    it.each([
      '$ grep -l tmp list.txt | xargs rm -rf --',
      '$ echo cleaning; rm -rf /tmp/junk',
      '$ echo done && git push --force origin main',
      '$ rm -rf $(echo /tmp/junk)',
      '$ echo "rm -rf /" > run.sh',
      '⏺ Bash(docker exec echo rm -rf /data)',
      '⏺ Bash(rm -rf /tmp/victim && echo "git push --force")',
      '$ grep foo =(rm -rf /build)',
      // Claude wraps a long call: the next row may carry `| sh"`.
      '⏺ Bash(echo "rm -rf /tmp/x and a long argument that wraps',
      // Its result rows wrap the same way, with no closing mark to tell.
      '  ⎿  $ rg \'rm -rf /tmp\' docs',
    ])('…but a line that can still run the action does: %s', (line) => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onCritical(cb);
      det.feed(`${line}\n`);
      expect(cb).toHaveBeenCalledTimes(1);
    });
  });

  // ── Kiro CLI ──────────────────────────────────────────────────────────────
  // Kiro has no hook bridge, so its identity comes entirely from PTY chrome.
  // A product-name mention is NOT enough: agents routinely print logs and docs
  // that name other agents. The gate requires an anchored chrome line AND the
  // anchored composer placeholder from the SAME detector (i.e. the same PTY).
  describe('Kiro CLI compound gate', () => {
    const KIRO_BANNER = 'Kiro CLI v0.9.3\n';
    const KIRO_DOCS = 'https://kiro.dev/docs/cli/\n';
    const KIRO_TRUST = 'Trust All Tools active, confirmations are off\n';
    const KIRO_PROMPT = '▸ ask a question or describe a task ↵\n';

    it('opens the gate only after BOTH chrome and prompt evidence arrive', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);

      det.feed(KIRO_BANNER);
      expect(cb).not.toHaveBeenCalled();
      expect(det.getLastAgent()).toBeNull();

      det.feed(KIRO_PROMPT);
      expect(det.getLastAgent()).toBe('Kiro CLI');
      const statuses = cb.mock.calls.map((c) => c[0].status);
      expect(cb.mock.calls[0][0]).toMatchObject({ agent: 'Kiro CLI', status: 'running' });
      expect(statuses).toContain('waiting');
    });

    it('accepts the two evidence lines in EITHER order (prompt first)', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);

      // The composer placeholder can be painted before the banner scrolls in.
      det.feed(KIRO_PROMPT);
      expect(det.getLastAgent()).toBeNull();

      det.feed(KIRO_BANNER);
      expect(det.getLastAgent()).toBe('Kiro CLI');
      // The saved prompt evidence is replayed exactly once so the pane is not
      // stuck at 'running' while it is really idle and waiting for input.
      const waiting = cb.mock.calls.filter((c) => c[0].status === 'waiting');
      expect(waiting).toHaveLength(1);
      expect(waiting[0][0]).toMatchObject({ agent: 'Kiro CLI', message: 'Ready for input' });
    });

    it('accepts the v3 docs-URL chrome variant as chrome evidence', () => {
      const det = new AgentDetector();
      det.feed(KIRO_DOCS);
      expect(det.getLastAgent()).toBeNull();
      det.feed(KIRO_PROMPT);
      expect(det.getLastAgent()).toBe('Kiro CLI');
    });

    it('accepts the trust-mode footer as chrome evidence', () => {
      const det = new AgentDetector();
      det.feed(KIRO_TRUST);
      det.feed(KIRO_PROMPT);
      expect(det.getLastAgent()).toBe('Kiro CLI');
    });

    it('does NOT activate from a product mention alone (no prompt evidence)', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      det.feed('Read the Kiro CLI release notes and compare with KIRO docs\n');
      det.feed('$ grep -R "Kiro CLI" .\n');
      expect(cb).not.toHaveBeenCalled();
      expect(det.getLastAgent()).toBeNull();
    });

    it('does NOT steal a PTY that another agent already owns while merely mentioning Kiro', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      // open Claude compound gate (banner + prompt)
      det.feed('Claude Code v2.1.172\n  shift+tab to cycle\n');
      expect(det.getLastAgent()).toBe('Claude Code');
      cb.mockClear();

      // Claude printing Kiro's chrome text as quoted evidence must not hand the
      // pane's identity to Kiro — only real Kiro chrome + composer can.
      det.feed('The other pane printed "Kiro CLI v0.9.3" in its log\n');
      expect(cb).not.toHaveBeenCalled();
      expect(det.getLastAgent()).toBe('Claude Code');
    });

    it('evidence is per-detector: one PTY cannot satisfy another PTY’s gate', () => {
      const a = new AgentDetector();
      const b = new AgentDetector();
      a.feed(KIRO_BANNER);
      b.feed(KIRO_PROMPT);
      expect(a.getLastAgent()).toBeNull();
      expect(b.getLastAgent()).toBeNull();
    });

    it('maps the display name to the kiro slug in both directions', async () => {
      const { agentDisplayToSlug } = await import('../AgentDetector');
      const { agentSlugToDisplay } = await import('../../../shared/hooks/signal-types');
      expect(agentDisplayToSlug('Kiro CLI')).toBe('kiro');
      expect(agentSlugToDisplay('kiro')).toBe('Kiro CLI');
    });
  });

  // ── Claude Code compound gate (#850) ──────────────────────────────────────
  describe('Claude Code compound gate (#850)', () => {
    it('banner alone does NOT open the gate (btop showing claude in process list)', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      // A process monitor displays "Claude Code" in its process list
      det.feed('╭─ Processes ─────────────────────╮\n');
      det.feed('│ 3304  Claude Code   43.2%  512M │\n');
      expect(cb).not.toHaveBeenCalled();
      expect(det.getLastAgent()).toBeNull();
    });

    it('prompt alone does NOT open the gate', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      det.feed('  shift+tab to cycle\n');
      expect(cb).not.toHaveBeenCalled();
      expect(det.getLastAgent()).toBeNull();
    });

    it('banner + prompt together open the gate', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      det.feed('Claude Code v3.40\n');
      expect(cb).not.toHaveBeenCalled();
      det.feed('  bypass permissions on\n');
      expect(det.getLastAgent()).toBe('Claude Code');
      const statuses = cb.mock.calls.map((c: unknown[]) => (c[0] as { status: string }).status);
      expect(statuses).toContain('running');
      expect(statuses).toContain('waiting');
    });

    it('prompt first, then banner — order-independent', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      det.feed('  bypass permissions on\n');
      expect(det.getLastAgent()).toBeNull();
      det.feed('Claude Code v3.40\n');
      expect(det.getLastAgent()).toBe('Claude Code');
      const waiting = cb.mock.calls.filter((c: unknown[]) => (c[0] as { status: string }).status === 'waiting');
      expect(waiting).toHaveLength(1);
    });

    it('approval prompt alone is NOT gate evidence (avoids conversational false positives)', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      det.feed('\x1b]0;✳ Claude Code\x07\n');     // banner only
      det.feed('│ Do you want to proceed? │\n');   // approval — not a gate signal
      expect(det.getLastAgent()).toBeNull();        // gate still closed
      // A waiting prompt opens it
      det.feed('  shift+tab to cycle\n');
      expect(det.getLastAgent()).toBe('Claude Code');
    });

    it('source quoting both Claude signals does NOT open the gate (Grok-reading-this-repo)', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      det.feed("    agent: 'Claude Code',\n");
      det.feed('const CLAUDE_PROMPT_RE = /bypass permissions on|shift\\+tab to cycle/;\n');
      det.feed('      { regex: /shift\\+tab to cycle/,            status: \'waiting\' },\n');
      expect(cb).not.toHaveBeenCalled();
      expect(det.getLastAgent()).toBeNull();
    });

    it('a process monitor mentioning "claude-code" without prompts does NOT activate', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      det.feed('/usr/local/lib/node_modules/claude-code/bin/cli.js\n');
      det.feed('PID 3304: node claude-code --help\n');
      expect(cb).not.toHaveBeenCalled();
      expect(det.getLastAgent()).toBeNull();
    });

    it('evidence is per-detector: one PTY banner + another PTY prompt does not gate', () => {
      const a = new AgentDetector();
      const b = new AgentDetector();
      a.feed('Claude Code v3.40\n');
      b.feed('  shift+tab to cycle\n');
      expect(a.getLastAgent()).toBeNull();
      expect(b.getLastAgent()).toBeNull();
    });
  });

  describe('permission prompt reads as awaiting_input (Claude Code 2.1.281, replayed PTY bytes)', () => {
    // Every row below is copied byte-for-byte from a live pane buffer or a
    // scratch-PTY capture of Claude Code 2.1.281 — not hand-written text.
    // Hand-written fixtures with literal spaces are how these regexes passed
    // their tests while missing 15 of 33 real prompts.

    // #1506: the dialog's first option row, drawn the same way, follows each
    // question row below. The question alone can be transcript text.
    const OPTION_ROW_DRAWN = '\u001b[1C\u001b[1B❯\u001b[4G1.\u001b[7GYes\r';
    // Cursor-drawn prompt row: CHA moves (`ESC[5G`) instead of spaces.
    const PROCEED_CURSOR_DRAWN = '\r\u001b[1C\u001b[2BDo\u001b[5Gyou\u001b[9Gwant\u001b[14Gto\u001b[17Gproceed?\r' + OPTION_ROW_DRAWN;
    // Same row as another frame painted it: the first gap is a CHA, the rest spaces.
    const PROCEED_PARTLY_DRAWN = '\r\u001b[1C\u001b[1BDo\u001b[5Gyou want to proceed?\u001b[K\r' + OPTION_ROW_DRAWN;

    it('emits awaiting_input for a cursor-drawn "Do you want to proceed?" row', () => {
      const { det, cb } = claudeGated();
      det.feed(PROCEED_CURSOR_DRAWN);
      expect(cb).toHaveBeenCalledTimes(1);
      expect(cb.mock.calls[0][0]).toMatchObject({
        agent: 'Claude Code', status: 'awaiting_input', message: 'Approval requested',
      });
    });

    it('emits awaiting_input for a partly cursor-drawn row', () => {
      const { det, cb } = claudeGated();
      det.feed(PROCEED_PARTLY_DRAWN);
      expect(cb.mock.calls.map((c) => c[0].status)).toEqual(['awaiting_input']);
    });

    it('emits awaiting_input for a space-collapsed "Allow tool use for" row', () => {
      const { det, cb } = claudeGated();
      det.feed('│Allowtoolusefor mcp__wmux__channel_post?│\n');
      expect(cb.mock.calls.map((c) => c[0].status)).toEqual(['awaiting_input']);
    });

    it('still ignores the collapsed phrase inside a sentence (whole-line anchor kept)', () => {
      const { det, cb } = claudeGated();
      det.feed('If it asks Doyouwanttoproceed? then answer no\n');
      expect(cb).not.toHaveBeenCalled();
    });

    it('a shell line naming the codex binary does not hand the pane to Codex', () => {
      // The review panel's preamble, echoed by Claude's Bash tool in a Claude
      // pane. The old `codex ` gate alternative opened Codex here, made it the
      // pane's lastAgent, and every later Claude prompt went unread.
      const { det, cb } = claudeGated();
      det.feed('⎿  $ echo "--- PANEL ---"; echo "Claude: available"; command -v codex >/dev/null 2>&1 && echo "Codex: available" || echo "Codex: SKIP";\n');
      expect(det.getActiveAgents()).toEqual(['Claude Code']);
      det.feed(PROCEED_CURSOR_DRAWN);
      expect(cb.mock.calls.map((c) => c[0])).toEqual([
        { agent: 'Claude Code', status: 'awaiting_input', message: 'Approval requested' },
      ]);
    });

    it('rows that merely name another agent do not take a live Claude pane', () => {
      // Replayed from live Claude panes, each of which used to end the session
      // owned by another agent: a `git log -S"…OpenAI Codex"` echo, a status
      // line quoting "Claude/OpenClaude", a test path containing "opencode".
      const { det, cb } = claudeGated();
      det.feed('\r\u001b[2C\u001b[1Bfmzube; gi -C $W log -S"gate: /codex |OpenAI Codex" --oneline --\r');
      det.feed('\r\u001b[1B⏺\u001b[3GDiagnosissettled.Editing:(1)\\s*intheClaude/OpenClaudeproceed+\r');
      det.feed('\r\u001b[1Bcripts/__tests_/opencode-sync-render.runtime.test.mjs 2>&1 | grep -E\r');
      det.feed('\r\u001b[1Bopencode-sync-render, fails because the Playwrightbrowserisn\'tinstalled\r');
      expect(det.getActiveAgents()).toEqual(['Claude Code']);
      det.feed(PROCEED_CURSOR_DRAWN);
      expect(cb.mock.calls.map((c) => c[0])).toEqual([
        { agent: 'Claude Code', status: 'awaiting_input', message: 'Approval requested' },
      ]);
    });

    it('a Claude reply that wraps with the Codex banner text at a row start stays Claude', () => {
      // Seen live: Claude answered "printed two lines: >_ OpenAI Codex (v0.149.1)"
      // and the TUI broke the row right before the quoted text.
      const { det, cb } = claudeGated();
      det.feed('\r\u001b[5C\u001b[1B\u001b[38;2;177;185;249m>_ OpenAI Codex (v0.149.1)\u001b[39m and\r');
      expect(det.getActiveAgents()).toEqual(['Claude Code']);
      det.feed(PROCEED_CURSOR_DRAWN);
      expect(cb.mock.calls.map((c) => c[0].status)).toEqual(['awaiting_input']);
    });

    it('Claude exiting to the shell and Codex starting hands the pane to Codex', () => {
      const { det } = claudeGated();
      det.feed('\u001b]133;D;0\u0007\u001b]133;A\u0007% codex\r\n');
      det.feed('\u001b[9;1H│ >_ OpenAI Codex (v0.149.1)            │\r\n');
      expect(det.getLastAgent()).toBe('Codex CLI');
    });

    it('native OpenCode chrome takes the pane after the shell returns (OSC 133)', () => {
      // The owner exited: the shell draws its prompt, and the user starts
      // another agent in the same pane.
      const { det } = claudeGated();
      det.feed('\u001b]133;D;0\u0007\u001b]133;A\u0007% opencode\r\n');
      expect(det.getLastAgent()).toBe('Claude Code');
      det.feed('\u001b]0;OpenCode\u0007');
      expect(det.getLastAgent()).toBe('OpenCode');
    });

    it('detects Claude again after switching to Codex and returning in the same PTY', () => {
      const { det, cb } = claudeGated();
      det.feed('\u001b]133;A\u0007% codex\r\n');
      det.feed('>_ OpenAI Codex (v0.149.1)\r\n');
      expect(det.getLastAgent()).toBe('Codex CLI');
      det.feed('\u001b]133;A\u0007% claude\r\n');
      cb.mockClear();
      det.feed('Claude Code v2.1.172\r\n  bypass permissions on\r\n');
      expect(det.getLastAgent()).toBe('Claude Code');
      det.feed(PROCEED_CURSOR_DRAWN);
      expect(cb.mock.calls.map((c) => c[0].status)).toContain('awaiting_input');
    });

    it('detects a previously seen Codex again after a different agent exits', () => {
      const det = new AgentDetector();
      det.feed('>_ OpenAI Codex (v0.149.1)\r\n');
      det.feed('\u001b]133;A\u0007% aider\r\n');
      det.feed('aider v0.50.0\r\n');
      expect(det.getLastAgent()).toBe('Aider');
      det.feed('\u001b]133;A\u0007% codex\r\n');
      det.feed('>_ OpenAI Codex (v0.149.1)\r\n');
      expect(det.getLastAgent()).toBe('Codex CLI');
    });

    it('requires fresh compound evidence after a shell return, not the old Claude banner', () => {
      const { det, cb } = claudeGated();
      det.feed('\u001b]133;A\u0007% cat notes\r\n');
      cb.mockClear();
      det.feed('bypass permissions on\r\n');
      det.feed(PROCEED_CURSOR_DRAWN);
      expect(cb).not.toHaveBeenCalled();
      det.feed('Claude Code v2.1.172\r\n');
      expect(cb.mock.calls.map((c) => c[0].status)).toContain('running');
    });

    it('a same-agent relaunch can report an identical prompt again', () => {
      const det = new AgentDetector();
      const cb = vi.fn();
      det.onEvent(cb);
      det.feed('Claude Code v2.1.172\n  bypass permissions on\n');
      cb.mockClear();
      det.feed('\u001b]133;A\u0007Claude Code v2.1.172\n  bypass permissions on\n');
      expect(cb.mock.calls.map((c) => c[0].status)).toEqual(['running', 'waiting']);
    });

    it('reopens the Kiro compound gate after another agent has owned the pane', () => {
      const det = new AgentDetector();
      det.feed('Kiro CLI\nask a question or describe a task\n');
      det.feed('\u001b]133;A\u0007>_ OpenAI Codex (v0.149.1)\n');
      expect(det.getLastAgent()).toBe('Codex CLI');
      det.feed('\u001b]133;A\u0007Kiro CLI\n');
      expect(det.getLastAgent()).toBe('Codex CLI');
      det.feed('ask a question or describe a task\n');
      expect(det.getLastAgent()).toBe('Kiro CLI');
    });

    it('an incomplete shell marker does not release the current owner', () => {
      const { det, cb } = claudeGated();
      det.feed('\u001b]133;A');
      expect(det.getLastAgent()).toBe('Claude Code');
      expect(cb).not.toHaveBeenCalled();
      det.feed('\u0007>_ OpenAI Codex (v0.149.1)\n');
      expect(det.getLastAgent()).toBe('Codex CLI');
    });

    it.each(['\u0007', '\u001b\\'])('relaunch detection is independent of PTY chunk boundaries (terminator %j)', (end) => {
      const output = 'Claude Code v2.1.172\r\n  bypass permissions on\r\n'
        + `\u001b]133;D;0${end}\u001b]133;A${end}% codex\r\n`
        + '>_ OpenAI Codex (v0.149.1)\r\n'
        + `\u001b]133;D;0${end}\u001b]133;A${end}% claude\r\n`
        + 'Claude Code v2.1.172\r\n  bypass permissions on\r\n';
      // Every two-chunk split, plus the two extremes (one chunk and one
      // character at a time), must identify the same three launches.
      const partitions = [
        [output],
        [...output],
        ...Array.from({ length: output.length - 1 }, (_, i) => [output.slice(0, i + 1), output.slice(i + 1)]),
      ];
      for (const chunks of partitions) {
        const det = new AgentDetector();
        const cb = vi.fn();
        det.onEvent(cb);
        for (const chunk of chunks) det.feed(chunk);
        expect(cb.mock.calls.map((c) => c[0]).filter((e) => e.message === 'Agent started').map((e) => e.agent))
          .toEqual(['Claude Code', 'Codex CLI', 'Claude Code']);
      }
    });

    it('the real Codex banner row still opens the Codex gate', () => {
      const det = new AgentDetector();
      det.feed('\u001b[9;1H│ >_ OpenAI Codex (v0.149.1)            │\r\n');
      expect(det.getLastAgent()).toBe('Codex CLI');
    });

    describe('#1494 — the live permission dialog, however Ink draws it', () => {
      // Byte shapes from Windows dogfood panes (Claude Code, detector only,
      // no PermissionRequest hook). Commands, descriptions and paths were
      // replaced; the escapes and their order are as recorded.
      const OPTION = '\u001b[38;2;177;185;249m❯\u001b[38;2;153;153;153m\u001b[1C1. \u001b[38;2;177;185;249mYes';
      // First draw: the question row is placed by a CUP and glued to the
      // description row before it and the `❯ 1. Yes` row after it.
      const FIRST_DRAW =
        '\u001b[1m\u001b[23;2HBash command\u001b[m\u001b[25;4Hecho\u001b[1Chi\u001b[1C>\u001b[1Chello.txt'
        + '\u001b[38;2;153;153;153m\u001b[26;4HCreate hello.txt containing "hi"'
        + '\u001b[m\u001b[28;2HDo\u001b[1Cyou\u001b[1Cwant\u001b[1Cto\u001b[1Cproceed?'
        + '\u001b[29;2H' + OPTION
        + '\u001b[38;2;153;153;153m\u001b[30;4H2. \u001b[mYes,\u001b[1Cand\u001b[1Calways\u001b[1Callow\u001b[1Caccess\u001b[1Cto'
        + '\u001b[1m\u001b[31;7HC:\\work\u001b[22m\u001b[1Cfrom\u001b[1Cthis\u001b[1Cproject'
        + '\u001b[38;2;153;153;153m\u001b[32;4H3. \u001b[mNo\r\n';
      // Question row after a CR/LF, option row glued on by a CUP.
      const TRAILING_GLUE =
        '\r\n Do you want to proceed?\u001b[K\u001b[35;2H' + OPTION + '\u001b[m\r\n';
      // Question row glued to the row before it; the option row follows the CR/LF.
      const LEADING_GLUE =
        '\u001b[m\u001b[30;2HThis\u001b[1Ccommand\u001b[1Crequires\u001b[1Capproval'
        + '\u001b[32;2HDo\u001b[1Cyou\u001b[1Cwant\u001b[1Cto\u001b[1Cproceed?\r\n '
        + OPTION + '\u001b[K\u001b[m\r\n';
      // Full repaint once the transcript outgrows the viewport: no CUP before
      // the question, which is glued after the diff row by width padding and
      // autowrap.
      const PADDED_REPAINT =
        '\u001b[38;2;248;248;242m\u001b[2m 1 \u001b[22mhi' + ' '.repeat(120)
        + '\u001b[38;2;80;80;80m' + '╌'.repeat(64) + '\u001b[m Do you want to create \u001b[1mhello7.txt\u001b[22m?'
        + '\u001b[K\u001b[40;2H' + OPTION + '\u001b[m\r\n';

      const statuses = (cb: ReturnType<typeof vi.fn>) => cb.mock.calls.map((c) => c[0]);
      const APPROVAL = [{ agent: 'Claude Code', status: 'awaiting_input', message: 'Approval requested' }];
      const EDIT_APPROVAL = [{ agent: 'Claude Code', status: 'awaiting_input', message: 'Edit approval requested' }];

      it('emits awaiting_input for the first-draw frame', () => {
        const { det, cb } = claudeGated();
        det.feed(FIRST_DRAW);
        expect(statuses(cb)).toEqual(APPROVAL);
      });

      it('emits awaiting_input when only the following row is glued on', () => {
        const { det, cb } = claudeGated();
        det.feed(TRAILING_GLUE);
        expect(statuses(cb)).toEqual(APPROVAL);
      });

      it('emits awaiting_input when only the preceding row is glued on', () => {
        const { det, cb } = claudeGated();
        det.feed(LEADING_GLUE);
        expect(statuses(cb)).toEqual(APPROVAL);
      });

      it('emits awaiting_input for the padded full-repaint shape', () => {
        const { det, cb } = claudeGated();
        det.feed(PADDED_REPAINT);
        expect(statuses(cb)).toEqual(EDIT_APPROVAL);
      });

      it('emits awaiting_input when the filename wraps and the option is padded onto its row', () => {
        const { det, cb } = claudeGated();
        det.feed('\u001b[38;2;80;80;80m' + '╌'.repeat(40) + '\u001b[m\u001b[11;2HDo\u001b[1Cyou\u001b[1Cwant\u001b[1Cto'
          + '\u001b[1Cmake\u001b[1Cthis\u001b[1Cedit\u001b[1Cto\r\n \u001b[1mcalculator.html\u001b[22m?' + ' '.repeat(40)
          + '\u001b[38;2;177;185;249m❯ \u001b[38;2;153;153;153m1. \u001b[38;2;177;185;249mYes\u001b[K\u001b[m\r\n');
        expect(statuses(cb)).toEqual(EDIT_APPROVAL);
      });

      it('a tool approval on a cursor-positioned row still reads as awaiting_input', () => {
        const { det, cb } = claudeGated();
        det.feed('\u001b[K\u001b[35;2HAllow tool use for mcp__wmux__channel_post?\r\n ' + OPTION + '\u001b[K\u001b[m\r\n');
        expect(statuses(cb)).toEqual([{ agent: 'Claude Code', status: 'awaiting_input', message: 'Tool approval requested' }]);
      });

      it('reads the dialog as soon as its rows are drawn, with no line break yet', () => {
        const { det, cb } = claudeGated();
        det.feed(FIRST_DRAW.slice(0, -2) + '\u001b[35;1H');
        expect(statuses(cb)).toEqual(APPROVAL);
      });

      it('same result when the frame arrives split inside the CUP escape, in 512 B chunks or byte by byte', () => {
        const cut = FIRST_DRAW.indexOf('\u001b[29;2H') + 4;
        const a = claudeGated();
        a.det.feed(FIRST_DRAW.slice(0, cut));
        a.det.feed(FIRST_DRAW.slice(cut));
        expect(statuses(a.cb)).toEqual(APPROVAL);

        const padded = 'x'.repeat(300) + '\r\n' + FIRST_DRAW;
        const b = claudeGated();
        for (let i = 0; i < padded.length; i += 512) b.det.feed(padded.slice(i, i + 512));
        expect(statuses(b.cb)).toEqual(APPROVAL);

        for (const frame of [FIRST_DRAW, PADDED_REPAINT]) {
          const c = claudeGated();
          for (const ch of frame) c.det.feed(ch);
          expect(statuses(c.cb)).toHaveLength(1);
        }
      });

      it('a transcript row that is exactly the question stays silent on a full repaint', () => {
        // Claude asked to print the phrase on a line of its own. Every repaint
        // after the answer draws that row again, placed by a CUP.
        const { det, cb } = claudeGated();
        det.feed('\u001b[38;2;255;255;255m\u001b[29;1H● \u001b[mOK' + ' '.repeat(120)
          + '\u001b[30;3HDo\u001b[1Cyou\u001b[1Cwant\u001b[1Cto\u001b[1Cproceed?\r\n \u001b[1CEND' + ' '.repeat(80) + '\u001b[32;3H\r\n');
        det.feed('\u001b[38;2;255;255;255m● \u001b[mOK\r\n  Do you want to proceed?' + ' '.repeat(100) + 'END\r\n');
        expect(cb).not.toHaveBeenCalled();
      });

      describe('#1506 — rows separated by CR/LF, with no cursor positioning', () => {
        // A split or resize makes Claude re-emit its transcript as plain CRLF
        // lines. A reply that printed the question on a line of its own then
        // reads as a whole line with nothing else on it.
        const CRLF_TRANSCRIPT =
          '\u001b[38;2;255;255;255m● \u001b[mOK\u001b[K\r\n  Do you want to proceed?\u001b[K\r\n  END\u001b[K\r\n';
        const CRLF_TRANSCRIPT_EDIT =
          '\u001b[38;2;255;255;255m● \u001b[mOK\u001b[K\r\n  Do you want to create hello7.txt?\u001b[K\r\n\u001b[K\r\n  END\u001b[K\r\n';
        // The live dialog drawn with the same CRLF row breaks.
        const CRLF_DIALOG =
          '\r\n Do you want to proceed?\u001b[K\r\n ' + OPTION + '\u001b[K\u001b[m\r\n'
          + '   2. Yes, and don\'t ask again\u001b[K\r\n   3. No\u001b[K\r\n';

        const feedIn = (det: AgentDetector, s: string, size: number) => {
          for (let i = 0; i < s.length; i += size) det.feed(s.slice(i, i + size));
        };
        const splitAtCrLf = (det: AgentDetector, s: string) => {
          for (const part of s.split(/(?<=\r)(?=\n)/)) det.feed(part);
        };

        it('a transcript line that is exactly the question stays silent on every redraw', () => {
          const { det, cb } = claudeGated();
          for (const redraw of [CRLF_TRANSCRIPT, CRLF_TRANSCRIPT_EDIT, CRLF_TRANSCRIPT, CRLF_TRANSCRIPT_EDIT]) {
            det.feed(redraw);
            det.resetEmissionState(); // each redraw starts a new activity cycle
          }
          expect(cb).not.toHaveBeenCalled();
        });

        it('stays silent however the redraw is chunked', () => {
          for (const frame of [CRLF_TRANSCRIPT, CRLF_TRANSCRIPT_EDIT]) {
            for (const size of [1, 2, 7, 64]) {
              const { det, cb } = claudeGated();
              feedIn(det, frame, size);
              expect(cb).not.toHaveBeenCalled();
            }
            const { det, cb } = claudeGated();
            splitAtCrLf(det, frame);
            expect(cb).not.toHaveBeenCalled();
          }
        });

        it('the dialog drawn with CRLF rows still emits once, however it is chunked', () => {
          const whole = claudeGated();
          whole.det.feed(CRLF_DIALOG);
          expect(statuses(whole.cb)).toEqual(APPROVAL);
          for (const size of [1, 2, 7, 64]) {
            const { det, cb } = claudeGated();
            feedIn(det, CRLF_DIALOG, size);
            expect(statuses(cb)).toEqual(APPROVAL);
          }
          const { det, cb } = claudeGated();
          splitAtCrLf(det, CRLF_DIALOG);
          expect(statuses(cb)).toEqual(APPROVAL);
        });

        it('a framed file dialog drawn with CRLF rows still emits', () => {
          const { det, cb } = claudeGated();
          det.feed('│ Do you want to create hello.txt?   │\r\n│ ❯ 1. Yes                        │\r\n');
          expect(statuses(cb)).toEqual(EDIT_APPROVAL);
        });

        it('judges the question when the option row arrives, not before', () => {
          const { det, cb } = claudeGated();
          det.feed('\r\n Do you want to proceed?\u001b[K\r\n');
          expect(cb).not.toHaveBeenCalled();
          det.feed(' ' + OPTION + '\u001b[K\u001b[m\r\n');
          expect(statuses(cb)).toEqual(APPROVAL);
        });

        it('after the answer, a redraw of the transcript does not raise the dialog again', () => {
          const { det, cb } = claudeGated();
          det.feed(CRLF_DIALOG);
          expect(statuses(cb)).toEqual(APPROVAL);
          // The user answers: the daemon resets dedup, and a later split
          // redraws the transcript, which now holds the question as text.
          cb.mockClear();
          det.resetEmissionState();
          det.feed(CRLF_TRANSCRIPT);
          det.resetEmissionState();
          det.feed(CRLF_TRANSCRIPT);
          expect(cb).not.toHaveBeenCalled();
        });

        it('a tool approval line keeps its whole-line match', () => {
          const { det, cb } = claudeGated();
          det.feed('\r\n Allow tool use for Bash?\u001b[K\r\n');
          expect(statuses(cb)).toEqual([{ agent: 'Claude Code', status: 'awaiting_input', message: 'Tool approval requested' }]);
        });

        it('an OpenClaude pane keeps the whole-line approval match', () => {
          const det = new AgentDetector();
          const cb = vi.fn();
          det.onEvent(cb);
          det.feed('OpenClaude\n');
          cb.mockClear();
          det.feed('  Do you want to proceed?\r\n');
          expect(statuses(cb)).toEqual([{ agent: 'OpenClaude', status: 'awaiting_input', message: 'Approval requested' }]);
        });
      });

      describe('the WebFetch dialog (Claude Code 2.1.292, replayed PTY bytes)', () => {
        // Copied byte-for-byte from a 100-column pane of an isolated daemon,
        // with no PermissionRequest hook installed: the detector is the only
        // thing that raises this dialog's record there.
        const FETCH_DRAW =
          '\u001b[H\r\u001b[8B\u001b[38;2;153;153;153m⏺\u001b[3G\u001b[39m\u001b[1mFetch\u001b[22m(https://example.com)\r\u001b[2B'
          + `\u001b[38;2;177;185;249m${'─'.repeat(100)}\r`
          + '\u001b[1C\u001b[1B\u001b[1mFetch\r'
          + '\u001b[1C\u001b[1B\u001b[22m\u001b[38;2;153;153;153mClaude wants to fetch content from example.com\r'
          + `\u001b[1B\u001b[38;2;80;80;80m${'╌'.repeat(100)}\r`
          + '\u001b[1C\u001b[1B\u001b[39murl:\u001b[7Ghttps://example.com/\r'
          + '\u001b[1C\u001b[1Bprompt:\u001b[10GWhat\u001b[15Gis\u001b[18Gthe\u001b[22Gpage\u001b[27Gtitle?\r'
          + `\u001b[1B\u001b[38;2;80;80;80m${'╌'.repeat(100)}\r`
          + '\u001b[1C\u001b[1B\u001b[39mDo\u001b[5Gyou\u001b[9Gwant\u001b[14Gto\u001b[17Gallow\u001b[23GClaude\u001b[30Gto\u001b[33Gfetch\u001b[39Gthis\u001b[44Gcontent?\r'
          + '\u001b[1C\u001b[1B\u001b[38;2;177;185;249m❯\u001b[4G\u001b[38;2;153;153;153m1. \u001b[38;2;177;185;249mYes\r'
          + "\u001b[3C\u001b[1B\u001b[38;2;153;153;153m2. \u001b[39mYes,\u001b[12Gand\u001b[16Gdon't\u001b[22Gask\u001b[26Gagain\u001b[32Gfor\u001b[36G\u001b[1mexample.com\r"
          + '\u001b[3C\u001b[1B\u001b[22m\u001b[38;2;153;153;153m3. \u001b[39mNo,\u001b[11Gand\u001b[15Gtell\u001b[20GClaude\u001b[27Gwhat\u001b[32Gto\u001b[35Gdo\u001b[38Gdifferently\u001b[50G\u001b[1m(esc)\r'
          + '\u001b[4B\u001b[22m\u001b[K\r\u001b[2B\u001b[K\r\u001b[1B\u001b[K\r\u001b[1B\u001b[K\r\u001b[2C\u001b[1B\u001b[K\u001b[30;1H\u001b[19;2H';

        it('emits awaiting_input once, however the frame is chunked', () => {
          const whole = claudeGated();
          whole.det.feed(FETCH_DRAW);
          expect(statuses(whole.cb)).toEqual(APPROVAL);
          for (const size of [1, 7, 64, 512]) {
            const { det, cb } = claudeGated();
            for (let i = 0; i < FETCH_DRAW.length; i += size) det.feed(FETCH_DRAW.slice(i, i + size));
            expect(statuses(cb)).toEqual(APPROVAL);
          }
        });

        it('a 50-column pane wraps the question after "this": still read, once, from the next row', () => {
          // Same capture setup, the pane 50 columns wide when the dialog was drawn.
          const NARROW_DRAW =
            `\r\u001b[1B\u001b[38;2;80;80;80m${'╌'.repeat(50)}\u001b[39m\r\r\n`
            + '\u001b[2GDo\u001b[5Gyou\u001b[9Gwant\u001b[14Gto\u001b[17Gallow\u001b[23GClaude\u001b[30Gto\u001b[33Gfetch\u001b[39Gthis\r\r\n'
            + '\u001b[2Gcontent?\r\r\n'
            + '\u001b[2G\u001b[38;2;177;185;249m❯\u001b[4G\u001b[38;2;153;153;153m1.\u001b[7G\u001b[38;2;177;185;249mYes\u001b[39m\r\r\n'
            + "\u001b[4G\u001b[38;2;153;153;153m2.\u001b[7G\u001b[39mYes,\u001b[12Gand\u001b[16Gdon't\u001b[22Gask\u001b[26Gagain\u001b[32Gfor\u001b[36G\u001b[1mexample.net\u001b[22m\r\r\n"
            + '\u001b[4G\u001b[38;2;153;153;153m3.\u001b[7G\u001b[39mNo,\u001b[11Gand\u001b[15Gtell\u001b[20GClaude\u001b[27Gwhat\u001b[32Gto\u001b[35Gdo\u001b[38Gdifferently\r\r\n'
            + '\u001b[7G\u001b[1m(esc)\u001b[22m\r\r\n';
          for (const size of [NARROW_DRAW.length, 1, 7, 64]) {
            const { det, cb } = claudeGated();
            for (let i = 0; i < NARROW_DRAW.length; i += size) det.feed(NARROW_DRAW.slice(i, i + size));
            expect(statuses(cb)).toEqual(APPROVAL);
          }
        });

        it('the question as transcript text, with no option row under it, stays silent', () => {
          const { det, cb } = claudeGated();
          det.feed('\u001b[38;2;255;255;255m● \u001b[mOK\u001b[K\r\n  Do you want to allow Claude to fetch this content?\u001b[K\r\n  END\u001b[K\r\n');
          expect(cb).not.toHaveBeenCalled();
        });
      });

      describe('the WebSearch dialog (Claude Code 2.1.296, replayed PTY bytes)', () => {
        // The dialog frames copied byte-for-byte from a 120x40 pane and the same
        // dialog redrawn after a resize to 50x24 (main buffer, manual mode).
        // Its question is the plain "Do you want to proceed?": no new pattern.
        const WIDE_DRAW =
          '\u001b[38;2;153;153;153m⏺\u001b[3G\u001b[39m\u001b[1mWeb Search\u001b[22m("xterm.js headless terminal")\r'
          + '\u001b[2B\u001b[38;2;177;185;249m'
          + '─'.repeat(120)
          + '\r'
          + '\u001b[1B\u001b[39m \u001b[38;2;177;185;249m\u001b[1mTool use\r'
          + '\u001b[1B\u001b[22m\u001b[39m \u001b[2m│\u001b[22m \u001b[38;2;153;153;153mClaude wants to search the web for: xterm.js headless terminal\u001b[39m\u001b[K\r'
          + '\u001b[1B\u001b[38;2;80;80;80m'
          + '╌'.repeat(120)
          + '\u001b[39m\r\r\n'
          + '\u001b[2GWeb\u001b[6GSearch("xterm.js\u001b[23Gheadless\u001b[32Gterminal")\r\r\n'
          + '\u001b[38;2;80;80;80m'
          + '╌'.repeat(120)
          + '\u001b[39m\r\r\n'
          + '\u001b[2GDo\u001b[5Gyou\u001b[9Gwant\u001b[14Gto\u001b[17Gproceed?\r\r\n'
          + '\u001b[2G\u001b[38;2;177;185;249m❯\u001b[4G\u001b[38;2;153;153;153m1.\u001b[7G\u001b[38;2;177;185;249mYes\u001b[39m\r\r\n'
          + '\u001b[4G\u001b[38;2;153;153;153m2.\u001b[7G\u001b[39mYes,\u001b[12Gand\u001b[16Gdon\'t\u001b[22Gask\u001b[26Gagain\u001b[32Gfor\u001b[36GWeb\u001b[40GSearch\u001b[47Gcommands\u001b[56Gin\u001b[59G/private/tmp/claude-501/-Users-demouser-Desktop-codin…\r\r\n'
          + '\u001b[4G\u001b[38;2;153;153;153m3.\u001b[7G\u001b[39mNo\r\r\n'
          + '\r\r\n'
          + '\u001b[2G\u001b[38;2;153;153;153mEsc\u001b[6Gto\u001b[9Gcancel\u001b[16G·\u001b[18GTab\u001b[22Gto\u001b[25Gamend\u001b[39m\r\r\n'
          + '\u001b[1C\u001b[5A';
        const NARROW_DRAW =
          '\u001b[38;2;153;153;153m⏺\u001b[3G\u001b[39m\u001b[1mWeb\u001b[7GSearch\u001b[22m("xterm.js\u001b[24Gheadless\u001b[33Gterminal")\r\r\n'
          + '\r\r\n'
          + '\u001b[38;2;177;185;249m'
          + '─'.repeat(50)
          + '\u001b[39m\r\r\n'
          + '\u001b[2G\u001b[38;2;177;185;249m\u001b[1mTool\u001b[7Guse\u001b[22m\u001b[39m\r\r\n'
          + '\u001b[2G\u001b[2m│\u001b[4G\u001b[22m\u001b[38;2;153;153;153mClaude\u001b[11Gwants\u001b[17Gto\u001b[20Gsearch\u001b[27Gthe\u001b[31Gweb\u001b[35Gfor:\u001b[40Gxterm.js\u001b[39m\r\r\n'
          + '\u001b[2G\u001b[2m│\u001b[4G\u001b[22m\u001b[38;2;153;153;153mheadless\u001b[13Gterminal\u001b[39m\r\r\n'
          + '\u001b[38;2;80;80;80m'
          + '╌'.repeat(50)
          + '\u001b[39m\r\r\n'
          + '\u001b[2GWeb\u001b[6GSearch("xterm.js\u001b[23Gheadless\u001b[32Gterminal")\r\r\n'
          + '\u001b[38;2;80;80;80m'
          + '╌'.repeat(50)
          + '\u001b[39m\r\r\n'
          + '\u001b[2GDo\u001b[5Gyou\u001b[9Gwant\u001b[14Gto\u001b[17Gproceed?\r\r\n'
          + '\u001b[2G\u001b[38;2;177;185;249m❯\u001b[4G\u001b[38;2;153;153;153m1.\u001b[7G\u001b[38;2;177;185;249mYes\u001b[39m\r\r\n'
          + '\u001b[4G\u001b[38;2;153;153;153m2.\u001b[7G\u001b[39mNo\r\r\n'
          + '\r\r\n'
          + '\u001b[2G\u001b[38;2;153;153;153mEsc\u001b[6Gto\u001b[9Gcancel\u001b[16G·\u001b[18GTab\u001b[22Gto\u001b[25Gamend\u001b[39m\r\r\n'
          + '\u001b[1C\u001b[4A';

        it.each([['120 columns', WIDE_DRAW], ['50 columns', NARROW_DRAW]])('%s: emits awaiting_input once, however the frame is chunked', (_label, draw) => {
          for (const size of [draw.length, 1, 7, 64, 512]) {
            const { det, cb } = claudeGated();
            for (let i = 0; i < draw.length; i += size) det.feed(draw.slice(i, i + size));
            expect(statuses(cb)).toEqual(APPROVAL);
          }
        });
      });

      describe('#1931 — a dialog drawn over cells that already held its characters', () => {
        // The second Bash dialog of a session, copied byte-for-byte from a
        // 100x30 Windows pane (Claude Code 2.1.294, isolated daemon, no
        // PermissionRequest hook). The renderer moves the cursor forward over
        // a cell that already shows the right character instead of writing it
        // again, so the `o` of "proceed" (and the `t` of "to" in the
        // description) never reach the wire: `pr ESC[1C ceed?`. Only the
        // working-directory path was replaced.
        const H = '─'.repeat(100);
        const D = '╌'.repeat(100);
        const SECOND_DIALOG =
          `\u001b[17;1H${H}\u001b[18;2HBash\u001b[1Ccommand\r\n Tip: auto mode handles these prompts\u001b[1Cf\u001b[2C you\u001b[1C— choose "switch\u001b[1Cto\u001b[1Cauto\u001b[1Cmode"\u001b[1Cbelow`
          + `\u001b[20;2HWrite\u001b[1Ckey-test \u001b[1Co fx-d.txt in the\u001b[1Cworking\u001b[1Cdirectory\r\n${D}`
          + `\u001b[22;2Hecho\u001b[1Ckey-test\u001b[1C>\u001b[1Cfx-d.txt\r\n${D}`
          + '\u001b[24;2HDo\u001b[1Cyou want to pr\u001b[1Cceed?\u001b[1C\u001b[K\u001b[25;2H❯\u001b[1C1.\u001b[1CYes\r\n'
          + '   2. Yes, and always allow access to C:\\work from this project     \u001b[1C3.\u001b[1CYes,\u001b[1Cand\u001b[1Cswitch\u001b[1Cto\u001b[1Cauto\u001b[1Cmode\u001b[1C·\u001b[1Cauto\u001b[1Cmode\u001b[1Chandles\u001b[1Cthese\u001b[1Cprompts\u001b[1Cfor\u001b[1Cyou\r\n'
          + `   4. No${' '.repeat(92)}\u001b[29;3H\u001b[K\u001b[30;2HEsc to cancel · Tab\u001b[1Cto amend\u001b[K`;

        it('emits awaiting_input once, however the frame is chunked', () => {
          for (const size of [SECOND_DIALOG.length, 1, 7, 64, 512]) {
            const { det, cb } = claudeGated();
            for (let i = 0; i < SECOND_DIALOG.length; i += size) det.feed(SECOND_DIALOG.slice(i, i + size));
            expect(statuses(cb)).toEqual(APPROVAL);
          }
        });

        it('a full draw and a later partial redraw of the same dialog emit once', () => {
          const { det, cb } = claudeGated();
          det.feed('\u001b[24;2HDo\u001b[1Cyou\u001b[1Cwant\u001b[1Cto\u001b[1Cproceed?\u001b[K\u001b[25;2H❯\u001b[1C1.\u001b[1CYes\r\n');
          det.feed('\u001b[24;2HDo\u001b[1Cyou want to pr\u001b[1Cceed?\u001b[1C\u001b[K\u001b[25;2H❯\u001b[1C1.\u001b[1CYes\r\n');
          expect(statuses(cb)).toEqual(APPROVAL);
        });

        it('a skipped cell in the option row still reads as the option', () => {
          for (const option of ['❯\u001b[1C1\u001b[2CYes', '\u001b[1C\u001b[1C1.\u001b[1CYes', '❯\u001b[1C1.\u001b[1CY\u001b[1Cs']) {
            const { det, cb } = claudeGated();
            det.feed(`\u001b[24;2HDo\u001b[1Cyou\u001b[1Cwant\u001b[1Cto\u001b[1Cproceed?\u001b[K\u001b[25;2H${option}\r\n`);
            expect(statuses(cb)).toEqual(APPROVAL);
          }
        });

        it.each([
          ['every cell of both rows skipped', '\u001b[24;2H\u001b[23C\u001b[K\u001b[25;2H\u001b[8C\r\n'],
          ['"proceed" skipped but its "?"', '\u001b[24;2HDo\u001b[1Cyou\u001b[1Cwant\u001b[1Cto\u001b[1C\u001b[6C?\u001b[K\u001b[25;2H❯\u001b[1C1.\u001b[1CYes\r\n'],
          ['the option row skipped but its "."', '\u001b[24;2HDo\u001b[1Cyou\u001b[1Cwant\u001b[1Cto\u001b[1Cproceed?\u001b[K\u001b[25;2H\u001b[3C.\u001b[4C\r\n'],
        ])('a row made mostly of skipped cells stays silent: %s', (_, frame) => {
          const { det, cb } = claudeGated();
          det.feed(frame);
          expect(cb).not.toHaveBeenCalled();
        });

        it('a quoted question with skipped cells inside a sentence stays silent', () => {
          const { det, cb } = claudeGated();
          det.feed('\u001b[12;2HIf\u001b[1Cit\u001b[1Casks\u001b[1C"Do\u001b[1Cyou want to pr\u001b[1Cceed?"\u001b[1Csay\u001b[1Cno\u001b[13;2H❯\u001b[1C1.\u001b[1CYes\r\n');
          expect(cb).not.toHaveBeenCalled();
        });
      });

      it('a dialog row redrawn before the answer does not re-raise the dialog when a clear completes its line', () => {
        const { det, cb } = claudeGated();
        // The dialog is drawn, then laid out again two rows lower (diff redraw
        // skipping unchanged cells). No CR/LF ends that line yet.
        det.feed('\u001b[m\u001b[17;2HDo\u001b[1Cyou\u001b[1Cwant\u001b[1Cto\u001b[1Ccreate\u001b[1m\u001b[1Chello1.txt\u001b[22m?'
          + '\u001b[18;2H' + OPTION + '\u001b[38;2;153;153;153m\u001b[20;4H3. \u001b[mNo\u001b[35;1H\u001b[K');
        det.feed('\u001b[m\u001b[19;2HDo you want to create \u001b[1mhello1.\u001b[1Cxt\u001b[22m?\u001b[K\u001b[38;2;177;185;249m\u001b[20;2H❯'
          + '\u001b[38;2;153;153;153m\u001b[1C1\u001b[38;2;177;185;249m\u001b[2CYes\u001b[38;2;153;153;153m\u001b[24;2HEsc to cancel · Tab to amend\u001b[m');
        expect(statuses(cb).length).toBeGreaterThan(0);
        // The user answers: the daemon resets dedup, Claude clears the dialog.
        cb.mockClear();
        det.resetEmissionState();
        det.feed('\u001b[13;1H' + ' '.repeat(40) + '\u001b[15;2H\u001b[K\r\n' + ' '.repeat(40) + '\u001b[17;2H\u001b[K\r\n');
        expect(cb).not.toHaveBeenCalled();
      });

      it('a lone question row completed by the post-answer clear stays silent', () => {
        // Same hazard with a partial redraw of the question row alone.
        const { det, cb } = claudeGated();
        det.feed('\u001b[19;2HDo you want to create \u001b[1mhello1.\u001b[1Cxt\u001b[22m?\u001b[K');
        det.feed('\u001b[15;2H\u001b[K\r\n');
        expect(cb).not.toHaveBeenCalled();
      });

      it('a cursor-positioned row quoting the phrase inside a sentence stays silent', () => {
        const { det, cb } = claudeGated();
        det.feed('\u001b[12;2HIf\u001b[1Cthe\u001b[1CCLI\u001b[1Casks\u001b[1C"Do\u001b[1Cyou\u001b[1Cwant\u001b[1Cto\u001b[1Cproceed?",'
          + '\u001b[13;2Hchoose\u001b[1Cno.\u001b[14;2HDo\u001b[1Cyou\u001b[1Cwant\u001b[1Cto\u001b[1Cproceed?\u001b[1Cthen\u001b[1Cstop\r\n');
        det.feed('\u001b[36;1H❯ Without using any tools, reply with one prose sentence that contains the exact words \'Do you want to proceed?\' in the\r\n');
        expect(cb).not.toHaveBeenCalled();
      });

      it('a pane another agent owns does not read the Claude-shaped frame', () => {
        // #1474: status patterns belong to the pane's lastAgent only.
        const det = new AgentDetector();
        const cb = vi.fn();
        det.onEvent(cb);
        det.feed('\u001b[9;1H│ >_ OpenAI Codex (v0.149.1)            │\r\n');
        expect(det.getLastAgent()).toBe('Codex CLI');
        cb.mockClear();
        det.feed(FIRST_DRAW);
        det.feed(PADDED_REPAINT);
        expect(cb).not.toHaveBeenCalled();
      });

      it('an idle prompt drawn on a cursor-positioned row is not read as waiting', () => {
        // The dialog scan is Claude's and approval-only: OpenClaude's bare `>`
        // input row must not report Ready for input from inside a repaint.
        const det = new AgentDetector();
        const cb = vi.fn();
        det.onEvent(cb);
        det.feed('OpenClaude\n');
        expect(det.getLastAgent()).toBe('OpenClaude');
        cb.mockClear();
        det.feed('\u001b[10;1H⏺ Working on it\u001b[12;1H>\u001b[13;1Hesc to interrupt\r\n');
        expect(cb).not.toHaveBeenCalled();
      });
    });

    describe('manual-mode footer (default permission mode, no splash)', () => {
      // A fan-out worker launched as `claude "<prompt>"` in the default
      // permission mode: OSC title, then this footer. No splash, no
      // `shift+tab to cycle`, no `bypass permissions on`.
      const TITLE = '\u001b[?25l\u001b]0;✳ Claude Code\u0007\u001b[H';
      const FOOTER_SPACED = '\r\u001b[2C\u001b[2B\u001b[38;2;153;153;153m⏸ manual mode on · ← for agents\u001b[39m\u001b[24;1H\u001b[21;3H\u001b[?25h\r';
      const FOOTER_CURSOR_DRAWN = '\r\r\n\u001b[3G\u001b[38;2;153;153;153m⏸\u001b[5Gmanual\u001b[12Gmode\u001b[17Gon\u001b[20G·\u001b[22Gesc\u001b[26Gto\u001b[29Ginterrupt\u001b[39G·\u001b[41G←\u001b[43G2\u001b[45Gagents\u001b[39m\r\r\n';

      for (const [name, footer] of [['spaced', FOOTER_SPACED], ['cursor-drawn', FOOTER_CURSOR_DRAWN]] as const) {
        it(`opens the gate from the OSC title + ${name} footer, and the prompt emits`, () => {
          const det = new AgentDetector();
          const cb = vi.fn();
          det.onEvent(cb);
          det.feed(TITLE);
          det.feed(footer);
          expect(det.getLastAgent()).toBe('Claude Code');
          det.feed(PROCEED_CURSOR_DRAWN);
          expect(cb.mock.calls.map((c) => c[0].status)).toEqual(['running', 'awaiting_input']);
        });
      }

      it('does not emit waiting for the footer — it is on screen mid-turn too', () => {
        const det = new AgentDetector();
        const cb = vi.fn();
        det.onEvent(cb);
        det.feed(FOOTER_CURSOR_DRAWN);   // prompt half first (evidence stored)
        det.feed(TITLE);                 // banner half opens the gate
        expect(cb.mock.calls.map((c) => c[0].status)).toEqual(['running']);
      });

      it('the footer alone does not open the gate', () => {
        const det = new AgentDetector();
        det.feed(FOOTER_SPACED);
        expect(det.getLastAgent()).toBeNull();
      });
    });
  });
});
