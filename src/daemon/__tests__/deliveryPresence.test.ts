// @wmux-lane unit
// The platform is an injected value here; no OS call is made, so Windows cannot change the result.
//
// The daemon's answer for a delivery: a verified agent (a tracked process in
// the foreground, or, with nothing attributed, its plain prompt on screen with
// the cursor on it) in plain input mode, else none. The frames are Claude Code
// 2.1.322 and Codex rows as read from a live pane.
import { describe, expect, it } from 'vitest';
import { deliveryPresence, promptGrant, type DeliveryPresenceDeps, type PresenceSession } from '../deliveryPresence';
import type { DeliveryFrame } from '../deliveryComposer';

const RULE = '─'.repeat(57);
/** Claude's plain prompt, empty; the cursor on the prompt row. */
const CLAUDE_PLAIN = ['⏺ ok', '', RULE, '❯\u00a0', RULE, '  ⏵⏵ auto mode on (shift+tab to cycle)'];
/** Claude in `!` shell mode with nothing typed (Ctrl+C twice after a `!` command). */
const CLAUDE_BANG = ['⏺ ok', '', RULE, '!\u00a0', RULE, '  ! for shell mode'];
const CLAUDE_DRAFT = ['⏺ ok', '', RULE, '❯\u00a0half a thought', RULE, '  ⏵⏵ auto mode on (shift+tab to cycle)'];
/** A live Claude under tmux: the status line sits at column 0 under the composer. */
const CLAUDE_TMUX = [...CLAUDE_PLAIN, '[0] 0:claude*                         "host" 12:01'];

function frame(rows: string[], cursorRow = rows.findIndex((r) => r.startsWith('❯'))): DeliveryFrame {
  return { rows: Object.assign([...rows], { undimmed: rows }), cursorRow };
}

function deps(over: Partial<DeliveryPresenceDeps> & { s?: Partial<PresenceSession> } = {}): DeliveryPresenceDeps & { probes: number } {
  const d = {
    probes: 0,
    session: (): PresenceSession => ({ shellPid: 10, exec: false, commandRunning: undefined, namedSlug: 'claude', bracketedPaste: true, ...over.s }),
    tracked: () => ({ alive: true, slug: 'claude' as const }),
    probe: async () => { d.probes++; return true; },
    reprobe: async () => { d.probes++; return true; },
    canReprobe: () => true,
    agentRunning: async () => true,
    processRunning: async () => true,
    ownedRoot: async () => false,
    agentPid: () => 42,
    holdsForeground: async () => true as boolean | undefined,
    frame: async (): Promise<DeliveryFrame | null> => frame(CLAUDE_PLAIN),
    platform: 'darwin' as NodeJS.Platform,
    ...over,
  };
  return d;
}

const FULL = { tier: 'process', slug: 'claude', input: 'full', bracketedPaste: true };

