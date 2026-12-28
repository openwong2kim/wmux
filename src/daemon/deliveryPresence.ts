/**
 * Deliveries wait for a verified agent in plain input mode: the daemon's answer
 * to "may text typed on someone's behalf go into this pane now?", asked before
 * anything is written and again as the last step before the Enter (and before
 * a fresh-context command or a retried Enter).
 *
 * - `process`: a tracked agent process that is running now (a fresh process
 *   read, not the cached state: not stopped, not a reused pid) and holds the
 *   terminal's foreground (macOS and Linux; Windows consoles and WSL have no
 *   such read). An exec unit counts only when its root is verified to be that
 *   agent.
 * - `screen`: no process could be attributed, the shell is not known to be at
 *   its prompt, and the current frame shows the agent's plain prompt with the
 *   cursor on it. Never the title or the detector's last agent alone.
 * - `none`: everything else. A tracked process that ended always wins.
 *
 * On either tier, an agent whose plain prompt is known (deliveryComposer.ts)
 * gets the full text only while its current frame shows that prompt (empty at
 * the paste); every other agent gets wmux's own one-line pointer, and only on
 * the process tier.
 */

import type { AgentSlug } from '../shared/events';
import type { DeliveryCheck, DeliveryPresence, DeliveryPresenceReason } from '../shared/deliveryPresence';
import { DELIVERY_PRESENCE_PROBE_MS } from '../shared/deliveryPresence';
import { cursorInComposer, frameShowsPaste, hasPlainPrompt, readComposer, type DeliveryFrame } from './deliveryComposer';

export interface PresenceSession {
  shellPid: number;
  /** An exec unit: the session's own process may be the agent. */
  exec: boolean;
  /** The shell's command state from OSC 133: false = at its prompt, undefined = unknown. */
  commandRunning: boolean | undefined;
  /** The agent the daemon names for the pane (any tier), as a slug. */
  namedSlug: AgentSlug | undefined;
  /** The pane has enabled bracketed paste (DECSET 2004). */
  bracketedPaste: boolean;
  /** The pane's agent reports, by its own status (OSC 7501), that a turn is running. */
  programWorking?: boolean;
}

/**
 * Agents whose input box keeps a message typed mid-turn: its Enter does not
 * submit it then, and nothing submits it when the turn ends (Codex CLI 0.177,
 * #3786). A delivery to one waits for the turn's end instead; Claude Code
 * takes a message typed mid-turn and runs it next.
 */
const HOLDS_INPUT_MID_TURN: ReadonlySet<AgentSlug> = new Set(['codex']);

/** Whether `slug`'s input box keeps a text that an Enter is pressed on while a turn runs. */
export const holdsInputMidTurn = (slug: AgentSlug): boolean => HOLDS_INPUT_MID_TURN.has(slug);

