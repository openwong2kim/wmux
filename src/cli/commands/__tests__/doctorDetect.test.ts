import { describe, expect, it } from 'vitest';
import {
  EXIT_UNSUPPORTED,
  fetchExplain,
  formatDetectionReport,
  formatExplain,
  parseDoctorDetectArgs,
  parseDoctorExplainArgs,
  parseDurationMs,
  readDetectionLogText,
} from '../doctorDetect';
import { DETECT_EXPLAIN_RPC, type DetectExplainResult } from '../../../shared/detectExplain';
import type { RpcMethod, RpcResponse } from '../../../shared/rpc';
import { analyzeDetectionRecords, parseDetectionLog } from '../../../shared/detectionAgreement';

const NOW = Date.UTC(2026, 9, 11, 12, 0, 0);

describe('parseDurationMs', () => {
  it('reads the supported units', () => {
    expect(parseDurationMs('1500ms')).toBe(1500);
    expect(parseDurationMs('5s')).toBe(5_000);
    expect(parseDurationMs('30m')).toBe(1_800_000);
    expect(parseDurationMs('7d')).toBe(604_800_000);
    expect(parseDurationMs('7 days')).toBeNull();
  });
});

describe('parseDoctorDetectArgs', () => {
  it('requires --stats', () => {
    expect(parseDoctorDetectArgs([], NOW).ok).toBe(false);
  });

  it('turns --since into an absolute time and --grace into ms', () => {
    const parsed = parseDoctorDetectArgs(['--stats', '--since', '1d', '--grace', '8s', '--sample', '3'], NOW);
    expect(parsed).toEqual({ ok: true, opts: { since: NOW - 86_400_000, graceMs: 8_000, sample: 3 } });
  });

  it('rejects a malformed value', () => {
    expect(parseDoctorDetectArgs(['--stats', '--grace', 'soon'], NOW).ok).toBe(false);
    expect(parseDoctorDetectArgs(['--stats', '--sample'], NOW).ok).toBe(false);
    expect(parseDoctorDetectArgs(['--stats', '--since=7d'], NOW).ok).toBe(false);
  });
});

describe('readDetectionLogText', () => {
  it('reads the rotated file first and skips missing files', () => {
    const files: Record<string, string> = { '/d/detection.ndjson.1': 'old', '/d/detection.ndjson': 'new' };
    const read = (p: string): string => {
      const v = files[p.replace(/\\/g, '/')];
      if (v === undefined) throw new Error('ENOENT');
      return v;
    };
    expect(readDetectionLogText('/d', read)).toBe('old\nnew');
    expect(readDetectionLogText('/missing', read)).toBeNull();
  });
});

describe('formatDetectionReport', () => {
  it('prints one row per agent with the error rate and the top false rules', () => {
    const text = [
      { v: 1, type: 'start', t: NOW, app: '4.2.0', os: 'darwin' },
      { v: 1, t: NOW, s: 'p', a: 'claude', src: 'hook', h: 'busy', k: 'agent.user_prompt_submit' },
      { v: 1, t: NOW + 1_000, s: 'p', a: 'claude', src: 'det', st: 'waiting', d: 'veto', r: 'Ready for input' },
      { v: 1, t: NOW + 60_000, s: 'p', a: 'claude', src: 'hook', h: 'idle', k: 'agent.stop' },
      { v: 1, t: NOW + 61_000, s: 'p', a: 'claude', src: 'det', st: 'waiting', r: 'Ready for input' },
    ].map((r) => JSON.stringify(r)).join('\n');
    const report = analyzeDetectionRecords(parseDetectionLog(text), { sampleLimit: 5 });
    const out = formatDetectionReport(report, 5);
    expect(out).toContain('app 4.2.0');
    expect(out).toMatch(/claude\s+2\s+1\s+1\s+0\s+0\s+0\s+0\s+33\.3%\s+0\s+0/);
    expect(out).toContain('"Ready for input" 1');
    expect(out).toContain('false_idle read=waiting hook=busy');
  });

  it('never prints an API key from a log written before redaction, as text or JSON', () => {
    const key = `sk-ant-api03-${'x9Y8'.repeat(8)}`;
    const text = [
      { v: 1, type: 'start', t: NOW, app: '4.2.0', os: 'darwin' },
      { v: 1, t: NOW, s: 'p', a: 'claude', src: 'hook', h: 'busy', k: 'agent.user_prompt_submit' },
      { v: 1, t: NOW + 1_000, s: 'p', a: 'claude', src: 'det', st: 'waiting', d: 'veto', r: `key ${key}` },
      { v: 1, t: NOW + 60_000, s: 'p', a: 'claude', src: 'hook', h: 'idle', k: 'agent.stop' },
    ].map((r) => JSON.stringify(r)).join('\n');
    const report = analyzeDetectionRecords(parseDetectionLog(text), { sampleLimit: 5 });
    const out = formatDetectionReport(report, 5);
    expect(out).toContain('"key [redacted]" 1');
    expect(out).not.toContain(key);
    expect(JSON.stringify(report)).not.toContain(key);
  });

  it('says so when nothing was measured', () => {
    const out = formatDetectionReport(analyzeDetectionRecords([]), 0);
    expect(out).toContain('No measured panes yet');
  });
});