describe('deliveryPresence: the process tier', () => {
  it('a tracked agent running in the foreground, its plain prompt empty: the full text, no probe', async () => {
    const d = deps();
    expect(await deliveryPresence(d, 'p', 'claude')).toEqual(FULL);
    expect(d.probes).toBe(0);
  });

  it('a pane whose tree is paused is none, before any liveness read', async () => {
    const d = deps({ treePaused: (id) => id === 'p' });
    expect(await deliveryPresence(d, 'p', 'claude')).toEqual({ tier: 'none', reason: 'tree-paused' });
    expect(d.probes).toBe(0);
  });

  it('an ended tracked agent is none, whatever the screen still shows', async () => {
    // With no shell report the re-probe looks once: nothing under the shell.
    expect(await deliveryPresence(deps({ tracked: () => ({ alive: false, slug: 'claude' }), noAgentUnderShell: () => true }), 'p', 'claude')).toEqual({ tier: 'none', reason: 'agent-ended' });
    // At its prompt, with no re-probe.
    const d = deps({ s: { commandRunning: false }, tracked: () => ({ alive: false, slug: 'claude' }),
      reprobe: async () => { throw new Error('no re-probe at the prompt'); } });
    expect(await deliveryPresence(d, 'p', 'claude')).toEqual({ tier: 'none', reason: 'agent-ended' });
  });

  it('reads liveness fresh: a cached-alive agent the process table no longer shows is none', async () => {
    expect(await deliveryPresence(deps({ agentRunning: async () => false }), 'p', undefined)).toEqual({ tier: 'none', reason: 'not-running' });
  });

  it('^Z: an agent behind the shell is not-foreground; an unreadable foreground is its own reason', async () => {
    expect(await deliveryPresence(deps({ holdsForeground: async () => false }), 'p', undefined)).toEqual({ tier: 'none', reason: 'not-foreground' });
    expect(await deliveryPresence(deps({ holdsForeground: async () => undefined }), 'p', undefined)).toEqual({ tier: 'none', reason: 'foreground-unknown' });
  });

  it("`!` shell mode with an empty line is none, even for a verified process", async () => {
    expect(await deliveryPresence(deps({ frame: async () => frame(CLAUDE_BANG, 3) }), 'p', 'claude')).toEqual({ tier: 'none', reason: 'composer-mode' });
  });

  it('a draft holds at the paste; at the Enter the prompt holds our paste and passes', async () => {
    const d = deps({ frame: async () => frame(CLAUDE_DRAFT) });
    expect(await deliveryPresence(d, 'p', 'claude')).toEqual({ tier: 'none', reason: 'composer-busy' });
    // At the Enter a yes also says whether our paste is in the composer.
    expect(await deliveryPresence(d, 'p', 'claude', { phase: 'enter', shownProbe: 'half a thought' })).toEqual({ ...FULL, pasteShown: true });
    // The input box holds something that is not this delivery's paste: no Enter, nothing taken back.
    expect(await deliveryPresence(d, 'p', 'claude', { phase: 'enter', shownProbe: 'not there' })).toEqual({ tier: 'none', reason: 'composer-busy', pasteShown: false });
  });

  it('an exec root that is stopped, or not in the foreground, is not verified', async () => {
    const exec = { s: { exec: true }, tracked: () => undefined, ownedRoot: async () => true };
    expect(await deliveryPresence(deps({ ...exec, processRunning: async () => false }), 'p', undefined)).toEqual({ tier: 'none', reason: 'not-running' });
    expect(await deliveryPresence(deps({ ...exec, holdsForeground: async () => false }), 'p', undefined)).toEqual({ tier: 'none', reason: 'not-foreground' });
    expect(await deliveryPresence(deps({ ...exec, holdsForeground: async () => undefined }), 'p', undefined)).toEqual({ tier: 'none', reason: 'foreground-unknown' });
  });

  it('at the Enter, a collapsed paste counts only when it carries this paste\'s own count and is alone', async () => {
    const collapsed = (row: string) => deps({ frame: async () => frame(['⏺ ok', RULE, `❯\u00a0${row}`, RULE]) });
    const enter = { phase: 'enter' as const, shownProbe: '━━━ WMUX A2A ━━━', shownLines: 10, shownChars: 300 };
    expect(await deliveryPresence(collapsed('[Pasted text #1 +10 lines]'), 'p', 'claude', enter)).toEqual({ ...FULL, pasteShown: true });
    // Someone else's paste (another count), or theirs next to ours.
    expect(await deliveryPresence(collapsed('[Pasted text #2 +3 lines]'), 'p', 'claude', enter)).toEqual({ tier: 'none', reason: 'composer-busy', pasteShown: false });
    expect(await deliveryPresence(collapsed('[Pasted text #1 +10 lines][Pasted text #2 +3 lines]'), 'p', 'claude', enter)).toEqual({ tier: 'none', reason: 'composer-busy', pasteShown: false });
  });

  it('Codex on the process tier reads its signature alone (its cursor was not measured)', async () => {
    // The placeholder is dim: the undimmed copy is the bare prompt.
    const codex = (cursorRow: number): DeliveryFrame => ({ rows: Object.assign(['• done', '› Ask Codex to do anything', '  gpt-5 medium · ~/project'], { undimmed: ['• done', '›', '  gpt-5 medium · ~/project'] }), cursorRow });
    const d = deps({ tracked: () => ({ alive: true, slug: 'codex' }), s: { namedSlug: 'codex' }, frame: async () => codex(-1) });
    expect(await deliveryPresence(d, 'p', 'codex')).toEqual({ ...FULL, slug: 'codex' });
  });

  it('Codex reporting a turn running is held at the paste; at its Enter, and for Claude, the composer decides', async () => {
    const codex = (): DeliveryFrame => ({ rows: Object.assign(['• Working (3s • esc to interrupt)', '› Ask Codex to do anything', '  gpt-5 medium · ~/project'], { undimmed: ['• Working (3s • esc to interrupt)', '›', '  gpt-5 medium · ~/project'] }), cursorRow: -1 });
    const working = { tracked: () => ({ alive: true, slug: 'codex' as const }), s: { namedSlug: 'codex' as const, programWorking: true }, frame: async () => codex() };
    expect(await deliveryPresence(deps(working), 'p', 'codex')).toEqual({ tier: 'none', reason: 'agent-working' });
    // Its turn over: typed.
    expect(await deliveryPresence(deps({ ...working, s: { namedSlug: 'codex', programWorking: false } }), 'p', 'codex')).toEqual({ ...FULL, slug: 'codex' });
    // Claude takes a message typed mid-turn.
    expect(await deliveryPresence(deps({ s: { programWorking: true } }), 'p', 'claude')).toEqual(FULL);
    // A turn that starts while the screen is read still counts.
    let started = false;
    const late = deps({ ...working, s: { namedSlug: 'codex' }, frame: async () => { started = true; return codex(); } });
    const session = late.session;
    late.session = (id) => { const s = session(id); return s && { ...s, programWorking: started }; };
    expect(await deliveryPresence(late, 'p', 'codex')).toEqual({ tier: 'none', reason: 'agent-working' });
  });

  it('a frame that cannot be read is composer-unknown', async () => {
    expect(await deliveryPresence(deps({ frame: async () => null }), 'p', 'claude')).toEqual({ tier: 'none', reason: 'composer-unknown' });
  });

  it('an agent whose plain prompt wmux does not know gets the pointer only', async () => {
    const d = deps({ tracked: () => ({ alive: true, slug: 'gemini' }), s: { namedSlug: 'gemini', bracketedPaste: false } });
    expect(await deliveryPresence(d, 'p', undefined)).toEqual({ tier: 'process', slug: 'gemini', input: 'pointer', bracketedPaste: false });
  });

  it('Windows has no foreground read: a running tracked agent in plain mode is enough there', async () => {
    expect(await deliveryPresence(deps({ platform: 'win32', holdsForeground: async () => false }), 'p', undefined)).toEqual(FULL);
  });

  it('another agent than the one addressed is none', async () => {
    expect(await deliveryPresence(deps(), 'p', 'codex')).toEqual({ tier: 'none', reason: 'other-agent' });
  });

  it('an exec unit counts only when its root is verified to be the agent', async () => {
    const exec = { s: { exec: true }, tracked: () => undefined, probe: async () => true };
    // A supervised command that is not the agent (a REPL, a dev server, `claude; exec zsh`).
    const repl = { frame: async () => frame(['Welcome to Node.js v22', '> '], 1) };
    expect(await deliveryPresence(deps({ ...exec, ...repl, ownedRoot: async () => false }), 'p', undefined)).toEqual({ tier: 'none', reason: 'composer-unknown' });
    expect(await deliveryPresence(deps({ ...exec, ownedRoot: async () => true }), 'p', undefined)).toEqual(FULL);
  });

  it('a gone session is none', async () => {
    expect(await deliveryPresence(deps({ session: () => undefined }), 'p', undefined)).toEqual({ tier: 'none', reason: 'no-session' });
  });
});

