/**
 * The `browser_repl` MCP tool: one call runs a JavaScript snippet whose
 * `browser.*` calls go through this server's own `browser_*` handlers.
 *
 * Profile: `full` only, like the rest of the browser surface (the `browser_`
 * prefix is excluded from core by derivation, and the commander has no hands
 * in the browser at all).
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { ACTION_RING_CAPACITY } from '../../shared/browserReplay/actionTrace';
import { getConnectionScope } from '../connectionScope';
import { IDLE_SWEEP_INTERVAL_MS, IDLE_TIMEOUT_MS } from '../repl/replRegistry';
import { MAX_TIMEOUT_MS, codeToolRefusal, type CodeToolGate } from '../repl/tools';
import type { CollectedTool } from '../playwright/toolCollector';
import {
  defineWmuxTool,
  registerWmuxTools,
  type RegisterWmuxToolsOptions,
  type WmuxToolSpec,
} from '../toolCatalog';
import { BROWSER_REPL_TOOLS, captureDispatchContext, createBrowserBridge } from './bridge';
import { renderImageLegend, textWithImages } from './runCollect';
// Types only: the session, its runner process and the tree kill under it load
// on the first browser_repl call, not when the server starts.
import type { BrowserReplSession, BrowserReplRunOutcome } from './BrowserReplSession';

/** The session module, once the first browser_repl call has loaded it. */
let sessionModule: typeof import('./BrowserReplSession') | undefined;

/** Longer than repl_run's 30s: a script here waits on real pages. */
export const DEFAULT_TIMEOUT_MS = 60_000;
const MIN_TIMEOUT_MS = 100;

function clampTimeout(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested)) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(requested)));
}

function text(body: string, isError = false): CallToolResult {
  return { content: [{ type: 'text' as const, text: body }], isError: isError || undefined };
}

// ── per-connection session registry ───────────────────────────────────────

/**
 * Sessions live on the connection scope under the broker (one agent's globals
 * must not become another's) and in this module global for the single-child
 * server, which belongs to exactly one agent already.
 */
let processSession: BrowserReplSession | null = null;
const liveSessions = new Set<BrowserReplSession>();
let sweepTimer: NodeJS.Timeout | null = null;
/**
 * True once this process hosts several agents' connections (set by the broker).
 * The process-wide fallback below is only right when the process belongs to
 * one agent; under the broker a call that lost its scope must fail rather than
 * land on a worker shared with everyone else — same rule as `getReplRegistry`.
 */
let brokerMode = false;

export function setBrowserReplBrokerMode(): void {
  brokerMode = true;
}

function forgetSession(session: BrowserReplSession): void {
  liveSessions.delete(session);
  if (processSession === session) processSession = null;
  if (liveSessions.size === 0 && sweepTimer) {
    clearInterval(sweepTimer);
    sweepTimer = null;
  }
}

/** Terminate every session idle past the REPL threshold; returns how many. */
export function reclaimIdleBrowserRepls(now: number = Date.now()): number {
  let reclaimed = 0;
  for (const session of [...liveSessions]) {
    if (session.busy || now - session.lastUsed < IDLE_TIMEOUT_MS) continue;
    session.dispose();
    forgetSession(session);
    reclaimed++;
  }
  return reclaimed;
}

function trackSession(session: BrowserReplSession): void {
  liveSessions.add(session);
  if (!sweepTimer) {
    sweepTimer = setInterval(() => reclaimIdleBrowserRepls(), IDLE_SWEEP_INTERVAL_MS);
    // An idle worker waiting to be reaped must not keep the server alive.
    sweepTimer.unref?.();
  }
}

/** `create` gets the owner its runners count against: the connection under the
 *  broker, so each agent has its own cap, as it does with a server of its own. */
function getSession(create: (owner?: object) => BrowserReplSession): BrowserReplSession {
  const scope = getConnectionScope();
  if (scope) {
    let session = scope.browserRepl as BrowserReplSession | undefined;
    if (!session || !liveSessions.has(session)) {
      session = create(brokerMode ? scope : undefined);
      scope.browserRepl = session;
      trackSession(session);
    }
    return session;
  }
  if (brokerMode) {
    throw new Error(
      'internal: no MCP connection scope is active, so this browser_repl call cannot be attributed ' +
        "to a caller. Refusing rather than risking another agent's runtime.",
    );
  }
  if (!processSession || !liveSessions.has(processSession)) {
    processSession = create();
    trackSession(processSession);
  }
  return processSession;
}

/**
 * Tear down the calling connection's session. Tolerant on purpose: this runs
 * on the connection-close path beside `disposeReplRegistry`, where throwing
 * would abandon the rest of the teardown.
 */
