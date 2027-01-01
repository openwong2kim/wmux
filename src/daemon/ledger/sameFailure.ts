// Whether a task's gate failed the same way again (LedgerEntry.sameFailure).
//
// "The same" is the same command and the same end of the output once what
// changes from run to run is taken out, on a new commit. In any doubt two
// failures are different: one try too many costs less than a stop too early.

import { createHash } from 'node:crypto';
import { LEDGER_GATE_TAIL_MAX_BYTES, type LedgerGateResult, type LedgerSameFailure } from '../../shared/ledger';

/** Exits of a run somebody or the machine ended: Ctrl+C, SIGKILL (out of
 *  memory), SIGTERM. */
const ENDED_EXITS: ReadonlySet<number> = new Set([130, 137, 143]);

/** Lines only the tool itself writes, looked for in the last lines. */
const TOOL_LINES = 25;
const TOOL_TROUBLE: readonly RegExp[] = [
  /^npm (?:error|ERR!) code (?:ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ERR_SOCKET_TIMEOUT|ENETUNREACH|ENOSPC|ENOMEM|E429)$/,
  /^FATAL ERROR: .*(?:JavaScript heap out of memory|Allocation failed)/,
  /^fatal error: runtime: out of memory/,
];
/** Plain words, which a test may print too: only as the very last lines, and
 *  only as a whole line of a program. */
const LAST_LINES = 3;
const PROGRAM = String.raw`(?:[\w./-]+: ){0,3}`;
const LAST_TROUBLE: readonly RegExp[] = [
  /^(?:Killed(?:: 9)?|\S+: line \d+: +\d+ Killed(?:: 9)? .*)$/,
  new RegExp(`^${PROGRAM}(?:[\\w ]+ '[^']*': )?(?:ENOSPC: )?no space left on device(?:, \\w+)?$`, 'i'),
  new RegExp(`^${PROGRAM}(?:ENOMEM: not enough memory(?:, \\w+)?|Cannot allocate memory)$`, 'i'),
  /^curl: \((?:6|7|28|35|56)\) /,
  /^fatal: unable to access '[^']*': (?:Could not resolve host|Failed to connect|Connection timed out|Operation timed out)/,
  new RegExp(`^${PROGRAM}(?:HTTP (?:403|429): )?API rate limit (?:already )?exceeded\\b`, 'i'),
  new RegExp(`^${PROGRAM}You['’]ve (?:hit|reached) your (?:[\\w-]+ )?(?:usage )?limit\\b`, 'i'),
  new RegExp(`^${PROGRAM}(?:Claude(?: AI)?|Codex) usage limit reached\\b`, 'i'),
];

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

function plainLines(tail: string): string[] {
  return tail.replace(ANSI, '').replace(/\r\n?/g, '\n').split('\n').map((l) => l.trimEnd()).filter((l) => l.length > 0);
}

/** Whether the run ended for a reason that says nothing about the work. */
export function gateRunWasCut(gate: Pick<LedgerGateResult, 'exitCode' | 'tail'>): boolean {
  if (gate.exitCode === null || ENDED_EXITS.has(gate.exitCode)) return true;
  const lines = plainLines(gate.tail);
  return lines.slice(-TOOL_LINES).some((l) => TOOL_TROUBLE.some((re) => re.test(l)))
    || lines.slice(-LAST_LINES).some((l) => LAST_TROUBLE.some((re) => re.test(l)));
}

const UNIT = '(?:ms|µs|us|ns|s|secs?|seconds?|milliseconds?|m|mins?|minutes?|h|hours?)';
const TEMP_ROOT = String.raw`(?<![\w./\\-])(?:(?:/private)?/var/folders/[^/\s]+/[^/\s]+/T|(?:/private)?(?:/var)?/tmp|[A-Za-z]:[\\/]Users[\\/][^\\/\s]+[\\/]AppData[\\/]Local[\\/]Temp)`;
/** A line that says what a check wanted and what it got: times, durations and
 *  ports there are results, and stay. */
