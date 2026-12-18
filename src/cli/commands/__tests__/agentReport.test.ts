// `wmux agent report` (experimental): the flags it takes, what it sends, and
// its exit codes (0 applied or stale, 1 refused, 3 unsupported).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../client', () => ({ sendRequest: vi.fn() }));

import { sendRequest } from '../../client';
import { exitCodeFor, handleAgent, parseAgentReportArgs } from '../agentReport';

const rpc = sendRequest as unknown as ReturnType<typeof vi.fn>;

class ExitCalled extends Error {
  constructor(public readonly code: number | undefined) {
    super(`exit(${code})`);
  }
}

let logSpy: ReturnType<typeof vi.spyOn>;
let errSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new ExitCalled(code);
  }) as never);
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => vi.restoreAllMocks());

async function run(args: string[], json = false): Promise<number | undefined> {
  try {
    await handleAgent('report', args, json);
  } catch (e) {
    if (e instanceof ExitCalled) return e.code;
    throw e;
  }
  return undefined;
}

describe('parseAgentReportArgs', () => {
  it('reads every flag, in both spellings, with numbers as numbers', () => {
    expect(parseAgentReportArgs(['--state', 'blocked', '--kind=question', '--progress', '40', '--seq=1797623801285', '--title', 'Build', '--msg', 'waiting on you'])).toEqual({
      ok: true,
      report: { state: 'blocked', kind: 'question', title: 'Build', msg: 'waiting on you', progress: 40, seq: 1797623801285 },
    });
  });

  it('takes a text value that starts with dashes', () => {
    expect(parseAgentReportArgs(['--state', 'idle', '--msg', '--waiting', '--title', '-x'])).toEqual({
      ok: true,
      report: { state: 'idle', title: '-x', msg: '--waiting' },
    });
  });

  it.each([
    [['--state', 'idle', '--pane', 'daemon-b'], 'unknown flag "--pane"'],
    [['--state', 'idle', '--to=daemon-b'], 'unknown flag "--to"'],
    [['--state', 'idle', 'extra'], 'unexpected argument "extra"'],
    [['--kind', 'auth'], '--state is required'],
    [['--state'], '--state requires a value'],
    [['--state', '--seq', '3'], '--state requires a value'],
    [['--state', 'idle', '--state', 'working'], '--state given twice'],
    [['--state', 'idle', '--seq', '-3'], '--seq must be a whole number'],
    [['--state', 'idle', '--seq', '1.5'], '--seq must be a whole number'],
    [['--state', 'idle', '--progress', 'x'], '--progress must be a whole number'],
    [['--state', 'idle', '--seq', '99999999999999999999'], '--seq is too large'],
  ])('refuses %j', (args, error) => {
    expect(parseAgentReportArgs(args)).toEqual({ ok: false, error });
  });
});

describe('wmux agent report', () => {
  it('sends its own pid and the report, with no pane', async () => {
    rpc.mockResolvedValue({ id: '1', ok: true, result: { applied: true, driving: true } });
    expect(await run(['--state', 'working', '--seq', '5'])).toBe(0);
    expect(rpc).toHaveBeenCalledWith('agent.report', { callerPid: process.pid, report: { state: 'working', seq: 5 } });
    expect(logSpy).toHaveBeenCalledWith('Reported.');
  });

  it('exits 0 on stale-seq: an older report than one applied', async () => {
    rpc.mockResolvedValue({ id: '1', ok: true, result: { applied: false, reason: 'stale-seq', lastSeq: 9, driving: true } });
    expect(await run(['--state', 'idle', '--seq', '4'])).toBe(0);
    expect(String(logSpy.mock.calls[0][0])).toContain('last 9');
  });

  it('exits 1 on a refusal, and says not-tracked-yet is retryable', async () => {
    rpc.mockResolvedValue({ id: '1', ok: true, result: { applied: false, reason: 'not-tracked-yet', driving: false } });
    expect(await run(['--state', 'idle'])).toBe(1);
    expect(String(errSpy.mock.calls[0][0])).toMatch(/not-tracked-yet.*retry/);
  });

  it('exits 1 on a usage error without calling wmux', async () => {
    expect(await run(['--state', 'idle', '--pane', 'x'])).toBe(1);
    expect(rpc).not.toHaveBeenCalled();
    let code: number | undefined;
    try { await handleAgent('status', [], false); } catch (e) { code = (e as ExitCalled).code; }
    expect(code).toBe(1);
  });

  it('exits 3 when the app has no agent.report', async () => {
    rpc.mockResolvedValue({ id: '1', ok: false, error: 'Unknown method: agent.report' });
    expect(await run(['--state', 'idle'])).toBe(3);
    expect(String(errSpy.mock.calls[0][0])).toContain('does not support agent report');
  });

  it('exits 3 when the background service is too old', async () => {
    rpc.mockResolvedValue({ id: '1', ok: true, result: { applied: false, reason: 'daemon-too-old' } });
    expect(await run(['--state', 'idle'])).toBe(3);
  });

  it('prints the result as JSON with --json and keeps the exit code', async () => {
    rpc.mockResolvedValue({ id: '1', ok: true, result: { applied: false, reason: 'not-ancestor', driving: false } });
    expect(await run(['--state', 'idle'], true)).toBe(1);
    expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toEqual({ applied: false, reason: 'not-ancestor', driving: false });
  });

  it('exits 1 on any other error', () => {
    expect(exitCodeFor({ id: '1', ok: false, error: 'boom' })).toBe(1);
  });
});
