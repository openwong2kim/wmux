// ─── The tool gate of a worker with a signed-in connection ─────────────────
//
// A PreToolUse hook (matcher `.*`) on every tool call of a bot's worker whose
// task has a signed-in connection (main/connectors/workerGateway.ts). It is an
// allowlist by tool name only: a call passes when it is
//   - Bash, which runs in the OS command sandbox (workerGatewaySandbox): every
//     file the worker reads or writes goes through it, so the sandbox decides
//     which folders it reaches;
//   - TodoWrite;
//   - one of the task's gateway connections' tools (the gateway holds the
//     owner's tool list), or wmux's ledger_update.
// Anything else is refused, the built-in file tools (Read, Write, Edit,
// MultiEdit, NotebookEdit, Glob, Grep) included: they run in claude's own
// process, outside the sandbox.
//
// The hook runs as `ELECTRON_RUN_AS_NODE=1 '<wmux>' '<script>' || exit 2`, so
// a gate that cannot run refuses. A hook that outlives its timeout does not
// block the call (measured on claude 2.1.305), so the gate does no I/O but
// reading the call, and its timeout is generous
// (WORKER_GATE_TIMEOUT_S).
//
// The script is plain JavaScript main writes per launch, content-named under
// `<wmuxDir>/factory/worker-hooks/`, with its allowlist in it.

import { shellQuote } from '../../shared/resumeShell';
import { BROWSER_WORKER_ARGUMENT_RULES, BROWSER_WORKER_TOOLS } from '../../shared/botBrowser';

/** The built-in tools a gated worker may call. */
export const WORKER_GATE_BUILTIN_TOOLS: readonly string[] = ['Bash', 'TodoWrite'];

/** The wmux tools a gated worker may call: it reports its task, nothing else. */
export const WORKER_GATE_WMUX_TOOLS: readonly string[] = ['ledger_update'];

/** The gate hook's timeout, in seconds. */
export const WORKER_GATE_TIMEOUT_S = 120;

/** The hook script for one launch: the allowlist for the task's gateway
 *  connections (their names). Pure. */
export function workerToolGateScript(connections: readonly string[]): string {
  const data = {
    tools: [...WORKER_GATE_BUILTIN_TOOLS, ...WORKER_GATE_WMUX_TOOLS.map((t) => `mcp__wmux__${t}`)],
    prefixes: connections.map((c) => `mcp__${c}__`),
  };
  return `'use strict';
// wmux: the tool gate of a bot worker with a signed-in connection (generated).
const P = ${JSON.stringify(data)};
function refuse(msg) { process.stderr.write('wmux: ' + msg + '\\n'); process.exit(2); }
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { raw += d; });
process.stdin.on('end', () => {
  let name = '';
  try {
    name = String(JSON.parse(raw).tool_name || '');
  } catch {
    refuse('the tool gate could not read the call');
  }
  if (P.tools.includes(name) || P.prefixes.some((p) => name.startsWith(p) && name.length > p.length)) process.exit(0);
  refuse(name + ' is not available to a task with a signed-in connection; use Bash for files');
});
`;
}

/** The built-in tools a browser worker may call: no shell, no file tool, no web
 *  tool. ToolSearch only loads the tools it is given. */
export const BROWSER_GATE_BUILTIN_TOOLS: readonly string[] = ['TodoWrite', 'ToolSearch'];

/** The hook script of a bot's browser worker: an allowlist of its tools, and of
 *  what some of them may be asked for (shared/botBrowser.ts). Main holds the
 *  same line on every browser call (browser-session/botBrowserAccess.ts); this
 *  one also keeps every other tool out. Pure. */
export function browserWorkerGateScript(): string {
  const wmux = (t: string) => `mcp__wmux__${t}`;
  const data = {
    tools: [...BROWSER_GATE_BUILTIN_TOOLS, ...WORKER_GATE_WMUX_TOOLS.map(wmux), ...BROWSER_WORKER_TOOLS.map(wmux)],
    rules: BROWSER_WORKER_ARGUMENT_RULES.map((r) => ({ ...r, tool: wmux(r.tool) })),
  };
  return `'use strict';
// wmux: the tool gate of a bot's browser worker (generated).
const P = ${JSON.stringify(data)};
function refuse(msg) { process.stderr.write('wmux: ' + msg + '\\n'); process.exit(2); }
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { raw += d; });
process.stdin.on('end', () => {
  let name = '';
  let input = {};
  try {
    const call = JSON.parse(raw);
    name = String(call.tool_name || '');
    input = call.tool_input === undefined || call.tool_input === null ? {} : call.tool_input;
    if (typeof input !== 'object' || Array.isArray(input)) throw new Error('arguments');
  } catch {
    refuse('the tool gate could not read the call');
  }
  if (!P.tools.includes(name)) refuse(name + ' is not available to a browser task; use the browser tools, and report with ledger_update');
  for (const r of P.rules) {
    const v = input[r.argument];
    if (r.tool !== name || v === undefined || v === null || (r.values && r.values.includes(v))) continue;
    refuse(name + ' with ' + r.argument + ' is not available to a browser task: ' + r.why);
  }
  process.exit(0);
});
`;
}

/** The gate's hook command: this process's runtime by its absolute path, as
 *  node, so the worker's PATH does not choose it. Each path is single-quoted
 *  for the POSIX shell that runs the hook (signed-in connections do not reach
 *  Windows workers: workerGateway.ts), so any character but a control one
 *  (NUL, a newline) is written as it is: `@`, parentheses, a quote, non-ASCII
 *  (#3269). Null for a relative path or one with a control character. Pure. */
export function workerToolGateCommand(runtime: string, gate: string): string | null {
  // eslint-disable-next-line no-control-regex -- a control character is what cannot be carried
  const writable = (p: string) => p.startsWith('/') && !/[\x00-\x1f\x7f]/.test(p);
  if (!writable(runtime) || !writable(gate)) return null;
  return `ELECTRON_RUN_AS_NODE=1 ${shellQuote(runtime)} ${shellQuote(gate)} || exit 2`;
}
