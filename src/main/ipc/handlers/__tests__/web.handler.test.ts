/**
 * web.handler — wmux web titlebar toggle ↔ daemon control-plane IPC.
 *
 * The handler forwards status/start/stop to the daemon.web.* string RPCs and
 * MUST degrade gracefully: with no DaemonClient (local mode / pipe down) every
 * method resolves `{ running:false, error }` instead of rejecting, so the
 * titlebar popover can render a quiet failure. It also enforces the safe
 * defaults main-side (read-only + loopback unless the renderer opts in).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('electron', () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const ipcMain = {
    handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => {
      handlers.set(channel, fn);
    }),
    removeHandler: vi.fn((channel: string) => {
      handlers.delete(channel);
    }),
  };
  return { ipcMain, __handlers: handlers };
});

import * as electron from 'electron';
import { registerWebHandlers } from '../web.handler';
import { IPC } from '../../../../shared/constants';
import type { DaemonClient } from '../../../DaemonClient';
import {
  WEB_DEFAULT_PORT,
  WEB_EXPOSE_HOST,
  WEB_LOOPBACK_HOST,
  type WebTerminalInfo,
} from '../../../../shared/web';
import type { TailscaleExec } from '../../../../cli/tailscale';

const handlers = (electron as unknown as {
  __handlers: Map<string, (...a: unknown[]) => unknown>;
}).__handlers;

function getHandler(channel: string): (...args: unknown[]) => unknown {
  const fn = handlers.get(channel);
  if (!fn) throw new Error(`no handler for ${channel}`);
  return fn;
}

const fakeEvent = {} as Electron.IpcMainInvokeEvent;

let rpc: ReturnType<typeof vi.fn>;

/**
 * A tailscale that is not installed.
 *
 * Every install below injects one. Without it the tailnet path shells out for
 * real, and a test run on a machine with tailscale logged in registers an
 * actual `tailscale serve` — which then points at a port no test ever listens
 * on. That is a 502 on the developer's own tailnet, left behind by a unit test.
 */
const execAbsent: TailscaleExec = async () => {
  const err = new Error('spawn tailscale ENOENT') as Error & { code?: string };
  err.code = 'ENOENT';
  throw err;
};

/** Install with a connected fake daemon whose `rpc` echoes the WebInfo. */
function installConnected(result: Record<string, unknown>, exec: TailscaleExec = execAbsent): void {
  rpc = vi.fn(async () => result);
  const dc = { rpc, isConnected: true } as unknown as DaemonClient;
  registerWebHandlers(() => dc, exec);
}

beforeEach(() => {
  handlers.clear();
});