export interface DeliveryPresenceDeps {
  /** A live (attached or detached) session, or undefined. */
  session(id: string): PresenceSession | undefined;
  /** The tracker's attributed process: undefined when none was. */
  tracked(id: string): { alive: boolean; slug?: AgentSlug } | undefined;
  /** Run the tracker's named-agent probe and wait for it, bounded: false while it still runs. */
  probe(id: string, shellPid: number, timeoutMs: number): Promise<boolean>;
  /** Name the current pick under the shell, replacing the tracked record
   *  without recording a death for a pid still running; bounded like probe. */
  reprobe(id: string, shellPid: number, timeoutMs: number): Promise<boolean>;
  /**
   * The pane's agent restarted since the tracked record was taken: a
   * pane-exact SessionStart from a process start (`startup`, `resume`, never a
   * clear or a compaction) with a new session id, not yet followed by the
   * tracker's next record for the pane (HookIngest onAgentRestart). The
   * record is superseded: it is named again even with no command known to run.
   */
  restartedSince?(id: string): boolean;
  /** A re-probe whose enumeration started at or after `since` found no agent
   *  anywhere under the shell, settled or not (AgentProcessTracker.reprobeSawNoAgent). */
  noAgentUnderShell?(id: string, since: number): boolean;
  /** The tracker can re-probe this session's process tree (not a WSL pane,
   *  which armWsl attributes instead). Absent: it cannot. */
  canReprobe?(id: string): boolean;
  /** Fresh: the tracked agent is still this pane's `slug` agent and running. */
  agentRunning(id: string, slug: AgentSlug): Promise<boolean>;
  /** Fresh: an exec unit's root process is the `slug` agent. */
  ownedRoot(id: string, pid: number, slug: AgentSlug): Promise<boolean>;
  /** Fresh: a process is running (not stopped, not a zombie). */
  processRunning(pid: number): Promise<boolean>;
  /** The tracked agent's pid (not for a WSL agent). */
  agentPid(id: string): number | undefined;
  /** Whether a process holds its terminal's foreground; undefined = no answer. */
  holdsForeground(pid: number): Promise<boolean | undefined>;
  /** The pane's current visible grid and cursor row, or null. */
  frame(id: string): Promise<DeliveryFrame | null>;
  platform: NodeJS.Platform;
  /** A debug line (the re-probe of a tracked agent that is not running). */
  log?: (line: string) => void;
  /** The pane's process tree is paused (health/paneTreePauses.ts): nothing is delivered. */
  treePaused?: (id: string) => boolean;
}

/** Agents a screen alone may verify (no attributed process): their prompt and
 *  where they keep the cursor are both known. */
export const SCREEN_TIER_AGENTS: ReadonlySet<AgentSlug> = new Set(['claude']);

const none = (reason: DeliveryPresenceReason, pasteShown?: boolean): DeliveryPresence =>
  ({ tier: 'none', reason, ...(pasteShown !== undefined ? { pasteShown } : {}) });

