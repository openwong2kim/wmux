// #1904 — why a pane shows its agent state: the bridge records which input
// reported each status, which rule matched, and what was done with it, and
// explainStatus() answers from the same branch getAgentStatus() takes.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { IPty } from 'node-pty';
import { DaemonPTYBridge } from '../DaemonPTYBridge';
import { RingBuffer } from '../RingBuffer';
import { PromptEventLog } from '../PromptEventLog';
import { DETECTOR_FIXED_RULES, DETECTOR_PATTERN_RULES, type AgentDetector } from '../../main/pty/AgentDetector';

// Past ActivityMonitor's 2 KB active threshold, ending its row.
const BIG = 'x'.repeat(3000) + '\r\n';
const CLAUDE_CHROME = '\r\nClaude Code v2.1.172\r\n  bypass permissions on\r\n';
const report = (body: string) => `\x1b]7501;${body}\x1b\\`;

function makeFakePty(): { pty: IPty; feed: (data: string) => void } {
  let dataHandler: ((data: string) => void) | null = null;
  const pty = {
    onData: (cb: (data: string) => void) => {
      dataHandler = cb;
      return { dispose: () => { dataHandler = null; } };
    },
    onExit: () => ({ dispose: () => undefined }),
  } as unknown as IPty;
  // The bridge analyses a chunk after forwarding it: one turn of the (fake)
  // event loop lets that analysis run.
  return { pty, feed: (data: string) => { dataHandler?.(data); vi.advanceTimersByTime(0); } };
}

