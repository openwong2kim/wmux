/**
 * `wmux doctor detect --stats [--since <dur>] [--grace <dur>] [--sample <n>] [--json]`
 *
 * Reports how often the screen detector disagreed with the hook, from the
 * daemon's opt-in detection agreement log (`diagnostics.detectionAgreement` in
 * the daemon config; see daemon/diagnostics/detectionAgreementLog.ts). Reads
 * the local files only: no daemon, no app, no network.
 *
 * `wmux doctor detect --explain <#pane|ptyId> [--json]`
 *
 * Why one pane shows its agent state: the daemon's status branch and the
 * reports it recorded (`daemon.detect.explain`), beside the status the app
 * shows. A raw ptyId needs only the daemon; a `#name` needs the app.
 *
 * Testability: argument parsing and rendering are pure; `handleDoctorDetect`
 * only wires the file reads, the pipes and the clock.
 */

import { readFileSync } from 'fs';
import { join } from 'path';
import { getWmuxHomeDir } from '../../shared/constants';
import type { RpcMethod, RpcResponse } from '../../shared/rpc';
import { DETECT_EXPLAIN_RPC, type DetectExplainResponse, type DetectExplainResult, type EvidenceEntry } from '../../shared/detectExplain';
import { sendDaemonStringRequest, sendRequest } from '../client';
import { resolveExplicitTarget } from './input';
import {
  DEFAULT_DETECTION_GRACE_MS,
  analyzeDetectionRecords,
  detectionErrorRate,
  parseDetectionLog,
  type DetectionReport,
} from '../../shared/detectionAgreement';

export const DETECTION_LOG_FILE = 'detection.ndjson';

export interface DoctorDetectOptions {
  /** Epoch ms; undefined counts the whole log. */
  since?: number;
  graceMs: number;
  sample: number;
}

const USAGE = 'usage: wmux doctor detect --stats [--since 7d] [--grace 5s] [--sample 20] [--json]\n'
  + '       wmux doctor detect --explain <#pane|ptyId> [--json]';
const EXPLAIN_USAGE = 'usage: wmux doctor detect --explain <#pane|ptyId> [--json]';
/** The daemon predates `daemon.detect.explain`: the same exit code as `wmux agent report`'s. */
export const EXIT_UNSUPPORTED = 3;

const DURATION_RE = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/;
const UNIT_MS: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** `1500ms`, `5s`, `30m`, `12h`, `7d` → ms. Null for anything else. */
export function parseDurationMs(raw: string): number | null {
  const m = DURATION_RE.exec(raw.trim());
  if (!m) return null;
  return Math.round(Number(m[1]) * UNIT_MS[m[2]]);
}

export function parseDoctorDetectArgs(
  args: string[],
  now: number,
): { ok: true; opts: DoctorDetectOptions } | { ok: false; error: string } {
  if (!args.includes('--stats')) return { ok: false, error: USAGE };
  const opts: DoctorDetectOptions = { graceMs: DEFAULT_DETECTION_GRACE_MS, sample: 0 };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === '--stats') continue;
    // Anything else unknown (`--since=7d` included) is an error, not a silent full-log report.
    if (flag !== '--since' && flag !== '--grace' && flag !== '--sample') {
      return { ok: false, error: `unknown argument: ${flag}\n${USAGE}` };
    }
    const value = args[i + 1];
    if (value === undefined) return { ok: false, error: `${flag} needs a value` };
    i++;
    if (flag === '--sample') {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 0) return { ok: false, error: '--sample takes a whole number' };
      opts.sample = n;
      continue;
    }
    const ms = parseDurationMs(value);
    if (ms === null) return { ok: false, error: `${flag} takes a duration like 5s, 30m, 12h or 7d` };
    if (flag === '--since') opts.since = now - ms;
    else opts.graceMs = ms;
  }
  return { ok: true, opts };
}

function pct(rate: number | null): string {
  return rate === null ? '-' : `${(rate * 100).toFixed(1)}%`;
}