export async function deliveryPresence(
  deps: DeliveryPresenceDeps,
  id: string,
  expectAgent: AgentSlug | undefined,
  check: DeliveryCheck = { phase: 'paste' },
): Promise<DeliveryPresence> {
  let frame: DeliveryFrame | null | undefined;
  const readFrame = async (): Promise<DeliveryFrame | null> => (frame === undefined ? (frame = await deps.frame(id).catch(() => null)) : frame);
  // At the Enter, a refusal says whether the frame still shows this
  // delivery's paste: only then may main take it back.
  const session = id ? deps.session(id) : undefined;
  if (!session) return none('no-session');
  // Before any liveness read: a paused agent reads as stopped, not as gone.
  if (deps.treePaused?.(id)) return none('tree-paused');

  const shown = async (): Promise<boolean | undefined> =>
    check.phase === 'enter' && check.shownProbe
      ? frameShowsPaste(await readFrame(), { probe: check.shownProbe, lines: check.shownLines, chars: check.shownChars, text: check.shownText })
      : undefined;
  const refuse = async (reason: DeliveryPresenceReason): Promise<DeliveryPresence> => none(reason, await shown());
  // A yes at the Enter says it too: a guard that refuses the Enter after this
  // answer takes the paste back only on it.
  const pass = async (tier: 'process' | 'screen', slug: AgentSlug, input: 'full' | 'pointer'): Promise<DeliveryPresence> => {
    const pasteShown = await shown();
    return { tier, slug, input, bracketedPaste: session.bracketedPaste, ...(pasteShown !== undefined ? { pasteShown } : {}) };
  };

  /** A verified agent process: the composer decides what may be typed. */
  const verified = async (tier: 'process' | 'screen', slug: AgentSlug): Promise<DeliveryPresence> => {
    if (!hasPlainPrompt(slug)) {
      // No known plain prompt: wmux's own pointer line, on the process tier only.
      return tier === 'process' ? pass(tier, slug, 'pointer') : refuse('no-screen-proof');
    }
    const current = await readFrame();
    // Typed mid-turn it would stay in the box: held until the turn ends. Read
    // after the awaits above, so a turn that started meanwhile counts.
    if (check.phase === 'paste' && HOLDS_INPUT_MID_TURN.has(slug) && deps.session(id)?.programWorking === true) return refuse('agent-working');
    const read = readComposer(current, slug, check.phase);
    if (read.verdict === 'mode') return refuse('composer-mode');
    if (read.verdict === 'busy') return refuse('composer-busy');
    if (read.verdict !== 'plain') return refuse('composer-unknown');
    // A screen alone proves the agent only with the cursor on its prompt: a
    // frame being drawn now, not a leftover. Codex's cursor was not measured,
    // so its screen tier holds; its process tier reads the signature alone.
    if (tier === 'screen' && !(SCREEN_TIER_AGENTS.has(slug) && current && cursorInComposer(current, read))) return refuse('no-screen-proof');
    // At the Enter the input box must hold this delivery's paste and only it:
    // anything else in it (someone's own paste or keys) is not ours to submit.
    if (check.phase === 'enter' && check.shownProbe && (await shown()) !== true) return refuse('composer-busy');
    return pass(tier, slug, 'full');
  };

  /** A verified process, as the tracked path below asks: running, and in the terminal's foreground. */
  const runningInForeground = async (pid: number): Promise<DeliveryPresence | null> => {
    if (deps.platform === 'win32') return null;
    const foreground = await deps.holdsForeground(pid).catch(() => undefined);
    if (foreground === undefined) return refuse('foreground-unknown');
    return foreground ? null : refuse('not-foreground');
  };

  // An exec unit whose root is verified to be the named agent, running in the foreground.
  if (session.exec && session.namedSlug && (!expectAgent || session.namedSlug === expectAgent)
    && await deps.ownedRoot(id, session.shellPid, session.namedSlug).catch(() => false)) {
    if (!(await deps.processRunning(session.shellPid).catch(() => false))) return refuse('not-running');
    return (await runningInForeground(session.shellPid)) ?? verified('process', session.namedSlug);
  }

  // Not known alive: probe once (it also records the death of a tracked agent
  // the process monitor has not polled yet, and names a new one).
  const settled = deps.tracked(id)?.alive === true || await deps.probe(id, session.shellPid, DELIVERY_PRESENCE_PROBE_MS);
  let tracked = deps.tracked(id);
  if (tracked && !tracked.alive && (deps.restartedSince?.(id) === true
    || (session.commandRunning !== false && deps.canReprobe?.(id) === true))) {
    // The agent reported a restart since, or a command (or nothing the shell
    // reported) runs where the agent was: the death on record may be its
    // earlier process's, with a new one starting (a package runner still
    // downloading it). Name the new one (the re-probe skips the miss backoff
    // the probe above may have hit); only a re-probe that saw no agent and no
    // runner under the shell lets the death stand. A shell at its prompt does,
    // and so does a session the tracker cannot re-probe: no re-probe would
    // ever say "no agent", so waiting for one would hold the delivery forever.
    // (A restart mark still waits, for at most its lifetime.)
    const askedAt = Date.now();
    const named = await deps.reprobe(id, session.shellPid, DELIVERY_PRESENCE_PROBE_MS).catch(() => false);
    tracked = deps.tracked(id);
    if (tracked && !tracked.alive && !(named && deps.noAgentUnderShell?.(id, askedAt) === true)) return refuse('attribution-pending');
  }
  if (tracked && !tracked.alive) return refuse('agent-ended');
  // A probe still running is not "nothing to attribute": the screen does not decide yet.
  if (!tracked && !settled) return refuse('attribution-pending');
  /** The tracked agent, running: the foreground, then the composer. */
  const trackedRunning = async (slug: AgentSlug): Promise<DeliveryPresence> => {
    const pid = deps.agentPid(id);
    const notForeground = pid === undefined ? null : await runningInForeground(pid);
    return notForeground ?? verified('process', slug);
  };

  if (tracked?.slug) {
    if (expectAgent && tracked.slug !== expectAgent) return refuse('other-agent');
    if (await deps.agentRunning(id, tracked.slug).catch(() => false)) return trackedRunning(tracked.slug);
    // The tracked agent is not the one running under the shell. With no
    // command running it stopped: not-running. With a command running, the
    // record is an earlier one (an agent whose death was missed, or a pick
    // made while the new one was launching): name the current pick once and
    // decide on that. The re-probe only names; it records no death for a pid
    // still running (a gone one dies through the monitor as before).
    if (session.commandRunning !== true && deps.restartedSince?.(id) !== true) return refuse('not-running');
    const oldPid = deps.agentPid(id);
    const askedAt = Date.now();
    const named = await deps.reprobe(id, session.shellPid, DELIVERY_PRESENCE_PROBE_MS).catch(() => false);
    const now = deps.tracked(id);
    const nowSlug = named && now?.alive ? now.slug : undefined;
    const running = !!nowSlug && (!expectAgent || nowSlug === expectAgent) && await deps.agentRunning(id, nowSlug).catch(() => false);
    // The pane has no agent only when the re-probe ran, recorded the tracked
    // pid's death (gone from the table), and saw no agent at all under the
    // shell: a plain command runs there. Any agent in the tree, even one still
    // settling (a fast relaunch), keeps it pending, so no send is dropped.
    const ended = named && !!now && !now.alive && deps.noAgentUnderShell?.(id, askedAt) === true;
    deps.log?.(`[delivery-presence] pane ${JSON.stringify(id)}: tracked ${tracked.slug} pid ${oldPid ?? '?'} is not running ${session.commandRunning === true ? 'under a running command' : 'after the agent restarted'}; re-probe → ${running ? `${nowSlug} pid ${deps.agentPid(id) ?? '?'}` : nowSlug && expectAgent && nowSlug !== expectAgent ? `another agent (${nowSlug})` : ended ? 'its exit, no agent named' : 'still pending'}`);
    if (ended) return refuse('agent-ended');
    if (nowSlug && expectAgent && nowSlug !== expectAgent) return refuse('other-agent');
    return running && nowSlug ? trackedRunning(nowSlug) : refuse('attribution-pending');
  }

  // Never attributed, or an unnamed (wrapper) process: only the screen can tell.
  if (session.commandRunning === false) return refuse('shell-at-prompt');
  const slug = session.namedSlug ?? expectAgent;
  if (!slug) return refuse('no-screen-proof');
  if (expectAgent && slug !== expectAgent) return refuse('other-agent');
  return verified('screen', slug);
}

/** Who wrote a prompt the daemon types: the owner (a schedule, an automation
 *  run), wmux itself (a fixed line of words and ids), or a peer (another PC). */
export type PromptAuthor = 'owner' | 'wmux' | 'peer';

/**
 * A daemon-typed prompt's answer from the presence check. A peer's text needs
 * the agent's plain prompt on screen (`full`); the owner's own prompt, or
 * wmux's own line, also goes to an agent wmux has no plain-prompt reader for,
 * on the process tier, as before. A refusal is `unavailable` when there is no
 * agent to deliver to, else `busy`: one that may take it later.
 */
export function promptGrant(presence: DeliveryPresence, author: PromptAuthor): true | 'busy' | 'unavailable' {
  if (presence.tier !== 'none') return presence.input === 'full' || author !== 'peer' ? true : 'busy';
  switch (presence.reason) {
    case 'not-foreground':
    case 'foreground-unknown':
    case 'attribution-pending':
    case 'composer-mode':
    case 'composer-busy':
    case 'composer-unknown':
    case 'agent-working': // a turn running: the agent takes it once the turn ends
      return 'busy';
    default:
      return 'unavailable';
  }
}