// A reused pane: an earlier Claude's record still reads alive (its death was
// missed, or the pick was made mid-launch) while a new command runs there.
describe('deliveryPresence: a tracked agent not running under a running command', () => {
  /** The tracker: the stale record until the probe names `next` (or nothing). */
  function reused(
    next: { slug: 'claude' | 'codex'; running: boolean } | null,
    s: Partial<PresenceSession> = { commandRunning: true },
    opts: { oldGone?: boolean; restarted?: boolean; agentInTree?: boolean } = {},
  ) {
    let current: { alive: boolean; slug: 'claude' | 'codex'; pid: number } = { alive: true, slug: 'claude', pid: 41 };
    const lines: string[] = [];
    const d = deps({
      s,
      tracked: () => ({ alive: current.alive, slug: current.slug }),
      agentPid: () => current.pid,
      probe: async () => { throw new Error('the named-agent probe is not the re-probe'); },
      reprobe: async () => {
        d.probes++;
        if (next) current = { alive: true, slug: next.slug, pid: 77 };
        // As AgentProcessTracker.reprobeNow: a tracked pid gone from the table has its death recorded.
        else if (opts.oldGone) current = { ...current, alive: false };
        return true;
      },
      agentRunning: async () => current.pid === 77 && !!next?.running,
      ...(opts.restarted !== undefined ? { restartedSince: () => opts.restarted === true } : {}),
      noAgentUnderShell: () => opts.agentInTree === false,
      log: (line) => lines.push(line),
    });
    return { d, lines };
  }

  it('the probe names the new agent once: verified on it, and the change is logged', async () => {
    const { d, lines } = reused({ slug: 'claude', running: true });
    expect(await deliveryPresence(d, 'p', undefined)).toEqual(FULL);
    expect(d.probes).toBe(1);
    expect(lines).toEqual(['[delivery-presence] pane "p": tracked claude pid 41 is not running under a running command; re-probe → claude pid 77']);
  });

  it('the probe names nothing yet: attribution-pending (kept, typed later), probed once, never in a loop', async () => {
    const { d, lines } = reused(null);
    expect(await deliveryPresence(d, 'p', 'claude')).toEqual({ tier: 'none', reason: 'attribution-pending' });
    expect(d.probes).toBe(1);
    expect(lines[0]).toMatch(/re-probe → still pending$/);
  });

  it("the agent ended and a plain command (vim) runs: once the re-probe records the old pid's exit, agent-ended (no agent), not pending", async () => {
    const { d, lines } = reused(null, { commandRunning: true }, { oldGone: true, agentInTree: false });
    expect(await deliveryPresence(d, 'p', 'claude')).toEqual({ tier: 'none', reason: 'agent-ended' });
    expect(d.probes).toBe(1);
    expect(lines[0]).toMatch(/re-probe → its exit, no agent named$/);
  });

  it('a fast relaunch: the old pid is dead, a new claude is in the tree but not settled yet: still pending (stored), never agent-ended', async () => {
    const { d, lines } = reused(null, { commandRunning: true }, { oldGone: true, agentInTree: true });
    expect(await deliveryPresence(d, 'p', 'claude')).toEqual({ tier: 'none', reason: 'attribution-pending' });
    expect(lines[0]).toMatch(/re-probe → still pending$/);
  });

  it('the probe names another agent than the one addressed: other-agent', async () => {
    const { d } = reused({ slug: 'codex', running: true });
    expect(await deliveryPresence(d, 'p', 'claude')).toEqual({ tier: 'none', reason: 'other-agent' });
  });

  it("a reused pane whose new agent's SessionStart (startup/resume) rebound it: named again even with no shell report, not not-running", async () => {
    const { d, lines } = reused({ slug: 'claude', running: true }, { commandRunning: undefined }, { restarted: true });
    expect(await deliveryPresence(d, 'p', 'claude')).toEqual(FULL);
    expect(d.probes).toBe(1);
    expect(lines).toEqual(['[delivery-presence] pane "p": tracked claude pid 41 is not running after the agent restarted; re-probe → claude pid 77']);
  });

  it('the same reused pane with no restart mark stays not-running, with no probe', async () => {
    const { d } = reused({ slug: 'claude', running: true }, { commandRunning: undefined }, { restarted: false });
    expect(await deliveryPresence(d, 'p', 'claude')).toEqual({ tier: 'none', reason: 'not-running' });
    expect(d.probes).toBe(0);
  });

  it('a stopped agent with no command running (or no shell report) is not-running, with no probe', async () => {
    for (const commandRunning of [false, undefined]) {
      const { d, lines } = reused({ slug: 'claude', running: true }, { commandRunning });
      expect(await deliveryPresence(d, 'p', 'claude')).toEqual({ tier: 'none', reason: 'not-running' });
      expect(d.probes).toBe(0);
      expect(lines).toEqual([]);
    }
  });
});