describe('parseDoctorExplainArgs', () => {
  it('is null without --explain and takes one target', () => {
    expect(parseDoctorExplainArgs(['--stats'])).toBeNull();
    expect(parseDoctorExplainArgs(['--explain', '#w1-2'])).toEqual({ ok: true, target: '#w1-2' });
    expect(parseDoctorExplainArgs(['--explain', 'pty-7'])).toEqual({ ok: true, target: 'pty-7' });
  });

  it('rejects --stats beside it, a missing target and anything else', () => {
    expect(parseDoctorExplainArgs(['--explain', 'pty-7', '--stats'])?.ok).toBe(false);
    expect(parseDoctorExplainArgs(['--explain'])?.ok).toBe(false);
    expect(parseDoctorExplainArgs(['--explain', '--since'])?.ok).toBe(false);
    expect(parseDoctorExplainArgs(['--explain', 'a', '--explain', 'b'])?.ok).toBe(false);
    expect(parseDoctorExplainArgs(['--explain', 'pty-7', '--since', '1d'])?.ok).toBe(false);
  });
});

const T0 = Date.UTC(2026, 11, 19, 12, 4, 2);
const EXPLAINED: DetectExplainResult = {
  sessionId: 'pty-7',
  status: 'awaiting_input',
  branch: 'awaiting',
  agentName: 'Claude Code',
  identity: { slug: 'claude', source: 'hook' },
  capacity: 32,
  evidence: [
    { t: T0 + 9_000, lastT: T0 + 9_000, count: 1, source: 'detector', status: 'awaiting_input', rule: 'claude.line.allowTool', label: 'Tool approval requested', outcome: 'internal' },
    { t: T0, lastT: T0 + 8_000, count: 14, source: 'hook', status: 'running', kind: 'agent.tool_started', outcome: 'applied' },
  ],
};

type Call = { method: string; params?: Record<string, unknown> };
function fakes(opts: {
  app?: boolean;
  daemon?: RpcResponse;
  uiStatus?: string | null;
} = {}) {
  const calls: Call[] = [];
  const app = opts.app ?? true;
  const rpc = async (method: RpcMethod, params?: Record<string, unknown>): Promise<RpcResponse> => {
    calls.push({ method, params });
    if (!app) return { id: '1', ok: false, error: 'connect ENOENT' };
    if (method === 'pane.resolveName') return { id: '1', ok: true, result: { ok: true, target: { ptyId: 'pty-7', paneTag: 'w1-2' } } };
    if (method === 'workspace.list') return { id: '1', ok: true, result: [{ id: 'ws-a' }, { id: 'ws-b' }] };
    if (method === 'pane.list') {
      const panes = params?.workspaceId === 'ws-b'
        ? [{ surfacePtyIds: ['pty-7'], agents: opts.uiStatus === undefined ? [] : [{ ptyId: 'pty-7', agentStatus: opts.uiStatus }] }]
        : [{ surfacePtyIds: ['pty-1'], agents: [] }];
      return { id: '1', ok: true, result: { panes } };
    }
    return { id: '1', ok: false, error: `unexpected ${method}` };
  };
  const daemon = async (method: string, params?: Record<string, unknown>): Promise<RpcResponse> => {
    calls.push({ method, params });
    return opts.daemon ?? { id: '1', ok: true, result: EXPLAINED };
  };
  return { rpc, daemon, calls };
}

