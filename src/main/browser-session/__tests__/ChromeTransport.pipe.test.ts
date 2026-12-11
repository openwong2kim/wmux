// The pipe transport answers the launcher's requests with the CDP command
// each /json route stands for, in the shape the launcher reads from the port.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CdpPipeMux } from '../CdpPipeMux';
import { PIPE_ENDPOINT, pipeTransport } from '../ChromeTransport';
import { FakeBrowser } from './fakePipeBrowser';

function setup() {
  const browser = new FakeBrowser();
  const mux = new CdpPipeMux(browser.fromMux, browser.toMux);
  return { browser, mux, transport: pipeTransport(mux) };
}

describe('pipeTransport', () => {
  it('is a pipe with no port, and pings with Browser.getVersion', async () => {
    const { browser, mux, transport } = setup();
    expect(transport.kind).toBe('pipe');
    expect(transport.port).toBe(0);
    await transport.ping();
    expect(browser.received.map((c) => c.method)).toEqual(['Target.attachToBrowserTarget', 'Browser.getVersion']);
    expect(await transport.answers()).toBe(true);
    mux.close();
    expect(await transport.answers()).toBe(false);
  });

  it('opens, lists, activates and closes targets in the /json shapes', async () => {
    const { browser, mux, transport } = setup();
    const created = (await transport.createTarget('http://127.0.0.1/x')) as { id: string; type: string; url: string };
    expect(created).toEqual({ id: expect.stringMatching(/^T/), type: 'page', title: '', url: 'http://127.0.0.1/x' });
    const blank = (await transport.createTarget()) as { url: string };
    expect(blank.url).toBe('about:blank');
    expect(await transport.listTargets()).toEqual([
      { id: created.id, type: 'page', title: '', url: 'http://127.0.0.1/x' },
      { id: expect.any(String), type: 'page', title: '', url: 'about:blank' },
    ]);
    await transport.activateTarget(created.id);
    await transport.closeTarget(created.id);
    expect(browser.received.filter((c) => c.method.startsWith('Target.') && c.method !== 'Target.attachToBrowserTarget').map((c) => [c.method, c.params]))
      .toEqual([
        ['Target.createTarget', { url: 'http://127.0.0.1/x' }],
        ['Target.createTarget', { url: 'about:blank' }],
        ['Target.getTargets', {}],
        ['Target.activateTarget', { targetId: created.id }],
        ['Target.closeTarget', { targetId: created.id }],
      ]);
    mux.close();
  });

  it('names the pipe as its endpoint, and connects each caller on the pipe with a browser session of its own', async () => {
    const { browser, mux, transport } = setup();
    expect(await transport.browserEndpoint()).toBe(PIPE_ENDPOINT);
    expect(await transport.browserEndpointIgnoringStatus()).toBe(PIPE_ENDPOINT);
    const watcher = transport.connect(() => 'ignored', { label: 'watcher' });
    await watcher.send('Browser.getVersion');
    const sessions = new Set(browser.received.filter((c) => c.method === 'Browser.getVersion').map((c) => c.sessionId));
    expect(sessions.size).toBe(2);
    mux.close();
    expect(await transport.browserEndpointIgnoringStatus()).toBeNull();
    await expect(transport.ping()).rejects.toThrow('ChromeLauncher: connection closed');
  });

  it('an aborted request rejects at once', async () => {
    const { mux, transport } = setup();
    const stop = new AbortController();
    stop.abort();
    await expect(transport.listTargets(stop.signal)).rejects.toThrow('ChromeLauncher: Target.getTargets aborted');
    mux.close();
  });

  describe('the pipe connection\'s own timeout', () => {
    afterEach(() => {
      vi.restoreAllMocks();
      vi.useRealTimers();
    });

    /** AbortSignal.timeout on the fake clock, like the connection's own timer. */
    const fakeClock = () => {
      vi.useFakeTimers();
      vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
        const c = new AbortController();
        setTimeout(() => c.abort(), ms);
        return c.signal;
      });
    };

    // A cold Chrome answers its first page list only once its first window is
    // up: the caller's longer bound is the one that holds, not a 10 s cap.
    it('a request answered after 10 s is still answered when its signal allows it', async () => {
      fakeClock();
      const { browser, mux, transport } = setup();
      browser.holdReplies.add('Target.getTargets');
      const listed = transport.listTargets(AbortSignal.timeout(25_000));
      let failed: unknown = null;
      listed.catch((err: unknown) => { failed = err; });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(failed).toBeNull();
      browser.releaseHeld();
      await expect(listed).resolves.toBeInstanceOf(Array);
      mux.close();
    });

    it('a request with no signal still times out at the pipe\'s usual bound', async () => {
      fakeClock();
      const { browser, mux, transport } = setup();
      browser.holdReplies.add('Target.getTargets');
      const listed = transport.listTargets();
      const settled = expect(listed).rejects.toThrow('ChromeLauncher: Target.getTargets timed out');
      await vi.advanceTimersByTimeAsync(10_001);
      await settled;
      mux.close();
    });
  });
});
