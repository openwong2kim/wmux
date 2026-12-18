// `wmux agent report` (experimental): a custom agent, or a process running
// under it, reports the agent's state to wmux out of band, as OSC 7501 printed
// to the pane would. See docs/how-to/report-agent-state.md.
//
// There is no pane argument: main finds the pane from this process's own pid.
//
// Exit codes:
//   0  applied, or dropped as stale-seq (an older report than one applied);
//   1  refused (the reason is printed; not-tracked-yet is retryable), or a
//      usage error;
//   3  this wmux (the app or its background service) has no agent report.

import { sendRequest } from '../client';
import type { RpcResponse } from '../../shared/rpc';

export const AGENT_REPORT_USAGE =
  'Usage: wmux agent report --state <idle|working|done|blocked|error> ' +
  '[--kind <permission|question|auth>] [--progress <0-100>] [--seq <n>] ' +
  '[--title <text>] [--msg <text>] [--json]';

/** Exit code for a wmux that does not support agent report. */
export const EXIT_UNSUPPORTED = 3;

const STRING_FLAGS = ['state', 'kind', 'title', 'msg'] as const;
const NUMBER_FLAGS = ['progress', 'seq'] as const;
type ReportFlag = typeof STRING_FLAGS[number] | typeof NUMBER_FLAGS[number];
const FLAGS = new Set<string>([...STRING_FLAGS, ...NUMBER_FLAGS]);

export type ParsedReport =
  | { ok: true; report: Record<string, string | number> }
  | { ok: false; error: string };

/**
 * The report the flags describe. Every flag takes a value (`--state working`
 * or `--state=working`); an unknown flag or a stray argument is an error, so
 * a mistyped flag is never sent. The values are checked by wmux itself.
 */
export function parseAgentReportArgs(args: readonly string[]): ParsedReport {
  const values = new Map<ReportFlag, string>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('--')) return { ok: false, error: `unexpected argument "${a}"` };
    const eq = a.indexOf('=');
    const name = a.slice(2, eq === -1 ? undefined : eq);
    if (!FLAGS.has(name)) return { ok: false, error: `unknown flag "--${name}"` };
    let value: string | undefined;
    if (eq !== -1) {
      value = a.slice(eq + 1);
    } else {
      value = args[i + 1];
      i++;
    }
    // Free text (--title, --msg) takes the next argument as it is, dashes included.
    const text = name === 'title' || name === 'msg';
    if (value === undefined || (eq === -1 && !text && value.startsWith('--'))) return { ok: false, error: `--${name} requires a value` };
    if (values.has(name as ReportFlag)) return { ok: false, error: `--${name} given twice` };
    values.set(name as ReportFlag, value);
  }
  if (!values.has('state')) return { ok: false, error: '--state is required' };
  const report: Record<string, string | number> = {};
  for (const name of STRING_FLAGS) {
    const v = values.get(name);
    if (v !== undefined) report[name] = v;
  }
  for (const name of NUMBER_FLAGS) {
    const v = values.get(name);
    if (v === undefined) continue;
    if (!/^\d+$/.test(v)) return { ok: false, error: `--${name} must be a whole number` };
    const n = Number(v);
    if (!Number.isSafeInteger(n)) return { ok: false, error: `--${name} is too large` };
    report[name] = n;
  }
  return { ok: true, report };
}

interface ReportResult {
  applied?: unknown;
  reason?: unknown;
  lastSeq?: unknown;
}

const REASON_TEXT: Record<string, string> = {
  'invalid-report': 'the report is not valid',
  'no-session': 'this process is not running in a wmux pane',
  'unverified-caller': 'wmux could not confirm which process sent the report',
  'not-tracked-yet': 'wmux has not found a custom agent in this pane yet; retry in a second',
  'registry-agent': 'this pane runs an agent wmux already follows; only custom agents report',
  'not-ancestor': 'this process is not the pane\'s custom agent or one of its subprocesses',
  'ancestry-uncertain': 'wmux could not tell whether this process runs under the custom agent; retry',
  'rate-limited': 'too many reports this second',
  'stale-seq': 'dropped: a report with a higher --seq was already applied',
};

/** The exit code for an `agent.report` response. */
export function exitCodeFor(response: RpcResponse): number {
  if (!response.ok) return /Unknown method/.test(response.error) ? EXIT_UNSUPPORTED : 1;
  const r = (response.result ?? {}) as ReportResult;
  if (r.applied === true || r.reason === 'stale-seq') return 0;
  return r.reason === 'daemon-too-old' ? EXIT_UNSUPPORTED : 1;
}

function describe(response: RpcResponse): string {
  if (!response.ok) {
    return /Unknown method/.test(response.error)
      ? 'Error: this wmux does not support agent report (update wmux)'
      : `Error: ${response.error}`;
  }
  const r = (response.result ?? {}) as ReportResult;
  if (r.applied === true) return 'Reported.';
  const reason = typeof r.reason === 'string' ? r.reason : 'unknown';
  if (reason === 'daemon-too-old') return 'Error: the wmux background service does not support agent report (restart wmux after updating)';
  if (reason === 'stale-seq') return `Not applied: ${REASON_TEXT[reason]}${typeof r.lastSeq === 'number' ? ` (last ${r.lastSeq})` : ''}.`;
  return `Refused (${reason}): ${REASON_TEXT[reason] ?? 'not applied'}.`;
}

export async function handleAgent(sub: string | undefined, args: string[], jsonMode: boolean): Promise<void> {
  if (sub !== 'report') {
    console.error(sub ? `Unknown agent command: ${sub}\n${AGENT_REPORT_USAGE}` : AGENT_REPORT_USAGE);
    process.exit(1);
  }
  const parsed = parseAgentReportArgs(args);
  if (!parsed.ok) {
    console.error(`Error: agent report: ${parsed.error}\n${AGENT_REPORT_USAGE}`);
    process.exit(1);
  }
  const response = await sendRequest('agent.report', { callerPid: process.pid, report: parsed.report });
  const code = exitCodeFor(response);
  if (jsonMode) {
    if (response.ok) console.log(JSON.stringify(response.result, null, 2));
    else console.error(describe(response));
  } else if (code === 0) {
    console.log(describe(response));
  } else {
    console.error(describe(response));
  }
  process.exit(code);
}