describe('deliveryPresence: the screen tier (nothing attributed)', () => {
  const untracked = { tracked: () => undefined };

  it('the plain prompt with the cursor on it is screen-verified', async () => {
    expect(await deliveryPresence(deps(untracked), 'p', undefined)).toEqual({ ...FULL, tier: 'screen' });
  });

  it('under tmux: the status line under a live prompt does not refuse it while the cursor is in the prompt', async () => {
    expect(await deliveryPresence(deps({ ...untracked, frame: async () => frame(CLAUDE_TMUX) }), 'p', undefined)).toEqual({ ...FULL, tier: 'screen' });
  });

  it("a dead agent's leftover frame with an indented shell prompt after it: the cursor is not in the prompt", async () => {
    const rows = [...CLAUDE_PLAIN, '  user@host ~ % '];
    expect(await deliveryPresence(deps({ ...untracked, frame: async () => frame(rows, rows.length - 1) }), 'p', undefined))
      .toEqual({ tier: 'none', reason: 'no-screen-proof' });
  });

  it('a foreground viewer (tail -f) printing a frame: the cursor sits under it, not in the prompt', async () => {
    const rows = [...CLAUDE_PLAIN, ''];
    expect(await deliveryPresence(deps({ ...untracked, frame: async () => frame(rows, rows.length - 1) }), 'p', undefined))
      .toEqual({ tier: 'none', reason: 'no-screen-proof' });
  });

  it('a shell at its prompt, a probe still running, or no nameable agent: none', async () => {
    expect(await deliveryPresence(deps({ ...untracked, s: { commandRunning: false } }), 'p', undefined)).toEqual({ tier: 'none', reason: 'shell-at-prompt' });
    expect(await deliveryPresence(deps({ ...untracked, probe: async () => false }), 'p', undefined)).toEqual({ tier: 'none', reason: 'attribution-pending' });
    expect(await deliveryPresence(deps({ ...untracked, s: { namedSlug: undefined } }), 'p', undefined)).toEqual({ tier: 'none', reason: 'no-screen-proof' });
    // No pointer on the screen tier: an agent wmux cannot read gets nothing there.
    expect(await deliveryPresence(deps({ ...untracked, s: { namedSlug: 'gemini' } }), 'p', undefined)).toEqual({ tier: 'none', reason: 'no-screen-proof' });
  });

  it('Codex is never verified from its screen alone: where it keeps the cursor is not known', async () => {
    // The placeholder is dim: the undimmed copy is the bare prompt.
    const codex = (cursorRow: number): DeliveryFrame => ({ rows: Object.assign(['• done', '› Ask Codex to do anything', '  gpt-5 medium · ~/project'], { undimmed: ['• done', '›', '  gpt-5 medium · ~/project'] }), cursorRow });
    expect(await deliveryPresence(deps({ ...untracked, s: { namedSlug: 'codex' }, frame: async () => codex(1) }), 'p', 'codex'))
      .toEqual({ tier: 'none', reason: 'no-screen-proof' });
  });

  it('`!` mode on the screen tier is composer-mode', async () => {
    expect(await deliveryPresence(deps({ ...untracked, frame: async () => frame(CLAUDE_BANG, 3) }), 'p', undefined)).toEqual({ tier: 'none', reason: 'composer-mode' });
  });
});

