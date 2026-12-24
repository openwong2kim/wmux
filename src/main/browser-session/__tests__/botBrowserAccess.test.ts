import { describe, expect, it } from 'vitest';
import { browserWorkerAnswer, type BrowserWorkerCall, type BrowserWorkerDeps } from '../botBrowserAccess';

const BOT = 'bot-0000beef';
const PTY = 'pty-worker';
const row = (dispatch: object = {}, status = 'working') => ({ taskWorkspaceId: 'ws-task', status, dispatch: { origin: { kind: 'bot', botId: BOT }, preset: 'browser', ...dispatch } }) as never;

const deps = (over: Partial<BrowserWorkerDeps> = {}): BrowserWorkerDeps => ({
  taskOf: (p) => (p === PTY ? 'wtask-1' : undefined),
  row: () => row(),
  bot: () => ({ browser: { enabled: true, source: 'bot' } }),
  ...over,
});
const call = (over: Partial<BrowserWorkerCall> = {}): BrowserWorkerCall => ({
  method: 'browser.navigate', ptys: [PTY], claim: { kind: 'bound', workspaceId: 'ws-task', ptyId: PTY }, marked: true, ...over,
});
const refusal = (a: unknown) => (a as { refuse?: string } | null)?.refuse;

describe('browserWorkerAnswer', () => {
  it('gives a browser task\'s worker its own bot\'s profile', () => {
    expect(browserWorkerAnswer(call(), deps())).toEqual({
      grant: { botId: BOT, taskId: 'wtask-1', workspaceId: 'ws-task', source: 'bot', partition: `persist:wmux-${BOT}` },
    });
  });

  it('refuses every other bot worker, and a method the browser worker does not have', () => {
    for (const d of [{ preset: 'research' }, { preset: undefined }, { origin: { kind: 'human' } }]) {
      expect(refusal(browserWorkerAnswer(call({ marked: false }), deps({ row: () => row(d) })))).toBe('browser.navigate: BROWSER_SCOPE_REFUSED: not available to a bot\'s worker');
    }
    expect(refusal(browserWorkerAnswer(call({ marked: false }), deps({ row: () => null })))).toBeDefined();
    for (const method of ['browser.cookies', 'browser.session.stop', 'browser.brandNew']) {
      expect(refusal(browserWorkerAnswer(call({ method }), deps())), method).toBe(`${method}: BROWSER_SCOPE_REFUSED: not available to a browser worker`);
    }
  });

  it('refuses when the bot\'s browser is off, or is the owner\'s Chrome', () => {
    for (const bot of [null, {}, { browser: { enabled: false, source: 'bot' as const } }, { browser: { enabled: true, source: 'owner_chrome' as const } }]) {
      expect(refusal(browserWorkerAnswer(call(), deps({ bot: () => bot })))).toBeDefined();
    }
    expect(refusal(browserWorkerAnswer(call(), deps({ row: () => row({ browser: { source: 'owner_chrome' } }) })))).toBeDefined();
  });

  it('goes no further in a task that outside text began once a person acted in its page; the owner\'s own goes on', () => {
    const acted = { source: 'bot', signedIn: true, personActed: true };
    const d = deps({ row: () => row({ browser: { ...acted, fromOutside: true } }) });
    for (const method of ['browser.navigate', 'browser.evaluate', 'browser.type.cdp', 'browser.help.request']) expect(refusal(browserWorkerAnswer(call({ method }), d)), method).toContain('began with text from outside');
    expect(browserWorkerAnswer(call({ method: 'browser.help.status' }), d)).toHaveProperty('grant');
    expect(browserWorkerAnswer(call(), deps({ row: () => row({ browser: acted }) }))).toHaveProperty('grant');
    expect(browserWorkerAnswer(call(), deps({ row: () => row({ browser: { source: 'bot', fromOutside: true } }) }))).toMatchObject({ grant: { fromOutside: true } });
  });

  it('ends with the task', () => {
    for (const status of ['completed', 'failed', 'cancelled']) expect(refusal(browserWorkerAnswer(call(), deps({ row: () => row({}, status) }))), status).toContain('has ended');
    for (const status of ['input_required', 'review_requested']) expect(browserWorkerAnswer(call(), deps({ row: () => row({}, status) })), status).toHaveProperty('grant');
  });

  it('takes the pane and the workspace only from the verified claim', () => {
    for (const claim of [undefined, { kind: 'stale' as const }, { kind: 'bound' as const, workspaceId: 'ws-task' }, { kind: 'bound' as const, workspaceId: 'ws-other', ptyId: PTY }, { kind: 'bound' as const, workspaceId: 'ws-task', ptyId: 'pty-owner' }]) {
      expect(refusal(browserWorkerAnswer(call({ claim }), deps())), JSON.stringify(claim)).toBeDefined();
    }
  });

  it('asks for a fresh claim only when there is none, never for a claim that is another pane\'s', () => {
    for (const claim of [undefined, { kind: 'stale' as const }]) {
      for (const taskOf of [deps().taskOf, () => undefined]) {
        expect(refusal(browserWorkerAnswer(call({ claim }), deps({ taskOf })))).toContain('workspace claim is no longer valid');
      }
    }
    expect(refusal(browserWorkerAnswer(call({ claim: { kind: 'bound', workspaceId: 'ws-other', ptyId: PTY } }), deps()))).toContain('Do not retry');
  });

  it('with an unreadable pane record the browser worker is refused and the owner\'s agents go on', () => {
    for (const taskOf of [() => undefined, () => { throw new Error('unreadable'); }]) {
      expect(refusal(browserWorkerAnswer(call(), deps({ taskOf })))).toContain('could not identify');
      expect(browserWorkerAnswer(call({ marked: false, ptys: ['pty-owner'] }), deps({ taskOf }))).toBeNull();
    }
    expect(refusal(browserWorkerAnswer(call({ marked: false }), deps({ row: () => { throw new Error('unreadable'); } })))).toBeDefined();
  });
});