export function disposeBrowserRepl(): void {
  const scope = getConnectionScope();
  const session = scope
    ? (scope.browserRepl as BrowserReplSession | undefined)
    : processSession ?? undefined;
  if (scope) scope.browserRepl = undefined;
  if (!session) return;
  session.dispose();
  forgetSession(session);
}

// ── output ────────────────────────────────────────────────────────────────

export function formatBrowserReplOutcome(outcome: BrowserReplRunOutcome): string {
  const lines: string[] = [];
  lines.push(
    `browser_repl · ${outcome.ok ? 'ok' : 'error'} · ${outcome.elapsedMs}ms · ${outcome.callCount} browser call(s)`,
  );
  if (outcome.freshRuntime) {
    lines.push(
      outcome.previousDeath
        ? `note: the previous runtime is gone (${outcome.previousDeath}); this run started a fresh one with no variables`
        : 'note: started a new runtime',
    );
  }
  if (outcome.timedOut) {
    lines.push('note: the runtime was terminated. Variables are cleared; the next call starts fresh.');
  }
  if (outcome.callCount > ACTION_RING_CAPACITY) {
    lines.push(
      `note: ${outcome.callCount} calls exceed the ${ACTION_RING_CAPACITY}-step action ring; ` +
        'only the last steps are available to browser_replay save.',
    );
  }
  if (outcome.ledger.length > 0) {
    lines.push('', '--- calls ---', ...outcome.ledger.map((l, i) => `${i + 1}. ${l}`));
    const elided = outcome.callCount - outcome.ledger.length;
    if (elided > 0) lines.push(`(${elided} more call(s) not shown)`);
  }
  if (outcome.console.text) {
    lines.push('', '--- console ---', outcome.console.text.replace(/\n$/, ''));
    if (outcome.console.truncated) {
      lines.push(`(console truncated: ${outcome.console.totalBytes} bytes total)`);
    }
  }
  if (outcome.hints && outcome.hints.length > 0) {
    lines.push('', '--- hints ---', ...outcome.hints);
    if (outcome.hintsElided) lines.push(`(${outcome.hintsElided} more hint line(s) not shown)`);
  }
  lines.push(...renderImageLegend(outcome.images ?? [], outcome.imagesElided ?? 0));
  if (outcome.ok && outcome.result && outcome.result.text !== 'undefined') {
    lines.push('', '--- result ---', outcome.result.text);
    if (outcome.result.truncated) {
      lines.push(`(result truncated: ${outcome.result.totalBytes} bytes total)`);
    }
  }
  if (!outcome.ok && outcome.error) {
    lines.push('', '--- error ---', outcome.error);
    // #1360: an error mid-script looked like it discarded everything. It never
    // did — the ledger, console and hints above are the run's results so far —
    // but nothing said so, and nothing said WHICH step broke. Both now do.
    if (outcome.failedStep !== undefined) {
      lines.push(
        `failed at step ${outcome.failedStep} (browser.${outcome.failedCall}); ` +
          `the ${outcome.failedStep - 1} step(s) before it did run and are listed above.`,
      );
    } else if (outcome.callCount > 0) {
      lines.push(
        `every one of the ${outcome.callCount} browser call(s) above succeeded — ` +
          'the error came from the snippet itself, not from a step.',
      );
    }
  }
  return lines.join('\n');
}

/**
 * How long a run may ask for before an MCP client stops waiting in the
 * foreground and reports the call as backgrounded.
 *
 * Not a wmux limit — the client's. wmux has no handle to poll for such a run
 * and cannot invent one: the result is delivered when it finishes, or not at
 * all. What it CAN do is stop the caller from walking into it silently, and
 * name the thing that does survive, which is the runtime's own state (#1360).
 */
export const CLIENT_BACKGROUND_MS = 120_000;

/** The warning a long-timeout run carries, or '' when it stays in front. */
export function backgroundWarning(timeoutMs: number): string {
  if (timeoutMs <= CLIENT_BACKGROUND_MS) return '';
  return (
    `note: this run may take longer than the ~${CLIENT_BACKGROUND_MS / 1000}s after which an MCP ` +
    'client moves a tool call to the background. There is no handle to poll for a backgrounded ' +
    'run: its result arrives when it finishes, or not at all. What survives either way is this ' +
    "runtime's state — assign progress to globalThis (e.g. globalThis.rows = rows) as the script " +
    'goes, then read it back with a short browser_repl call. Splitting the script under ' +
    `timeout:${CLIENT_BACKGROUND_MS} keeps every part in the foreground.`
  );
}

// ── catalog ───────────────────────────────────────────────────────────────