describe('web.handler — forwarding', () => {
  it('status forwards daemon.web.status and returns the WebInfo', async () => {
    installConnected({ running: true, port: 7681, host: WEB_LOOPBACK_HOST });
    const res = (await getHandler(IPC.WEB_STATUS)(fakeEvent)) as { running: boolean; port: number };
    expect(rpc).toHaveBeenCalledWith('daemon.web.status', {});
    expect(res).toEqual({ running: true, port: 7681, host: WEB_LOOPBACK_HOST });
  });

  it('start defaults to read-only + loopback', async () => {
    installConnected({ running: true });
    await getHandler(IPC.WEB_START)(fakeEvent, {});
    expect(rpc).toHaveBeenCalledWith('daemon.web.start', {
      port: WEB_DEFAULT_PORT,
      host: WEB_LOOPBACK_HOST,
      allowInput: false,
      allowedHosts: [],
      tailscale: false,
      inheritUnsetGrants: true,
    });
  });

  it('start maps expose → 0.0.0.0 and allowInput through', async () => {
    installConnected({ running: true });
    await getHandler(IPC.WEB_START)(fakeEvent, { allowInput: true, expose: true });
    expect(rpc).toHaveBeenCalledWith('daemon.web.start', {
      port: WEB_DEFAULT_PORT,
      host: WEB_EXPOSE_HOST,
      allowInput: true,
      allowedHosts: [],
      tailscale: false,
      inheritUnsetGrants: true,
    });
  });

  it('start tolerates a null payload (safe defaults, never rejects)', async () => {
    installConnected({ running: true });
    await getHandler(IPC.WEB_START)(fakeEvent, null);
    expect(rpc).toHaveBeenCalledWith('daemon.web.start', {
      port: WEB_DEFAULT_PORT,
      host: WEB_LOOPBACK_HOST,
      allowInput: false,
      allowedHosts: [],
      tailscale: false,
      inheritUnsetGrants: true,
    });
  });

  it('start forwards every phone grant the popover decided', async () => {
    installConnected({ running: true });
    await getHandler(IPC.WEB_START)(fakeEvent, {
      allowTranscript: true,
      allowUpload: false,
      allowDangerousLaunch: true,
    });
    const params = rpc.mock.calls.find((c) => c[0] === 'daemon.web.start')?.[1] as Record<string, unknown>;
    expect(params).toMatchObject({
      allowTranscript: true,
      allowUpload: false,
      allowDangerousLaunch: true,
      inheritUnsetGrants: true,
    });
  });

  it('start leaves a grant the renderer did not send for the daemon to inherit', async () => {
    installConnected({ running: true });
    await getHandler(IPC.WEB_START)(fakeEvent, { allowInput: true });
    const params = rpc.mock.calls.find((c) => c[0] === 'daemon.web.start')?.[1] as Record<string, unknown>;
    // Absent, not false: an explicit false would reset a grant the operator
    // set through `wmux web --allow-transcript` / `--allow-upload`.
    expect(params).not.toHaveProperty('allowTranscript');
    expect(params).not.toHaveProperty('allowUpload');
    expect(params).not.toHaveProperty('allowDangerousLaunch');
    expect(params['inheritUnsetGrants']).toBe(true);
  });

  describe('the port (Use port N)', () => {
    function installPorts(status: WebTerminalInfo, start: (params: Record<string, unknown>) => WebTerminalInfo | Error): void {
      rpc = vi.fn(async (method: string, params: Record<string, unknown>) => {
        if (method === 'daemon.web.status') return status;
        const r = start(params);
        if (r instanceof Error) throw r;
        return r;
      });
      const dc = { rpc, isConnected: true } as unknown as DaemonClient;
      registerWebHandlers(() => dc, execAbsent);
    }

    it('a chosen port is started on and remembered', async () => {
      installPorts({ running: false, preferredPort: 7681 }, () => ({ running: true }));
      await getHandler(IPC.WEB_START)(fakeEvent, { port: 7690 });
      const params = rpc.mock.calls.find((c) => c[0] === 'daemon.web.start')?.[1] as Record<string, unknown>;
      expect(params).toMatchObject({ port: 7690, rememberPort: true });
    });

    it('without one, the remembered port is used and not re-saved', async () => {
      installPorts({ running: false, preferredPort: 7690 }, () => ({ running: true }));
      await getHandler(IPC.WEB_START)(fakeEvent, {});
      const params = rpc.mock.calls.find((c) => c[0] === 'daemon.web.start')?.[1] as Record<string, unknown>;
      expect(params['port']).toBe(7690);
      expect(params).not.toHaveProperty('rememberPort');
    });

    it('an out-of-range port is ignored', async () => {
      installPorts({ running: false }, () => ({ running: true }));
      await getHandler(IPC.WEB_START)(fakeEvent, { port: 80 });
      const params = rpc.mock.calls.find((c) => c[0] === 'daemon.web.start')?.[1] as Record<string, unknown>;
      expect(params['port']).toBe(WEB_DEFAULT_PORT);
      expect(params).not.toHaveProperty('rememberPort');
    });

    it('a failed bind comes back with the code and port the daemon kept', async () => {
      const listenError = { code: 'EADDRINUSE', port: 7681, host: WEB_LOOPBACK_HOST };
      installPorts({ running: false, preferredPort: 7681, listenError }, () => new Error('listen EADDRINUSE: address already in use 127.0.0.1:7681'));
      const res = (await getHandler(IPC.WEB_START)(fakeEvent, {})) as WebTerminalInfo;
      expect(res).toMatchObject({ running: false, listenError });
      expect(res.error).toContain('EADDRINUSE');
    });
  });

  describe('setGrants (apply while running)', () => {
    /** A daemon that answers status with `status` and echoes starts back as running. */
    function installRouted(status: WebTerminalInfo): void {
      rpc = vi.fn(async (method: string, params: Record<string, unknown>) =>
        method === 'daemon.web.status' ? status : { ...status, ...params, running: true },
      );
      const dc = { rpc, isConnected: true } as unknown as DaemonClient;
      registerWebHandlers(() => dc, execAbsent);
    }

    it('restarts in place with the running shape and only the changed grant', async () => {
      installRouted({
        running: true,
        port: 8123,
        host: '127.0.0.1',
        allowInput: true,
        allowUpload: false,
        allowTranscript: false,
        allowDangerousLaunch: true,
        allowedHosts: ['box.example.ts.net'],
        tailscale: true,
      });
      const res = (await getHandler(IPC.WEB_SET_GRANTS)(fakeEvent, { allowTranscript: true })) as WebTerminalInfo;
      expect(rpc).toHaveBeenCalledWith('daemon.web.start', {
        port: 8123,
        host: '127.0.0.1',
        allowedHosts: ['box.example.ts.net'],
        tailscale: true,
        allowInput: true,
        allowTranscript: true,
        inheritUnsetGrants: true,
        // A stop that lands between the status read and this start must win.
        onlyIfRunning: true,
      });
      expect(res.running).toBe(true);
      expect(res.allowDangerousLaunch).toBe(true);
    });

    it('keeps proxy sign-in across an in-place grant change', async () => {
      installRouted({
        running: true,
        port: 7681,
        host: '0.0.0.0',
        allowInput: true,
        allowedHosts: ['alice.example.com'],
        tailscale: false,
        trustedProxy: { header: 'x-auth-request-email', user: 'alice@example.com', from: ['172.30.1.2'], refusals: {} },
      });
      await getHandler(IPC.WEB_SET_GRANTS)(fakeEvent, { allowTranscript: true });
      expect(rpc).toHaveBeenCalledWith('daemon.web.start', expect.objectContaining({
        trustedProxy: { header: 'x-auth-request-email', user: 'alice@example.com', from: ['172.30.1.2'] },
      }));
    });

    it('does not start a stopped server', async () => {
      installRouted({ running: false });
      const res = (await getHandler(IPC.WEB_SET_GRANTS)(fakeEvent, { allowUpload: true })) as WebTerminalInfo;
      expect(rpc).not.toHaveBeenCalledWith('daemon.web.start', expect.anything());
      expect(res.running).toBe(false);
    });

    it('ignores non-boolean grants instead of reading them as a decision', async () => {
      installRouted({ running: true, port: 7681, host: '127.0.0.1', allowInput: false, allowedHosts: [], tailscale: false });
      await getHandler(IPC.WEB_SET_GRANTS)(fakeEvent, { allowTranscript: 'on', allowUpload: 1 });
      expect(rpc).not.toHaveBeenCalledWith('daemon.web.start', expect.anything());
    });
  });

  describe('front verification', () => {
    /** A tailscale whose serve slot is empty, counting how often it is asked. */
    function absentFront() {
      let probes = 0;
      const exec: TailscaleExec = async (_cmd, args) => {
        if (args[0] === 'serve' && args[1] === 'status') {
          probes += 1;
          return { stdout: '{}', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      };
      return { exec, probes: () => probes };
    }

    const runningOnTailnet = {
      running: true,
      port: 7681,
      tailscale: true,
      urls: ['https://box.tail1234.ts.net/?token=t', 'http://127.0.0.1:7681/?token=t'],
      allowedHosts: ['box.tail1234.ts.net'],
      pairCode: 'ABCD2345',
    };

    it('★ a vanished front stops the https address being advertised', async () => {
      const { exec } = absentFront();
      installConnected(runningOnTailnet, exec);

      const res = (await getHandler(IPC.WEB_STATUS)(fakeEvent, {
        verifyFront: true,
      })) as WebTerminalInfo;

      // The daemon replays a persisted allowedHosts across a restart and cannot
      // tell the serve behind it is gone. Left alone the popover would render a
      // QR for an address that answers nothing, and the phone would take the
      // blame for a desktop-side problem.
      expect(res.urls).toEqual(['http://127.0.0.1:7681/?token=t']);
      expect(res.allowedHosts).toEqual([]);
      expect(res.pairRefusal?.reason).toBe('no-front');
    });

    it('★ the 10s poll never spawns tailscale, but still shows what was found', async () => {
      const { exec, probes } = absentFront();
      installConnected(runningOnTailnet, exec);

      await getHandler(IPC.WEB_STATUS)(fakeEvent, { verifyFront: true });
      expect(probes()).toBe(1);

      // Three polls, as the open popover would issue them.
      const poll1 = (await getHandler(IPC.WEB_STATUS)(fakeEvent, {})) as WebTerminalInfo;
      await getHandler(IPC.WEB_STATUS)(fakeEvent, {});
      const poll3 = (await getHandler(IPC.WEB_STATUS)(fakeEvent, {})) as WebTerminalInfo;

      // Still one probe: checking per poll would spawn tailscale six times a
      // minute for a fact that only changes when a human does something.
      expect(probes()).toBe(1);
      // …and the answer persists, so the operator is not shown a dead address
      // again just because the cheap path ran.
      expect(poll1.pairRefusal?.reason).toBe('no-front');
      expect(poll3.urls).toEqual(['http://127.0.0.1:7681/?token=t']);
    });

    it('leaves a live front completely alone', async () => {
      const exec: TailscaleExec = async (_cmd, args) => {
        if (args[0] === 'serve' && args[1] === 'status') {
          return {
            stdout: JSON.stringify({
              TCP: { '443': { HTTPS: true } },
              Web: {
                'box.tail1234.ts.net:443': {
                  Handlers: { '/': { Proxy: 'http://127.0.0.1:7681' } },
                },
              },
            }),
            stderr: '',
          };
        }
        return { stdout: '', stderr: '' };
      };
      installConnected(runningOnTailnet, exec);

      const res = (await getHandler(IPC.WEB_STATUS)(fakeEvent, {
        verifyFront: true,
      })) as WebTerminalInfo;
      expect(res.urls).toEqual(runningOnTailnet.urls);
      expect(res.pairRefusal).toBeUndefined();
    });

    it('★ "cannot ask tailscale" is not reported as "the front is broken"', async () => {
      const exec: TailscaleExec = async () => {
        throw new Error('tailscaled is busy');
      };
      installConnected(runningOnTailnet, exec);

      const res = (await getHandler(IPC.WEB_STATUS)(fakeEvent, {
        verifyFront: true,
      })) as WebTerminalInfo;

      // A briefly unavailable tailscaled must not tell the operator their setup
      // fell apart. Unknown leaves the advertised address exactly as it was.
      expect(res.urls).toEqual(runningOnTailnet.urls);
      expect(res.pairRefusal).toBeUndefined();
    });

    it('does not probe a server that advertises no front at all', async () => {
      const { exec, probes } = absentFront();
      installConnected({ running: true, port: 7681, allowedHosts: [], tailscale: false }, exec);
      await getHandler(IPC.WEB_STATUS)(fakeEvent, { verifyFront: true });
      expect(probes()).toBe(0);
    });

    it('does not mistake a native TLS certificate name for a Tailscale front', async () => {
      const { exec, probes } = absentFront();
      const nativeTls = {
        running: true,
        port: 7681,
        tls: true,
        tailscale: false,
        urls: ['https://box.example.test:7681/?token=t'],
        allowedHosts: ['box.example.test'],
        pairCode: 'ABCD2345',
      };
      installConnected(nativeTls, exec);

      const res = (await getHandler(IPC.WEB_STATUS)(fakeEvent, {
        verifyFront: true,
      })) as WebTerminalInfo;

      expect(probes()).toBe(0);
      expect(res.urls).toEqual(nativeTls.urls);
      expect(res.allowedHosts).toEqual(nativeTls.allowedHosts);
      expect(res.pairRefusal).toBeUndefined();
    });

    it('★ REGRESSION: a front from before the tailscale flag existed is still checked', async () => {
      // Found by dogfooding, not by this suite. A web-state.json written before
      // the `tailscale` field existed replays its allowedHosts and parses as
      // `tailscale: false`, and the CLI's `--allow-host` path never sets the
      // flag either. Both still put https://<name>/ first in `urls`.
      //
      // Gating the probe on the FLAG therefore left the dead address on screen
      // — confirmed against a real tailnet, where the advertised URL answered
      // nothing. The honest question is "are we advertising a front?", which is
      // what allowedHosts says.
      const { exec, probes } = absentFront();
      installConnected(
        {
          running: true,
          port: 7681,
          tailscale: false,
          urls: ['https://box.tail1234.ts.net/?token=t', 'http://127.0.0.1:7681/?token=t'],
          allowedHosts: ['box.tail1234.ts.net'],
          pairCode: 'ABCD2345',
        },
        exec,
      );

      const res = (await getHandler(IPC.WEB_STATUS)(fakeEvent, {
        verifyFront: true,
      })) as WebTerminalInfo;

      expect(probes()).toBe(1);
      expect(res.urls).toEqual(['http://127.0.0.1:7681/?token=t']);
      expect(res.pairRefusal?.reason).toBe('no-front');
    });

    it('a bind-level refusal outranks the front probe', async () => {
      const { exec } = absentFront();
      installConnected(
        {
          ...runningOnTailnet,
          pairCode: undefined,
          pairRefusal: { reason: 'insecure-transport', detail: 'plaintext bind' },
        },
        exec,
      );
      const res = (await getHandler(IPC.WEB_STATUS)(fakeEvent, {
        verifyFront: true,
      })) as WebTerminalInfo;
      // The bind is a harder fact than a tailscale probe, and it is the one
      // that actually blocks minting.
      expect(res.pairRefusal?.reason).toBe('insecure-transport');
    });
  });

  it('★ a tailnet start that cannot register a front starts NOTHING', async () => {
    installConnected({ running: true });
    const res = (await getHandler(IPC.WEB_START)(fakeEvent, { tailscale: true })) as {
      running: boolean;
      transportError?: { reason: string; lines: string[] };
    };

    // Reported, not thrown — the popover renders a reason like every other
    // failure on this surface.
    expect(res.running).toBe(false);
    expect(res.transportError?.reason).toBe('not-installed');
    expect(res.transportError?.lines.length).toBeGreaterThan(0);
    // And nothing was started: a server without its front is reachable only on
    // loopback, which is not what the operator asked for.
    expect(rpc).not.toHaveBeenCalledWith('daemon.web.start', expect.anything());
  });

  it('★ tailnet and expose are alternatives — tailnet wins, the wildcard bind is dropped', async () => {
    // A caller that sets both is confused. Picking `expose` would put a
    // terminal on every interface for someone who asked for HTTPS.
    let sawBinding = '';
    const execOk: TailscaleExec = async (_cmd, args) => {
      if (args[0] === 'status') {
        return {
          stdout: JSON.stringify({
            BackendState: 'Running',
            Self: { HostName: 'Box', DNSName: 'box.tail1234.ts.net.' },
            CurrentTailnet: { MagicDNSEnabled: true },
          }),
          stderr: '',
        };
      }
      if (args[0] === 'serve' && args[1] === 'status') return { stdout: '{}', stderr: '' };
      sawBinding = args.join(' ');
      return { stdout: '', stderr: '' };
    };
    installConnected({ running: true }, execOk);

    await getHandler(IPC.WEB_START)(fakeEvent, { tailscale: true, expose: true });

    expect(rpc).toHaveBeenCalledWith('daemon.web.start', {
      port: WEB_DEFAULT_PORT,
      // Loopback, NOT 0.0.0.0 — `tailscale serve` proxies loopback, and the
      // wildcard bind would be a second, weaker way in that nobody asked for.
      host: WEB_LOOPBACK_HOST,
      allowInput: false,
      allowedHosts: ['box.tail1234.ts.net'],
      tailscale: true,
      inheritUnsetGrants: true,
    });
    expect(sawBinding).toContain('serve');
  });

  it('stop forwards daemon.web.stop', async () => {
    installConnected({ running: false });
    const res = (await getHandler(IPC.WEB_STOP)(fakeEvent)) as { running: boolean };
    expect(rpc).toHaveBeenCalledWith('daemon.web.stop', {});
    expect(res.running).toBe(false);
  });

  it('keeps the durable-stop error visible but removes a front once status confirms live is off', async () => {
    const tailscaleCalls: string[] = [];
    const exec: TailscaleExec = async (_cmd, args) => {
      tailscaleCalls.push(args.join(' '));
      if (args[0] === 'serve' && args[1] === 'status') {
        return {
          stdout: JSON.stringify({
            TCP: { '443': { HTTPS: true } },
            Web: {
              'box.tail1234.ts.net:443': {
                Handlers: { '/': { Proxy: 'http://127.0.0.1:7681' } },
              },
            },
          }),
          stderr: '',
        };
      }
      return { stdout: '', stderr: '' };
    };
    let statusReads = 0;
    rpc = vi.fn(async (method: string) => {
      if (method === 'daemon.web.status') {
        statusReads += 1;
        return statusReads === 1
          ? { running: true, port: 7681 }
          : { running: false };
      }
      if (method === 'daemon.web.stop') {
        throw new Error(
          'The web server is stopped now, but persisted state could not be revoked',
        );
      }
      throw new Error(`unexpected method: ${method}`);
    });
    const dc = { rpc, isConnected: true } as unknown as DaemonClient;
    registerWebHandlers(() => dc, exec);

    const res = (await getHandler(IPC.WEB_STOP)(fakeEvent)) as WebTerminalInfo;

    expect(res.running).toBe(false);
    expect(res.error).toContain('persisted state could not be revoked');
    expect(statusReads).toBe(2);
    expect(tailscaleCalls).toContain('serve --https=443 off');
  });

  it('keeps the toggle and front on when fresh status says the live stop failed', async () => {
    const tailscaleCalls: string[] = [];
    const exec: TailscaleExec = async (_cmd, args) => {
      tailscaleCalls.push(args.join(' '));
      return { stdout: '', stderr: '' };
    };
    rpc = vi.fn(async (method: string) => {
      if (method === 'daemon.web.status') return { running: true, port: 7681 };
      if (method === 'daemon.web.stop') {
        throw new Error('The web server could not be stopped now');
      }
      throw new Error(`unexpected method: ${method}`);
    });
    const dc = { rpc, isConnected: true } as unknown as DaemonClient;
    registerWebHandlers(() => dc, exec);

    const res = (await getHandler(IPC.WEB_STOP)(fakeEvent)) as WebTerminalInfo;

    expect(res.running).toBe(true);
    expect(res.port).toBe(7681);
    expect(res.error).toContain('could not be stopped now');
    expect(tailscaleCalls).toEqual([]);
  });
});

describe('web.handler — graceful degradation', () => {
  it('resolves running:false + error when there is no daemon client', async () => {
    registerWebHandlers(() => null);
    const res = (await getHandler(IPC.WEB_STATUS)(fakeEvent)) as { running: boolean; error?: string };
    expect(res.running).toBe(false);
    expect(res.error).toBeTruthy();
  });

  it('resolves running:false + error when the daemon pipe is disconnected', async () => {
    const dc = { rpc: vi.fn(), isConnected: false } as unknown as DaemonClient;
    registerWebHandlers(() => dc);
    const res = (await getHandler(IPC.WEB_START)(fakeEvent, {})) as { running: boolean; error?: string };
    expect(res.running).toBe(false);
    expect(res.error).toBeTruthy();
    // Never even attempts the RPC on a disconnected pipe.
    expect((dc.rpc as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });

  it('resolves running:false + error when the RPC throws', async () => {
    const throwing = vi.fn(async () => {
      throw new Error('RPC timeout: daemon.web.status');
    });
    const dc = { rpc: throwing, isConnected: true } as unknown as DaemonClient;
    registerWebHandlers(() => dc);
    const res = (await getHandler(IPC.WEB_STATUS)(fakeEvent)) as { running: boolean; error?: string };
    expect(res.running).toBe(false);
    expect(res.error).toContain('RPC timeout');
  });
});

/**
 * The roster surface. Two properties matter beyond plain forwarding:
 * `deviceList` answers from the STORE (so a stopped server still has a roster),
 * and `deviceRevoke` must never report success it cannot stand behind — a
 * credential believed revoked but still on disk is the whole hazard.
 */
describe('web.handler — device roster', () => {
  it('deviceList forwards daemon.web.deviceList and unwraps the roster', async () => {
    const roster = [{ deviceId: 'd1', name: 'iPhone', createdAt: 1, lastSeenAt: 2, allowInput: true }];
    installConnected({ devices: roster });
    const res = (await getHandler(IPC.WEB_DEVICE_LIST)(fakeEvent)) as { devices: unknown[] };
    expect(rpc).toHaveBeenCalledWith('daemon.web.deviceList', {});
    // An older daemon sends neither kind nor activity: the roster is still
    // complete, reading as an unknown, idle device.
    expect(res.devices).toEqual([{ ...roster[0], kind: 'unknown', activeNow: false }]);
  });

  it('deviceList carries an allowlisted kind and the daemon activity verdict', async () => {
    installConnected({
      devices: [
        { deviceId: 'd1', name: 'Laptop', createdAt: 1, lastSeenAt: 2, allowInput: true, kind: 'computer', activeNow: true },
        { deviceId: 'd2', name: 'Odd', createdAt: 1, lastSeenAt: 2, allowInput: true, kind: 'toaster', activeNow: 'yes' },
      ],
    });
    const res = (await getHandler(IPC.WEB_DEVICE_LIST)(fakeEvent)) as {
      devices: { kind: string; activeNow: boolean }[];
      error?: string;
    };
    expect(res.error).toBeUndefined();
    expect(res.devices.map((d) => [d.kind, d.activeNow])).toEqual([
      ['computer', true],
      ['unknown', false],
    ]);
  });

  it('deviceList carries a grant nobody set, and only as exactly true', async () => {
    installConnected({
      devices: [
        { deviceId: 'd1', name: 'Old phone', createdAt: 1, lastSeenAt: 2, allowInput: true, inputGrantImplicit: true },
        { deviceId: 'd2', name: 'Phone', createdAt: 1, lastSeenAt: 2, allowInput: true, inputGrantImplicit: 'yes' },
        { deviceId: 'd3', name: 'Tablet', createdAt: 1, lastSeenAt: 2, allowInput: true },
      ],
    });
    const res = (await getHandler(IPC.WEB_DEVICE_LIST)(fakeEvent)) as { devices: { inputGrantImplicit?: true }[] };
    expect(res.devices.map((d) => d.inputGrantImplicit)).toEqual([true, undefined, undefined]);
    expect('inputGrantImplicit' in res.devices[1]).toBe(false);
  });

  it('deviceList carries the end of an unused device, before and after, and drops a malformed one', async () => {
    installConnected({
      devices: [
        { deviceId: 'd1', name: 'Near', createdAt: 1, lastSeenAt: 2, allowInput: true, unused: { days: 78, daysLeft: 12 } },
        { deviceId: 'd2', name: 'Ended', createdAt: 1, lastSeenAt: 2, allowInput: true, revokedAt: 3, endedBy: 'unused' },
        { deviceId: 'd3', name: 'Odd', createdAt: 1, lastSeenAt: 2, allowInput: true, unused: { days: '78' }, endedBy: 'x' },
      ],
    });
    const res = (await getHandler(IPC.WEB_DEVICE_LIST)(fakeEvent)) as { devices: Array<{ unused?: unknown; endedBy?: string }> };
    expect(res.devices.map((d) => [d.unused, d.endedBy])).toEqual([
      [{ days: 78, daysLeft: 12 }, undefined],
      [undefined, 'unused'],
      [undefined, undefined],
    ]);
  });

  it('deviceList carries the panes each device is viewing, and leaves the field absent for an older daemon', async () => {
    installConnected({
      devices: [
        { deviceId: 'd1', name: 'Phone', createdAt: 1, lastSeenAt: 2, allowInput: true, viewingSessions: ['pty-1', 7, ''] },
        { deviceId: 'd2', name: 'Idle', createdAt: 1, lastSeenAt: 2, allowInput: true, viewingSessions: [] },
        { deviceId: 'd3', name: 'Old', createdAt: 1, lastSeenAt: 2, allowInput: true },
      ],
    });
    const res = (await getHandler(IPC.WEB_DEVICE_LIST)(fakeEvent)) as { devices: { viewingSessions?: string[] }[] };
    expect(res.devices.map((d) => d.viewingSessions)).toEqual([['pty-1'], [], undefined]);
    expect('viewingSessions' in res.devices[2]).toBe(false);
  });

  it('pairStart forwards the card only when the renderer states it, and pairCancel reaches the daemon', async () => {
    installConnected({ ok: true, running: true });
    await getHandler(IPC.WEB_PAIR_START)(fakeEvent, { name: 'Computer', allowInput: false, flow: 'computer' });
    expect(rpc).toHaveBeenCalledWith('daemon.web.pairStart', { name: 'Computer', allowInput: false, flow: 'computer' });
    rpc.mockClear();
    await getHandler(IPC.WEB_PAIR_START)(fakeEvent, { name: 'Phone', flow: 'tablet' });
    expect(rpc).toHaveBeenCalledWith('daemon.web.pairStart', { name: 'Phone' });
    rpc.mockClear();
    await getHandler(IPC.WEB_PAIR_CANCEL)(fakeEvent);
    expect(rpc).toHaveBeenCalledWith('daemon.web.pairCancel', {});
  });

  it('never writes a pairing code to the main-process log, even when pairing fails', async () => {
    const code = 'K7QX2MNP';
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    );
    try {
      rpc = vi.fn(async (method: string) => {
        if (method === 'daemon.web.pairStart') throw new Error('boom');
        return { running: true, pairCode: code, pendingDeviceName: 'Computer', pendingPairFlow: 'computer' };
      });
      registerWebHandlers(() => ({ rpc, isConnected: true }) as unknown as DaemonClient, execAbsent);
      await getHandler(IPC.WEB_PAIR_START)(fakeEvent, { name: 'Computer', flow: 'computer' });
      await getHandler(IPC.WEB_STATUS)(fakeEvent);
      await getHandler(IPC.WEB_PAIR_CANCEL)(fakeEvent);
      const written = spies.flatMap((s) => s.mock.calls.map((c) => c.map(String).join(' '))).join('\n');
      expect(written).not.toContain(code);
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });

  // A daemon too old to send the grant predates per-device grants entirely,
  // which means every device on it has been typing under the server flag.
  // Defaulting those to read-only would draw a screen full of false badges.
  it('deviceList grandfathers a grantless record from an older daemon to allowed', async () => {
    installConnected({ devices: [{ deviceId: 'd1', name: 'iPhone', createdAt: 1, lastSeenAt: 2 }] });
    const res = (await getHandler(IPC.WEB_DEVICE_LIST)(fakeEvent)) as { devices: { allowInput: boolean }[] };
    expect(res.devices[0]!.allowInput).toBe(true);
  });

  it('deviceSetInput forwards an explicit grant and returns the daemon verdict', async () => {
    installConnected({ ok: true });
    const res = (await getHandler(IPC.WEB_DEVICE_SET_INPUT)(fakeEvent, {
      deviceId: 'd1',
      allowInput: false,
    })) as { ok: boolean };
    expect(rpc).toHaveBeenCalledWith('daemon.web.deviceSetInput', { deviceId: 'd1', allowInput: false });
    expect(res.ok).toBe(true);
  });

  // Never coerce: a missing grant must not be read as "take it away" or "hand
  // it over" — both are decisions the caller did not make.
  it('deviceSetInput refuses a non-boolean grant without touching the daemon', async () => {
    installConnected({ ok: true });
    const res = (await getHandler(IPC.WEB_DEVICE_SET_INPUT)(fakeEvent, { deviceId: 'd1' })) as {
      ok: boolean;
      reason?: string;
    };
    expect(res).toEqual({ ok: false, reason: 'not-found' });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('deviceSetInput reports unknown when the RPC throws', async () => {
    const throwing = vi.fn(async () => { throw new Error('pipe closed'); });
    const dc = { rpc: throwing, isConnected: true } as unknown as DaemonClient;
    registerWebHandlers(() => dc, execAbsent);
    const res = (await getHandler(IPC.WEB_DEVICE_SET_INPUT)(fakeEvent, {
      deviceId: 'd1',
      allowInput: true,
    })) as { ok: boolean; reason?: string };
    expect(res).toEqual({ ok: false, reason: 'unknown' });
  });

  it('deviceList reports an empty roster plus an error when the daemon is down', async () => {
    const dc = { rpc: vi.fn(), isConnected: false } as unknown as DaemonClient;
    registerWebHandlers(() => dc, execAbsent);
    const res = (await getHandler(IPC.WEB_DEVICE_LIST)(fakeEvent)) as { devices: unknown[]; error?: string };
    expect(res.devices).toEqual([]);
    // A REASON CODE, not an English sentence — the renderer translates it.
    expect(res.error).toBe('unavailable');
    expect((dc.rpc as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });

  it('deviceList does not pass off a malformed reply as a roster', async () => {
    installConnected({ devices: 'not-an-array' });
    const res = (await getHandler(IPC.WEB_DEVICE_LIST)(fakeEvent)) as { devices: unknown[]; error?: string };
    expect(res.devices).toEqual([]);
    expect(res.error).toBe('malformed');
  });

  it('deviceRevoke forwards the id and returns the daemon verdict', async () => {
    installConnected({ ok: true });
    const res = (await getHandler(IPC.WEB_DEVICE_REVOKE)(fakeEvent, { deviceId: 'd1' })) as { ok: boolean };
    expect(rpc).toHaveBeenCalledWith('daemon.web.deviceRevoke', { deviceId: 'd1' });
    expect(res.ok).toBe(true);
  });

  it('deviceRevoke passes a persist-failed verdict through rather than flattening it', async () => {
    installConnected({ ok: false, reason: 'persist-failed', closed: 2 });
    const res = (await getHandler(IPC.WEB_DEVICE_REVOKE)(fakeEvent, { deviceId: 'd1' })) as {
      ok: boolean;
      reason?: string;
      closed?: number;
    };
    // `closed` rides along: it is the only evidence of whether the device is
    // off the air right now, which the copy depends on.
    expect(res).toEqual({ ok: false, reason: 'persist-failed', closed: 2 });
  });

  // The one that matters. A timeout / cut pipe / unknown method means the
  // daemon may never have run the revoke, so nothing was necessarily blocked
  // and no stream was necessarily cut. Reporting persist-failed here would let
  // the UI tell the operator their connections were severed when the request
  // never left the machine.
  it('deviceRevoke reports unknown — not persist-failed — when the RPC throws', async () => {
    const throwing = vi.fn(async () => { throw new Error('pipe closed mid-write'); });
    const dc = { rpc: throwing, isConnected: true } as unknown as DaemonClient;
    registerWebHandlers(() => dc, execAbsent);
    const res = (await getHandler(IPC.WEB_DEVICE_REVOKE)(fakeEvent, { deviceId: 'd1' })) as {
      ok: boolean;
      reason?: string;
    };
    expect(res).toEqual({ ok: false, reason: 'unknown' });
  });

  it('deviceRevoke reports unknown on a malformed reply', async () => {
    installConnected({ nonsense: true });
    const res = (await getHandler(IPC.WEB_DEVICE_REVOKE)(fakeEvent, { deviceId: 'd1' })) as {
      ok: boolean;
      reason?: string;
    };
    expect(res).toEqual({ ok: false, reason: 'unknown' });
  });

  // `WebDeviceSummary` mirrors the daemon's shape instead of importing it, so
  // nothing makes the two move together. A non-number revokedAt that merely
  // passed `!== undefined` would paint a LIVE device as a tombstone and take
  // its revoke button away — locking the operator out of the one device they
  // came here for.
  it('deviceList narrows revokedAt to a number', async () => {
    installConnected({
      devices: [
        { deviceId: 'good', name: 'iPhone', createdAt: 1, lastSeenAt: 2 },
        { deviceId: 'null-revoked', name: 'Mac', createdAt: 1, lastSeenAt: 2, revokedAt: null },
      ],
    });
    const res = (await getHandler(IPC.WEB_DEVICE_LIST)(fakeEvent)) as {
      devices: { deviceId: string; revokedAt?: number }[];
    };
    expect(res.devices.map((d) => d.deviceId)).toEqual(['good', 'null-revoked']);
    // The null did NOT survive as a truthy tombstone marker.
    expect(res.devices[1]!.revokedAt).toBeUndefined();
  });

  // ALL or nothing. Showing the parseable ones would present a partial roster
  // as the complete one, and the record hidden that way is a live device the
  // operator then cannot revoke.
  it('deviceList fails the whole read when ANY record is unparseable', async () => {
    installConnected({
      devices: [
        { deviceId: 'good', name: 'iPhone', createdAt: 1, lastSeenAt: 2 },
        { deviceId: 'no-times', name: 'Broken' },
      ],
    });
    const res = (await getHandler(IPC.WEB_DEVICE_LIST)(fakeEvent)) as { devices: unknown[]; error?: string };
    expect(res.devices).toEqual([]);
    expect(res.error).toBe('malformed');
  });

  // The absent/explicit distinction has to survive this hop, or the daemon's
  // server-flag default is unreachable and every omitting caller mutes its
  // device.
  it('pairStart forwards allowInput only when the renderer states it', async () => {
    installConnected({ ok: true, running: true });
    await getHandler(IPC.WEB_PAIR_START)(fakeEvent, { name: 'iPhone' });
    expect(rpc).toHaveBeenCalledWith('daemon.web.pairStart', { name: 'iPhone' });

    rpc.mockClear();
    await getHandler(IPC.WEB_PAIR_START)(fakeEvent, { name: 'iPhone', allowInput: false });
    expect(rpc).toHaveBeenCalledWith('daemon.web.pairStart', { name: 'iPhone', allowInput: false });
  });

  it('deviceRevoke refuses a blank id without touching the daemon', async () => {
    installConnected({ ok: true });
    const res = (await getHandler(IPC.WEB_DEVICE_REVOKE)(fakeEvent, {})) as { ok: boolean; reason?: string };
    expect(res).toEqual({ ok: false, reason: 'not-found' });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('deviceRevoke says nothing was attempted when the daemon is down', async () => {
    const dc = { rpc: vi.fn(), isConnected: false } as unknown as DaemonClient;
    registerWebHandlers(() => dc, execAbsent);
    const res = (await getHandler(IPC.WEB_DEVICE_REVOKE)(fakeEvent, { deviceId: 'd1' })) as {
      ok: boolean;
      reason?: string;
    };
    expect(res).toEqual({ ok: false, reason: 'unavailable' });
    expect((dc.rpc as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });
});