function isoDate(t: number | null): string {
  return t === null ? '-' : new Date(t).toISOString().slice(0, 16).replace('T', ' ');
}

/** Pad every column to its widest cell. */
function table(rows: string[][]): string {
  const widths = rows[0].map((_, c) => Math.max(...rows.map((r) => r[c].length)));
  return rows
    .map((r) => r.map((cell, c) => (c === 0 ? cell.padEnd(widths[c]) : cell.padStart(widths[c]))).join('  '))
    .join('\n');
}

export function formatDetectionReport(report: DetectionReport, sample: number): string {
  const lines: string[] = [];
  const apps = report.apps.length > 0 ? report.apps.join(', ') : 'unknown';
  lines.push(
    `detection agreement  ${isoDate(report.from)} → ${isoDate(report.to)} UTC  grace ${report.graceMs}ms  app ${apps}`,
  );
  const agents = Object.keys(report.agents).sort();
  if (agents.length === 0) {
    lines.push('', 'No measured panes yet. Run an agent with wmux hooks installed and submit a prompt.');
  } else {
    const rows: string[][] = [[
      'agent', 'reads', 'edges', 'false-idle', 'false-busy', 'false-await', 'missed-idle', 'missed-await', 'error-rate', 'leaked', 'held',
    ]];
    for (const agent of agents) {
      const st = report.agents[agent];
      rows.push([
        agent,
        String(st.reads),
        String(st.hookEdges),
        String(st.falseIdle),
        String(st.falseBusy),
        String(st.falseAwaiting),
        String(st.missedIdle),
        String(st.missedAwaiting),
        pct(detectionErrorRate(st)),
        String(st.leaked),
        String(st.held),
      ]);
    }
    lines.push('', table(rows));
    lines.push('leaked: false reads that reached the screen · held: false reads held for confirmation, shown unless rebutted');
    lines.push('');
    for (const agent of agents) {
      const st = report.agents[agent];
      const off = st.offsetMs;
      const notes = [
        `agree ${st.agree}`,
        `early ${st.early}`,
        `unconfirmed-await ${st.unconfirmedAwaiting}`,
        off.count > 0 ? `offset p50 ${off.p50}ms p95 ${off.p95}ms (detector first ${off.led}/${off.count})` : 'offset -',
      ];
      if (st.noTruth > 0) notes.push(`no-truth ${st.noTruth}`);
      if (st.provisionalStops > 0) notes.push(`provisional-stops ${st.provisionalStops}`);
      lines.push(`${agent}: ${notes.join(' · ')}`);
      const rules = Object.entries(st.falseByRule).sort((x, y) => y[1] - x[1]).slice(0, 5);
      if (rules.length > 0) lines.push(`  top false rules: ${rules.map(([r, n]) => `"${r}" ${n}`).join(' · ')}`);
    }
  }
  const skipped = report.skipped;
  const skippedTotal = skipped.brain + skipped['inexact-routing'] + skipped['no-turn-start'];
  if (skippedTotal > 0) {
    lines.push(
      '',
      `never measured: ${skippedTotal} pane(s) (no prompt-submit hook ${skipped['no-turn-start']}, `
        + `inexact hook routing ${skipped['inexact-routing']}, deck brain ${skipped.brain})`,
    );
  }
  if (sample > 0 && report.samples.length > 0) {
    lines.push('', `latest ${report.samples.length} error(s):`);
    for (const s of report.samples) {
      const read = s.read ? ` read=${s.read} hook=${s.truth}` : '';
      const extra = `${s.rule ? ` rule="${s.rule}"` : ''}${s.decision ? ` decision=${s.decision}` : ''}`;
      lines.push(`  ${new Date(s.t).toISOString()}  ${s.a}  ${s.s}  ${s.outcome}${read}${extra}`);
    }
  }
  return lines.join('\n');
}