// Tight on purpose: this rides in tools/list for every full-profile session,
// and the probe's byte budget is nearly spent. The whitelist is the one list
// worth its bytes — it is the permission boundary this tool moves.
const BROWSER_REPL_DESCRIPTION =
  'Run a JavaScript snippet that drives the browser through many steps in ONE call. ' +
  'Each allowed browser_X tool is `await browser.X(args)` with the same args, resolving to ' +
  '{text, events} (+ refs:[{ref,param,role,name}] for snapshot/smart_snapshot, diff text, all refs; ' +
  'pass refs[i].ref as the arg named refs[i].param). A failed step throws (catchable). ' +
  'screenshot adds image:"img-N" (attached below). ' +
  `Allowed: ${BROWSER_REPL_TOOLS.join(', ')}. ` +
  'Args for the steps whose standalone tools are unlisted: navigate_back() hover(ref) drag(sourceRef,targetRef|path) ' +
  'select(ref,values) scroll_into_view(ref) highlight(ref) dialog(accept,text). ' +
  'Other browser_* tools stay separate calls. Top-level await works; state persists between calls ' +
  'until a timeout kills the runtime, but let/const inside an awaiting snippet do not — assign to ' +
  // No room for the #1360 notes here: this description sits ~2 bytes under the
  // tools/list budget browserRepl.catalog.test.ts pins. The failing-step line
  // and the backgrounding warning ride in the RESULT instead, which is where
  // the caller is when either matters.
  'globalThis to keep a value. console.log is captured; sleep(ms) is available. ' +
  'Steps record to the action trace for browser_replay, except path drags, point wheels and modifier gestures.';

// Per-call text-result cap, honoured by the dispatch-layer guard
// (src/mcp/resultCap.ts). Plain z.number(): the guard floors and clamps the
// value itself (every zod numeric modifier costs bytes in tools/list).
const maxBytesParam = z
  .number()
  .optional()
  .describe('Cap the text result in bytes (default 65536, max 524288).');

export function createBrowserReplCatalog(
  tools: ReadonlyMap<string, CollectedTool>,
  gate: CodeToolGate,
): readonly WmuxToolSpec[] {
  const browserRepl = defineWmuxTool({
    name: 'browser_repl',
    description: BROWSER_REPL_DESCRIPTION,
    inputSchema: {
      code: z.string().describe('JavaScript. The last expression is the return value.'),
      timeout: z
        .number()
        .optional()
        .describe(`Milliseconds before the runtime is killed; default ${DEFAULT_TIMEOUT_MS}, max ${MAX_TIMEOUT_MS}.`),
      surfaceId: z
        .string()
        .optional()
        .describe('Default surfaceId for every browser.* call in this snippet.'),
      maxBytes: maxBytesParam,
    },
    strictInput: true,
    profiles: ['full'],
    invoke: async ({ code, timeout, surfaceId }) => {
      // The snippet runs in this process, outside the per-call browser checks
      // its browser.X steps get, so a protected pane is refused before any
      // runtime exists (see assertCodeToolAllowed).
      const refused = await codeToolRefusal(gate, 'browser_repl', disposeBrowserRepl);
      if (refused) return refused;
      if (!sessionModule) {
        sessionModule = await import('./BrowserReplSession');
        // The load waited: a pane protected meanwhile disposed no session (none
        // existed yet), so ask the gate again before one is made.
        const late = await codeToolRefusal(gate, 'browser_repl', disposeBrowserRepl);
        if (late) return late;
      }
      const { BrowserReplSession: Session } = sessionModule;
      // Captured HERE, inside the MCP dispatch, and re-entered per call: the
      // worker's messages arrive outside this AsyncLocalStorage context.
      const scope = getConnectionScope();
      const bridge = createBrowserBridge(tools, { surfaceId, scope, context: captureDispatchContext() });
      const session = getSession((owner) => new Session(BROWSER_REPL_TOOLS, owner));
      const resolvedTimeout = clampTimeout(timeout);
      try {
        const outcome = await session.run(code, resolvedTimeout, bridge);
        const warning = backgroundWarning(resolvedTimeout);
        const rendered = formatBrowserReplOutcome(outcome);
        return textWithImages(
          warning ? `${rendered}\n\n${warning}` : rendered,
          outcome.images ?? [],
          !outcome.ok,
        );
      } catch (error) {
        return text(`browser_repl: ${error instanceof Error ? error.message : String(error)}`, true);
      }
    },
  });
  return Object.freeze([browserRepl]);
}

export function registerBrowserReplTool(
  server: McpServer,
  tools: ReadonlyMap<string, CollectedTool>,
  options: RegisterWmuxToolsOptions,
  gate: CodeToolGate,
): void {
  registerWmuxTools(server, createBrowserReplCatalog(tools, gate), options);
}