const RESULT_LINE = /\b(?:expected|received|actual|assert|AssertionError)\b|^\s*[-+]\s|^\s*E\s/i;
const RUN_CHANGES: ReadonlyArray<readonly [RegExp, string]> = [
  // Dates with a time, also as file names write them, and clock times.
  [/\b\d{4}-\d\d-\d\d[T _]\d\d[:_]\d\d(?:[:_]\d\d(?:[._,]\d+)?)?(?:Z|[+-]\d\d:?\d\d)?/g, '<time>'],
  [/(?<![\w.:/\\])\d{1,2}:\d\d:\d\d(?:[.,]\d+)?(?: ?[AP]M)?(?![\w:])/g, '<time>'],
  // Durations go altogether: a runner prints them only for what was slow.
  [new RegExp(String.raw`(?<![\w.:-])\d+(?:\.\d+)? ?${UNIT}(?: ?\d+(?:\.\d+)? ?${UNIT})*(?!\w)`, 'g'), ''],
  [/(\b(?:localhost|(?:\d{1,3}\.){3}\d{1,3})|\[?::1\]?):\d{2,5}\b/g, '$1:<port>'],
  [/\b(port:? )\d{2,5}\b/gi, '$1<port>'],
];
const CHANGES: ReadonlyArray<readonly [RegExp, string]> = [
  [new RegExp(String.raw`${TEMP_ROOT}[\\/][^\\/\s'"\`:)]+`, 'g'), '<tmp>'],
  // The gate's own lint step: how many files the task changed by now.
  [/\beslint on \d+ files? changed since [0-9a-f]+(?:: \d+ errors? in them)?/g, 'eslint on the changed files'],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>'],
  [/\b(pid:? |node:)\d+\b/gi, '$1<id>'],
  [/\b0x[0-9a-f]{6,16}\b/gi, '<id>'],
  // A line of a log file, not of the code.
  [/(\.log):\d+(?::\d+)?\b/g, '$1'],
];

const replaceAll = (text: string, changes: typeof CHANGES): string => changes.reduce((t, [re, to]) => t.replace(re, to), text);

/** The end of a gate's output without what changes from run to run: times,
 *  durations, temp paths, ports, ids, the commit itself, colours and the
 *  runner's own notes. Pure. */
export function normalGateTail(tail: string, headSha?: string): string {
  // A tail cut to its size starts inside a line.
  const cut = Buffer.byteLength(tail, 'utf8') > LEDGER_GATE_TAIL_MAX_BYTES - 4 && tail.includes('\n');
  const lines = plainLines(cut ? tail.slice(tail.indexOf('\n') + 1) : tail).filter((l) => !/^\[gate\] waited \d+s /.test(l));
  let text = lines.map((l) => (RESULT_LINE.test(l) ? l : replaceAll(l, RUN_CHANGES))).join('\n');
  if (headSha) text = text.replace(/\b[0-9a-f]{7,64}\b/g, (hex) => (headSha.startsWith(hex) ? '<commit>' : hex));
  text = replaceAll(text, CHANGES);
  return text.split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim()).filter((l) => l.length > 0).join('\n');
}

/** The row's sameFailure once `gate` is recorded on it, or undefined for
 *  none. A pass, or a failure that is not the last one, starts again; a gate
 *  that had nothing to run, was cut short, or judged no new commit changes
 *  nothing. Pure. */
export function nextSameFailure(prev: LedgerSameFailure | undefined, gate: LedgerGateResult): LedgerSameFailure | undefined {
  if (gate.skipped) return prev;
  if (gate.exitCode === 0) return undefined;
  if (!gate.headSha || gate.headSha === prev?.headSha || gateRunWasCut(gate)) return prev;
  const text = normalGateTail(gate.tail, gate.headSha);
  if (!/[\p{L}\p{N}]/u.test(text)) return undefined;
  const key = createHash('sha256').update(`${replaceAll(gate.command, CHANGES)}\0${text}`).digest('hex').slice(0, 32);
  return prev?.key === key
    ? { ...prev, headSha: gate.headSha, times: prev.times + 1, at: gate.at }
    : { key, headSha: gate.headSha, times: 1, at: gate.at };
}

/** A stored one, or undefined when it cannot be read. */
export function copySameFailure(v: unknown): LedgerSameFailure | undefined {
  const f = v as Partial<LedgerSameFailure> | null | undefined;
  if (!f || typeof f !== 'object' || typeof f.key !== 'string' || !/^[0-9a-f]{32}$/.test(f.key)
    || typeof f.headSha !== 'string' || !Number.isSafeInteger(f.times) || Number(f.times) < 1 || !Number.isFinite(f.at)) return undefined;
  const askId = typeof f.askId === 'string' && f.askId.length <= 128 ? f.askId : undefined;
  return { key: f.key, headSha: f.headSha, times: Number(f.times), at: Number(f.at), ...(f.stopped === true && askId ? { stopped: true as const, askId } : {}) };
}