/** The log and its rotated predecessor, oldest first. Missing files are skipped. */
export function readDetectionLogText(dir: string, read: (path: string) => string = (p) => readFileSync(p, 'utf8')): string | null {
  const parts: string[] = [];
  for (const name of [`${DETECTION_LOG_FILE}.1`, DETECTION_LOG_FILE]) {
    try {
      parts.push(read(join(dir, name)));
    } catch {
      // Absent or unreadable: the other file may still exist.
    }
  }
  return parts.length > 0 ? parts.join('\n') : null;
}

/** `--explain <target>`; null when the arguments do not ask for it. */
export function parseDoctorExplainArgs(args: string[]): { ok: true; target: string } | { ok: false; error: string } | null {
  if (!args.includes('--explain')) return null;
  if (args.includes('--stats')) return { ok: false, error: `--stats and --explain cannot be combined\n${USAGE}` };
  let target: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== '--explain') return { ok: false, error: `unknown argument: ${args[i]}\n${EXPLAIN_USAGE}` };
    const value = args[i + 1];
    if (value === undefined || value.startsWith('--') || target !== undefined) return { ok: false, error: EXPLAIN_USAGE };
    target = value;
    i++;
  }
  return target === undefined ? { ok: false, error: EXPLAIN_USAGE } : { ok: true, target };
}

type Rpc = (method: RpcMethod, params?: Record<string, unknown>) => Promise<RpcResponse>;
type DaemonRpc = (method: string, params?: Record<string, unknown>) => Promise<RpcResponse>;

export type ExplainOutcome =
  | { ok: true; target: string; ptyId: string; result: DetectExplainResult; ui: string | null }
  | { ok: false; code: number; error: string; message: string };

/**
 * The status the app shows for `ptyId`, or null when the app cannot say
 * (not running, or the pane is not in any workspace it lists).
 */
export async function uiStatusFor(ptyId: string, rpc: Rpc): Promise<string | null> {
  try {
    const listed = await rpc('workspace.list', {});
    const workspaces = listed.ok && Array.isArray(listed.result) ? listed.result as { id?: unknown }[] : [];
    for (const ws of workspaces) {
      if (typeof ws.id !== 'string') continue;
      // A stashed pane still runs, and the app still holds its status.
      const res = await rpc('pane.list', { workspaceId: ws.id, includeStashed: true });
      const panes = res.ok ? (res.result as { panes?: unknown } | null)?.panes : undefined;
      if (!Array.isArray(panes)) continue;
      for (const pane of panes as { surfacePtyIds?: unknown; agents?: unknown }[]) {
        if (!Array.isArray(pane.surfacePtyIds) || !pane.surfacePtyIds.includes(ptyId)) continue;
        const agents = Array.isArray(pane.agents) ? pane.agents as { ptyId?: unknown; agentStatus?: unknown }[] : [];
        const status = agents.find((a) => a.ptyId === ptyId)?.agentStatus;
        return typeof status === 'string' ? status : 'idle';
      }
    }
  } catch {
    // Best effort: the daemon's answer stands on its own.
  }
  return null;
}

/** Resolve the target, ask the daemon, and read the app's status beside it. */
export async function fetchExplain(target: string, deps: { rpc: Rpc; daemon: DaemonRpc }): Promise<ExplainOutcome> {
  let ptyId: string;
  try {
    ptyId = await resolveExplicitTarget(target, deps.rpc);
  } catch (err) {
    return {
      ok: false, code: 1, error: 'unresolved',
      message: `Error: ${(err as Error).message} (a #name needs the wmux app running; a raw ptyId does not)`,
    };
  }
  const response = await deps.daemon(DETECT_EXPLAIN_RPC, { id: ptyId });
  if (!response.ok) {
    return /Unknown method/.test(response.error)
      ? { ok: false, code: EXIT_UNSUPPORTED, error: 'unsupported', message: 'Error: the wmux background service does not support --explain (restart wmux after updating)' }
      : { ok: false, code: 1, error: 'daemon', message: `Error: ${response.error}` };
  }
  const result = response.result as DetectExplainResponse;
  if ('error' in result) {
    return { ok: false, code: 1, error: result.error, message: `Error: no wmux background session ${ptyId} (only panes the background service runs are explained)` };
  }
  return { ok: true, target, ptyId, result, ui: await uiStatusFor(ptyId, deps.rpc) };
}