describe('deliveryPresence at the Enter', () => {
  it('a refusal says whether the pane still shows the paste, so main takes back only what it typed', async () => {
    // The agent ended and its shell is back at the prompt.
    const ended = { s: { commandRunning: false }, tracked: () => ({ alive: false, slug: 'claude' as const }) };
    const shown = ['user@host ~ % [wmux] A2A task t-1 is waiting'];
    expect(await deliveryPresence(deps({ ...ended, frame: async () => frame(shown, 0) }), 'p', 'claude', { phase: 'enter', shownProbe: '[wmux] A2A task t-1' }))
      .toEqual({ tier: 'none', reason: 'agent-ended', pasteShown: true });
    expect(await deliveryPresence(deps({ ...ended, frame: async () => frame(['user@host ~ % '], 0) }), 'p', 'claude', { phase: 'enter', shownProbe: '[wmux] A2A task t-1' }))
      .toEqual({ tier: 'none', reason: 'agent-ended', pasteShown: false });
  });
});

describe('promptGrant: a daemon-typed prompt, by its author', () => {
  const POINTER = { tier: 'process', slug: 'gemini', input: 'pointer', bracketedPaste: true } as const;
  it("the owner's prompt and wmux's own line go to an agent with no plain-prompt reader; a peer's text waits", () => {
    expect(promptGrant(POINTER, 'owner')).toBe(true);
    expect(promptGrant(POINTER, 'wmux')).toBe(true);
    expect(promptGrant(POINTER, 'peer')).toBe('busy');
    expect(promptGrant({ ...FULL, tier: 'process', slug: 'claude', input: 'full' } as const, 'peer')).toBe(true);
  });

  it('a refusal is unavailable without an agent, busy while one may take it later', () => {
    expect(promptGrant({ tier: 'none', reason: 'agent-ended' }, 'owner')).toBe('unavailable');
    expect(promptGrant({ tier: 'none', reason: 'composer-busy' }, 'owner')).toBe('busy');
    expect(promptGrant({ tier: 'none', reason: 'foreground-unknown' }, 'wmux')).toBe('busy');
  });

  it('an agent mid-turn is busy for every writer: a schedule or automation run (owner), a usage-limit continue (wmux), another PC (peer)', () => {
    for (const author of ['owner', 'wmux', 'peer'] as const) {
      expect(promptGrant({ tier: 'none', reason: 'agent-working' }, author)).toBe('busy');
    }
  });
});