describe('DaemonPTYBridge — explainStatus', () => {
  let bridge: DaemonPTYBridge;
  let feed: (data: string) => void;

  beforeEach(() => {
    vi.useFakeTimers();
    bridge = new DaemonPTYBridge();
    const fake = makeFakePty();
    feed = fake.feed;
    bridge.setupDataForwarding(fake.pty, new RingBuffer(65536), 'sess-1', new PromptEventLog());
  });

  afterEach(() => {
    bridge.cleanup();
    vi.useRealTimers();
  });

  /** explainStatus agrees with getAgentStatus, and the newest report is the one asserted. */
  const explained = () => {
    const ex = bridge.explainStatus();
    expect(ex.status).toBe(bridge.getAgentStatus());
    return ex;
  };

  it('names the deciding input through hook running, a detector dialog and the answer', () => {
    expect(explained()).toMatchObject({ status: 'idle', branch: 'idle', evidence: [] });

    bridge.noteAgentStatus('running', true, undefined, false, undefined, { source: 'hook', kind: 'agent.user_prompt_submit' });
    feed(BIG);
    expect(explained()).toMatchObject({ status: 'running', branch: 'activity' });
    expect(explained().evidence[0]).toMatchObject({ source: 'hook', status: 'running', kind: 'agent.user_prompt_submit', outcome: 'applied' });

    feed(CLAUDE_CHROME + 'Allow tool use for Bash?\r\n');
    const dialog = explained();
    expect(dialog).toMatchObject({ status: 'awaiting_input', branch: 'awaiting' });
    expect(dialog.evidence[0]).toMatchObject({
      source: 'detector', status: 'awaiting_input', rule: 'claude.line.allowTool', label: 'Tool approval requested', outcome: 'applied',
    });

    bridge.noteInput('1');
    const answered = explained();
    expect(answered.branch).not.toBe('awaiting');
    expect(answered.evidence[0]).toMatchObject({ source: 'input', status: 'running', outcome: 'applied' });
  });

  it('a settle and a program report are the settled and program-working branches', () => {
    feed(CLAUDE_CHROME);
    expect(explained()).toMatchObject({ status: 'waiting', branch: 'settled' });
    expect(explained().evidence[0]).toMatchObject({ source: 'detector', rule: 'claude.detector.bypassFooter', label: 'Ready for input' });

    bridge.noteAgentProcess({ slug: 'claude', alive: true });
    feed(report('state=working:app=claude'));
    expect(explained()).toMatchObject({ status: 'running', branch: 'program-working' });
    expect(explained().evidence[0]).toMatchObject({ source: 'program', status: 'running', outcome: 'applied' });
  });

  it('a screen settle while the program says it works is recorded as muted', () => {
    bridge.noteAgentProcess({ slug: 'claude', alive: true });
    feed(report('state=working:app=claude'));
    feed(CLAUDE_CHROME);
    expect(explained().branch).toBe('program-working');
    expect(explained().evidence[0]).toMatchObject({ source: 'detector', status: 'waiting', rule: 'claude.detector.bypassFooter', outcome: 'muted-by-program' });
  });

  it('takes the arbitration of the detector event being emitted, and of no other event', () => {
    const outcomes: Array<'veto' | 'pending' | 'internal' | 'suppressed-identity'> = ['veto'];
    bridge.on('agent', () => {
      const next = outcomes.shift();
      if (next) bridge.markLastDetectorOutcome(next);
    });
    feed(CLAUDE_CHROME);
    // The gate's own running event took the veto; the footer's waiting did not.
    expect(explained().evidence.slice(0, 2).map((e) => [e.rule, e.outcome])).toEqual([
      ['claude.detector.bypassFooter', 'applied'],
      ['detector.gateOpened', 'veto'],
    ]);

    // The same footer again, read again: its own entry, not the earlier one relabelled.
    outcomes.push('pending');
    (bridge as unknown as { agentDetector: AgentDetector }).agentDetector.resetEmissionState();
    feed('  bypass permissions on\r\n');
    expect(explained().evidence.slice(0, 2).map((e) => [e.rule, e.outcome, e.count])).toEqual([
      ['claude.detector.bypassFooter', 'pending', 1],
      ['claude.detector.bypassFooter', 'applied', 1],
    ]);

    // Outside an emit, a mark changes nothing.
    bridge.markLastDetectorOutcome('suppressed-identity');
    expect(explained().evidence[0].outcome).toBe('pending');
  });

  it('a released dialog records waiting only when the release sets it', () => {
    bridge.noteAgentStatus('awaiting_input', true, undefined, false, undefined, { source: 'hook', kind: 'agent.awaiting_input' });
    bridge.noteServerLost();
    expect(explained()).toMatchObject({ status: 'waiting', branch: 'settled' });
    expect(explained().evidence[0]).toMatchObject({ source: 'input', status: 'waiting' });

    // A running hook behind the dialog cleared the settled status: the release sets no `waiting`.
    bridge.noteAgentStatus('awaiting_input', true, undefined, false, undefined, { source: 'hook', kind: 'agent.awaiting_input' });
    bridge.noteAgentStatus('running', true, undefined, false, undefined, { source: 'hook', kind: 'agent.activity' });
    bridge.noteServerLost();
    expect(explained().status).not.toBe('waiting');
    expect(explained().evidence[0]).toMatchObject({ source: 'hook', status: 'running', kind: 'agent.activity' });
  });

  it('a Codex running title that reopens a settled pane is recorded as the spinner', () => {
    const title = (t: string) => `\x1b]0;${t}\x07`;
    bridge.noteAgentProcess({ slug: 'codex', alive: true });
    feed('\x1b[?2004h\x1b[?1049h\x1b[9;1H│ >_ OpenAI Codex (v0.149.1)            │\r\n');
    feed('ready\r\n');
    vi.advanceTimersByTime(6_000);
    bridge.noteInput('first task\r');
    feed('working on it\r\n');
    vi.advanceTimersByTime(7_000);
    for (let i = 0; i < 10; i++) {
      feed(title(`${'⠋⠙⠹⠸'[i % 4]} AAA quality pass | Heartbound`));
      vi.advanceTimersByTime(100);
    }
    expect(explained().status).toBe('running');
    expect(explained().evidence.some((e) => e.source === 'spinner' && e.status === 'running')).toBe(true);
  });

  it('a held completion that identity suppresses at expiry is recorded as suppressed', () => {
    bridge.noteSuppressedHeldDetector('complete');
    expect(explained().evidence[0]).toMatchObject({ source: 'detector', status: 'complete', outcome: 'suppressed-identity' });
    expect(explained().branch).toBe('idle');
  });

  it('a question the title already raised is recorded as the same dialog', () => {
    bridge.noteAgentProcess({ slug: 'claude', alive: true });
    feed(CLAUDE_CHROME);
    bridge.noteAgentStatus('awaiting_input', false, undefined, false, undefined, { source: 'program' });
    feed('Allow tool use for Bash?\r\n');
    expect(explained().evidence[0]).toMatchObject({ source: 'detector', rule: 'claude.line.allowTool', outcome: 'same-dialog' });
  });

  it('stores nothing from the screen: every string is from a closed set', () => {
    const SECRET_KEY = 'sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
    const SECRET_GH = 'ghp_ZyXwVuTsRqPoNmLkJiHgFeDcBa9876543210';
    feed(CLAUDE_CHROME);
    feed(`export ANTHROPIC_API_KEY=${SECRET_KEY} GITHUB_TOKEN=${SECRET_GH} # the deploy notes\r\n`);
    // A file-edit dialog whose file name is the secret: the dialog-scan path.
    feed(`Do you want to overwrite ${SECRET_KEY}-${SECRET_GH}.txt?\r\n❯ 1. Yes\r\n`);
    bridge.noteAgentStatus('running', true, undefined, false, undefined, { source: 'hook', kind: 'agent.tool_started' });
    feed(`Allow tool use for Bash?\r\n${SECRET_GH}\r\n`);
    bridge.noteInput('1');

    const ex = bridge.explainStatus();
    expect(ex.evidence.some((e) => e.rule === 'detector.dialogScan')).toBe(true);
    const closed = new Set<string>([
      ...DETECTOR_PATTERN_RULES.flatMap((r) => [r.rule, r.message]),
      ...DETECTOR_FIXED_RULES,
      'Agent started', 'Approval requested', 'Edit approval requested',
      'hook', 'detector', 'program', 'title', 'spinner', 'silence', 'input', 'transcript',
      'applied', 'muted-by-program', 'same-dialog', 'veto', 'pending', 'internal', 'suppressed-identity',
      'running', 'complete', 'error', 'waiting', 'awaiting_input', 'idle',
      'awaiting', 'settled', 'program-working', 'activity',
      'agent.tool_started',
    ]);
    const strings: string[] = [];
    const walk = (v: unknown): void => {
      if (typeof v === 'string') strings.push(v);
      else if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object') Object.values(v).forEach(walk);
    };
    walk(ex);
    expect(strings.length).toBeGreaterThan(10);
    expect(strings.filter((s) => !closed.has(s))).toEqual([]);
    expect(JSON.stringify(ex)).not.toMatch(/sk-ant|ghp_|deploy/);
  });
});