function clock(t: number): string {
  return new Date(t).toISOString().slice(11, 19);
}

function evidenceLine(e: EvidenceEntry): string {
  const what = [
    e.rule ? `rule=${e.rule}` : '',
    e.label ? `"${e.label}"` : '',
    e.kind ? `kind=${e.kind}` : '',
    e.count > 1 ? `×${e.count} (until ${clock(e.lastT)})` : '',
  ].filter(Boolean).join(' ');
  return `  ${clock(e.t)}  ${e.source.padEnd(10)}  ${e.status.padEnd(14)}  ${what ? `${what}  ` : ''}${e.outcome}`;
}

/** The text report for one pane. Times are UTC. */
export function formatExplain(view: Extract<ExplainOutcome, { ok: true }>): string {
  const { result, ui } = view;
  const label = view.target === view.ptyId ? `pty ${view.ptyId}` : `${view.target} (pty ${view.ptyId})`;
  const lines = [`pane ${label}  daemon: ${result.status} (branch ${result.branch})  ui: ${ui ?? 'unknown (app not reachable)'}`];
  const identity = result.identity ? `${result.identity.slug} via ${result.identity.source}` : 'none';
  lines.push(`identity: ${identity}${result.agentName ? ` · screen: ${result.agentName}` : ''}`);
  if (ui !== null && ui !== result.status) {
    lines.push('note: the app decides again after the daemon (it holds back a screen "waiting" on a pane whose hooks report, among others), so the two can differ.');
  }
  if (result.evidence.length === 0) {
    lines.push('no reports recorded since the pane started');
  } else {
    lines.push(`newest first (UTC, last ${result.capacity} kept):`);
    for (const e of result.evidence) lines.push(evidenceLine(e));
  }
  return lines.join('\n');
}

async function handleExplain(target: string, jsonMode: boolean): Promise<void> {
  const out = await fetchExplain(target, { rpc: sendRequest, daemon: sendDaemonStringRequest });
  if (!out.ok) {
    if (jsonMode) console.log(JSON.stringify({ error: out.error, message: out.message }, null, 2));
    else console.error(out.message);
    process.exit(out.code);
  }
  if (jsonMode) console.log(JSON.stringify({ ...out.result, ui: out.ui }, null, 2));
  else console.log(formatExplain(out));
}

export async function handleDoctorDetect(args: string[], jsonMode: boolean): Promise<void> {
  const explain = parseDoctorExplainArgs(args);
  if (explain) {
    if (!explain.ok) {
      console.error(explain.error);
      process.exit(1);
    }
    await handleExplain(explain.target, jsonMode);
    return;
  }
  const parsed = parseDoctorDetectArgs(args, Date.now());
  if (!parsed.ok) {
    console.error(parsed.error);
    process.exit(1);
  }
  const home = getWmuxHomeDir();
  const dir = join(home, 'diagnostics');
  const text = readDetectionLogText(dir);
  if (text === null) {
    const msg = `No detection agreement log in ${dir}.\n`
      + `Turn it on with "diagnostics": { "detectionAgreement": true } in ${join(home, 'config.json')}, then restart wmux.`;
    if (jsonMode) console.log(JSON.stringify({ error: 'no-log', dir }, null, 2));
    else console.error(msg);
    process.exit(1);
  }
  const report = analyzeDetectionRecords(parseDetectionLog(text), {
    graceMs: parsed.opts.graceMs,
    ...(parsed.opts.since !== undefined ? { since: parsed.opts.since } : {}),
    sampleLimit: parsed.opts.sample,
  });
  if (jsonMode) console.log(JSON.stringify(report, null, 2));
  else console.log(formatDetectionReport(report, parsed.opts.sample));
}