// The earlier agent's death is on record (the monitor's, or a re-probe's),
// and the agent reported a restart, or a command runs in the pane (a package
// runner still downloading it), before the tracker named its new process: the
// named-agent probe may sit in its miss backoff.
describe('deliveryPresence: a recorded death after a restart', () => {
  function restarted(reprobe: 'names' | 'running' | 'no-agent' | 'agent-in-tree', mark = true, commandRunning: boolean | undefined = true) {
    let current: { alive: boolean; slug: 'claude'; pid: number } = { alive: false, slug: 'claude', pid: 41 };
    const d = deps({
      s: { commandRunning },
      tracked: () => ({ alive: current.alive, slug: current.slug }),
      agentPid: () => current.pid,
      // Skipped by its backoff: done, nothing named.
      probe: async () => true,
      reprobe: async () => {
        d.probes++;
        if (reprobe === 'running') return false;
        if (reprobe === 'names') current = { alive: true, slug: 'claude', pid: 77 };
        return true;
      },
      agentRunning: async () => current.pid === 77,
      restartedSince: () => mark,
      noAgentUnderShell: () => reprobe === 'no-agent',
    });
    return d;
  }

  it('the re-probe names the new agent: verified on it, not agent-ended', async () => {
    const d = restarted('names');
    expect(await deliveryPresence(d, 'p', 'claude')).toEqual(FULL);
    expect(d.probes).toBe(1);
  });

  it('the re-probe is still running, or saw an agent not settled yet: attribution-pending (stored)', async () => {
    for (const reprobe of ['running', 'agent-in-tree'] as const) {
      expect(await deliveryPresence(restarted(reprobe), 'p', 'claude')).toEqual({ tier: 'none', reason: 'attribution-pending' });
    }
  });

  it('with no restart mark, a running command is re-probed too: a runner keeps it pending, its agent once named is verified', async () => {
    const pending = restarted('agent-in-tree', false);
    expect(await deliveryPresence(pending, 'p', 'claude')).toEqual({ tier: 'none', reason: 'attribution-pending' });
    expect(pending.probes).toBe(1);
    expect(await deliveryPresence(restarted('names', false), 'p', 'claude')).toEqual(FULL);
    expect(await deliveryPresence(restarted('agent-in-tree', false, undefined), 'p', 'claude')).toEqual({ tier: 'none', reason: 'attribution-pending' });
  });

  it('a session the tracker cannot re-probe (WSL): with no restart mark the death stands at once; a mark still re-probes', async () => {
    for (const commandRunning of [true, undefined]) {
      const wsl = restarted('agent-in-tree', false, commandRunning);
      wsl.canReprobe = () => false;
      expect(await deliveryPresence(wsl, 'p', 'claude')).toEqual({ tier: 'none', reason: 'agent-ended' });
      expect(wsl.probes).toBe(0);
    }
    const marked = restarted('agent-in-tree', true);
    marked.canReprobe = () => false;
    expect(await deliveryPresence(marked, 'p', 'claude')).toEqual({ tier: 'none', reason: 'attribution-pending' });
    expect(marked.probes).toBe(1);
  });

  it('the re-probe saw no agent under the shell (vim), or the shell is at its prompt with no restart: agent-ended', async () => {
    expect(await deliveryPresence(restarted('no-agent'), 'p', 'claude')).toEqual({ tier: 'none', reason: 'agent-ended' });
    expect(await deliveryPresence(restarted('no-agent', false), 'p', 'claude')).toEqual({ tier: 'none', reason: 'agent-ended' });
    const atPrompt = restarted('names', false, false);
    expect(await deliveryPresence(atPrompt, 'p', 'claude')).toEqual({ tier: 'none', reason: 'agent-ended' });
    expect(atPrompt.probes).toBe(0);
  });
});