describe('fetchExplain', () => {
  it('asks the daemon by raw ptyId with the app down, and says the app could not be read', async () => {
    const f = fakes({ app: false });
    const out = await fetchExplain('pty-7', f);
    expect(out).toEqual({ ok: true, target: 'pty-7', ptyId: 'pty-7', result: EXPLAINED, ui: null });
    expect(f.calls.find((c) => c.method === DETECT_EXPLAIN_RPC)?.params).toEqual({ id: 'pty-7' });
  });

  it('resolves a #name through the app and reads the status the app shows', async () => {
    const f = fakes({ uiStatus: 'waiting' });
    const out = await fetchExplain('#w1-2', f);
    expect(out).toMatchObject({ ok: true, target: '#w1-2', ptyId: 'pty-7', ui: 'waiting' });
    expect(f.calls.map((c) => c.method)).toEqual(['pane.resolveName', DETECT_EXPLAIN_RPC, 'workspace.list', 'pane.list', 'pane.list']);
    // Stashed panes are listed too: the app still holds their status.
    expect(f.calls.filter((c) => c.method === 'pane.list').every((c) => c.params?.includeStashed === true)).toBe(true);
  });

  it('reads a listed pane with no agent as idle', async () => {
    expect(await fetchExplain('pty-7', fakes())).toMatchObject({ ok: true, ui: 'idle' });
  });

  it('cannot resolve a #name without the app', async () => {
    expect(await fetchExplain('#w1-2', fakes({ app: false }))).toMatchObject({ ok: false, code: 1, error: 'unresolved' });
  });

  it('exits 3 on a daemon that predates the method', async () => {
    const out = await fetchExplain('pty-7', fakes({ daemon: { id: '1', ok: false, error: `Unknown method: ${DETECT_EXPLAIN_RPC}` } }));
    expect(out).toMatchObject({ ok: false, code: EXIT_UNSUPPORTED, error: 'unsupported' });
    expect(EXIT_UNSUPPORTED).toBe(3);
  });

  it('reports a pane the daemon does not run', async () => {
    const out = await fetchExplain('pty-9', fakes({ daemon: { id: '1', ok: true, result: { error: 'no-session' } } }));
    expect(out).toMatchObject({ ok: false, code: 1, error: 'no-session' });
  });
});

describe('formatExplain', () => {
  it('prints the decision, the identity and the reports newest first', () => {
    const text = formatExplain({ ok: true, target: '#w1-2', ptyId: 'pty-7', result: EXPLAINED, ui: 'awaiting_input' });
    expect(text.split('\n')).toEqual([
      'pane #w1-2 (pty pty-7)  daemon: awaiting_input (branch awaiting)  ui: awaiting_input',
      'identity: claude via hook · screen: Claude Code',
      'newest first (UTC, last 32 kept):',
      '  12:04:11  detector    awaiting_input  rule=claude.line.allowTool "Tool approval requested"  internal',
      '  12:04:02  hook        running         kind=agent.tool_started ×14 (until 12:04:10)  applied',
    ]);
  });

  it('notes a status the app shows differently, and an app it could not read', () => {
    const differs = formatExplain({ ok: true, target: 'pty-7', ptyId: 'pty-7', result: EXPLAINED, ui: 'waiting' });
    expect(differs).toContain('ui: waiting');
    expect(differs).toMatch(/^note: the app decides again after the daemon/m);
    const unread = formatExplain({ ok: true, target: 'pty-7', ptyId: 'pty-7', result: { ...EXPLAINED, evidence: [], identity: null, agentName: null }, ui: null });
    expect(unread.split('\n')).toEqual([
      'pane pty pty-7  daemon: awaiting_input (branch awaiting)  ui: unknown (app not reachable)',
      'identity: none',
      'no reports recorded since the pane started',
    ]);
  });
});
