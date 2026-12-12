import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserReplSession } from '../BrowserReplSession';
import type { BridgeCall } from '../bridge';
import { liveBrowserReplRunnersForTest, setBrowserReplRunnerCapForTest, setBrowserReplRunnerTotal } from '../runnerProcess';

// Keep the real line reader and slot accounting. Stand in for the child so
// that its worker exit report and its close can be delivered independently.
vi.mock('child_process', async (original) => ({
  ...await original<typeof import('child_process')>(),
  spawn: () => spawnRunner(),
}));
vi.mock('../../../daemon/paneJob', () => ({ createPaneJob: () => null }));

const runners: { runs: string[]; reportExit(): void; close(): void }[] = [];
function spawnRunner() {
  const down = new PassThrough();
  const up = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdio: [null, null, null, down, up] });
  const send = (message: unknown) => up.write(JSON.stringify(message) + '\n');
  const runs: string[] = [];
  down.setEncoding('utf8');
  down.on('data', (line: string) => {
    const msg = JSON.parse(line);
    if (msg.type === 'init') send({ w: { type: 'ready' } });
    if (msg.type !== 'run') return;
    runs.push(msg.code);
    if (msg.code === 'call') send({ w: { type: 'call', runId: msg.id, callId: 1, name: 'wait' } });
    send({ w: { type: 'result', id: msg.id, ok: true, result: '1' } });
  });
  runners.push({
    runs,
    reportExit: () => send({ c: 'exit', code: 3 }),
    close: () => child.emit('close', 0, null),
  });
  return child;
}

const bridge: BridgeCall = async () => ({ ok: false, error: 'no browser', ledger: 'refused' });
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

afterEach(() => {
  for (const runner of runners.splice(0)) runner.close();
  setBrowserReplRunnerCapForTest(null);
  setBrowserReplRunnerTotal(null);
});

describe('browser_repl between worker exit and runner close', () => {
  it('waits for the only slot and sends the snippet once, to the new worker', async () => {
    setBrowserReplRunnerCapForTest(1);
    setBrowserReplRunnerTotal(1);
    const session = new BrowserReplSession([]);
    await session.run('first', 1000, bridge);
    runners[0].reportExit();
    const next = session.run('second', 1000, bridge);
    await nextTurn();
    expect(liveBrowserReplRunnersForTest()).toBe(1);
    expect(runners[0].runs).toEqual(['first']);
    runners[0].close();
    expect(await next).toMatchObject({ ok: true, freshRuntime: true, previousDeath: 'exited between runs (code 3)' });
    expect(runners[1].runs).toEqual(['second']);
  });

  it('notices an exit reported while a previous browser call was still landing', async () => {
    const session = new BrowserReplSession(['wait']);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    await session.run('call', 1000, async (...args) => {
      await held;
      return bridge(...args);
    });
    const next = session.run('second', 1000, bridge);
    await nextTurn();
    runners[0].reportExit();
    release();
    await nextTurn();
    runners[0].close();
    expect(await next).toMatchObject({ ok: true, freshRuntime: true });
    expect(runners[0].runs).toEqual(['call']);
  });

  it('does not start a replacement if disposed while waiting for close', async () => {
    const session = new BrowserReplSession([]);
    await session.run('first', 1000, bridge);
    runners[0].reportExit();
    const next = session.run('second', 1000, bridge);
    await nextTurn();
    session.dispose();
    runners[0].close();
    await expect(next).rejects.toThrow('session is disposed');
    expect(runners).toHaveLength(1);
  });

  it('bounds the wait without dispatching or releasing a still-live runner slot', async () => {
    const session = new BrowserReplSession([]);
    await session.run('first', 1000, bridge);
    runners[0].reportExit();
    const out = await session.run('second', 50, bridge);
    expect(out.ok).toBe(false);
    expect(out.error).toContain('did not start');
    expect(runners[0].runs).toEqual(['first']);
    expect(liveBrowserReplRunnersForTest()).toBe(1);
  });
});
