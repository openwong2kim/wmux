import { ipcMain, shell } from 'electron';
import { execFile, spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import { IPC } from '../../../shared/constants';
import { wrapHandler } from '../wrapHandler';
import type { DaemonClient } from '../../DaemonClient';
import {
  WEB_DEFAULT_PORT,
  normalizeDeviceKind,
  type WebDeviceListError,
  type WebDeviceRevokeResult,
  type WebDeviceSetInputResult,
  type WebDeviceSummary,
  type WebDiagnosis,
  type WebGrantArgs,
  type WebStartArgs,
  type WebTerminalInfo,
  type WebTailscaleOpenResult,
  type WebTailscaleOpenTarget,
} from '../../../shared/web';
import { getExecEnv } from '../../../shared/execEnv';
// The tailscale sequence is shared with `wmux web --tailscale` rather than
// reimplemented here: the steps a second copy drops are the rollbacks, and
// those only run on failure paths nobody exercises by hand.
import {
  TAILSCALE_DOWNLOAD_URL,
  checkTailscale,
  checkWebFront,
  describeTailscaleProblem,
  diagnoseTailscale,
  startWebTransport,
  stopWebTransport,
  tailscaleAppLaunch,
  type TailscaleChecklist,
  type TailscaleExec,
} from '../../../cli/tailscale';

/**
 * Ceiling on the whole readiness check. Each tailscale read carries its own
 * 15s exec timeout and there are two of them, which is far longer than a
 * wizard should sit on "Checking…".
 */
export const WEB_DIAGNOSE_TIMEOUT_MS = 10_000;

/**
 * Ceiling on the Remote page's Tailscale checklist. It is also what a
 * connection over the tailnet waits before it starts, so it is short: a
 * status read that takes longer is reported as unreadable, which never blocks
 * the connection.
 */
export const TAILSCALE_CHECK_TIMEOUT_MS = 5_000;

/** How the open action reaches the OS (a test seam; production uses Electron and child_process). */
export interface TailscaleOpener {
  openExternal: (url: string) => Promise<void>;
  /** Resolves true when the command started (and, for `open -a`, found the app). */
  launch: (cmd: string, args: string[]) => Promise<boolean>;
  exists: (file: string) => Promise<boolean>;
}

const defaultOpener: TailscaleOpener = {
  openExternal: (url) => shell.openExternal(url),
  launch: (cmd, args) =>
    new Promise<boolean>((resolve) => {
      if (cmd === 'open') {
        // `open -a` exits non-zero when no such app is installed.
        execFile(cmd, args, { env: getExecEnv(), timeout: 10_000 }, (err) => resolve(!err));
        return;
      }
      try {
        const child = spawn(cmd, args, { detached: true, stdio: 'ignore', env: getExecEnv() });
        child.once('error', () => resolve(false));
        child.once('spawn', () => {
          child.unref();
          resolve(true);
        });
      } catch {
        resolve(false);
      }
    }),
  exists: (file) => access(file).then(() => true, () => false),
};

/**
 * wmux web — titlebar toggle ↔ daemon control-plane IPC. Forwards the renderer's
 * status/start/stop to the daemon control pipe (DaemonClient), which owns the
 * WebTerminalServer. Mirrors lanlink.handler.ts / mcp.handler.ts.
 *
 * Two differences from lanlink.handler.ts, both deliberate:
 *
 *  1. It takes a live `getDaemonClient` getter and registers UNCONDITIONALLY
 *     (not gated on a DaemonClient snapshot). The web toggle is always present
 *     in the titlebar, so a click must ALWAYS resolve — never throw "No handler
 *     registered". When the control operation cannot complete, the handler
 *     resolves `{ running: false, error }` so the popover can render the actual
 *     failure instead of surfacing an exception toast.
 *
 *  2. Every method resolves a WebTerminalInfo (never rejects) for the same
 *     reason — a browser-terminal toggle is a low-stakes convenience surface,
 *     not a data-integrity path.
 *
 * The daemon.web.* RPCs return the WebInfo shape directly as the RPC result
 * (see cli/commands/web.ts, which reads `response.result as WebInfo`);
 * DaemonClient.rpc resolves that `result` for us.
 */
/**
 * The phone grants a renderer decided, and only as real booleans. Anything
 * else stays absent, so the daemon keeps the current value instead of reading
 * a malformed field as "turn it off" (or on).
 */
function pickGrants(args: WebGrantArgs): WebGrantArgs {
  const out: WebGrantArgs = {};
  for (const key of ['allowInput', 'allowTranscript', 'allowUpload', 'allowDangerousLaunch'] as const) {
    if (typeof args[key] === 'boolean') out[key] = args[key];
  }
  return out;
}

export function registerWebHandlers(
  getDaemonClient: () => DaemonClient | null,
  /**
   * Test seam for the tailscale shell-out.
   *
   * Not a nicety: without it a unit test that exercises the tailnet path
   * registers a REAL `tailscale serve` on the developer's machine. That
   * happened once during development — the suite left an HTTPS front pointing
   * at a port nothing was listening on, which is a 502 on the operator's
   * tailnet until someone runs a tailscale command by hand.
   */
  exec?: TailscaleExec,
  opener: TailscaleOpener = defaultOpener,
): () => void {
  const call = async (
    method: string,
    params: Record<string, unknown>,
  ): Promise<WebTerminalInfo> => {
    const dc = getDaemonClient();
    if (!dc || !dc.isConnected) {
      return {
        running: false,
        error: 'wmux web runs inside the background daemon, which is not running.',
      };
    }
    try {
      const result = await dc.rpc(method, params);
      if (result && typeof result === 'object') {
        return result as WebTerminalInfo;
      }
      return { running: false, error: `${method}: malformed daemon response` };
    } catch (err) {
      return { running: false, error: (err as Error)?.message ?? String(err) };
    }
  };

  /**
   * Last answer from `checkWebFront`, or null before anything asked.
   *
   * Verifying costs a process spawn, and the popover re-reads status every 10
   * seconds while it is open — checking on every poll would spawn tailscale six
   * times a minute for a fact that changes when a human does something. So the
   * shell-out runs on deliberate events only (see `verifyFront` below) and the
   * ANSWER is applied to every reply afterwards, including the cheap polls.
   *
   * The residual stale window is "the front died while the popover sat open and
   * untouched", where nothing is being scanned anyway.
   */
  let frontState: 'ours' | 'gone' | 'unknown' | null = null;

  /**
   * Fold what we know about the front into a daemon reply.
   *
   * The daemon replays a persisted `allowedHosts` across a restart and puts
   * `https://<magicdns>/…` first in `urls` — it has no way to know the serve
   * behind that name is gone. Left alone, the popover would render a QR for an
   * address that answers nothing, and the failure would land on the phone.
   */
  /**
   * Does this reply advertise a separately managed HTTPS front?
   *
   * Keyed on `allowedHosts`, NOT on the `tailscale` flag. Dogfooding caught the
   * difference: a `web-state.json` written before that flag existed replays its
   * allowedHosts and gets `tailscale: false`, and the CLI's `--allow-host` path
   * never sets the flag either. Both still put `https://<name>/` first in
   * `urls`. Gating on the flag left exactly the dead address this is here to
   * catch — verified against a real tailnet, where the advertised URL answered
   * nothing. Native TLS also advertises operator-supplied names, but its HTTPS
   * listener is owned by the daemon itself and must never be sent through a
   * Tailscale configuration probe.
   */
  const advertisesFront = (info: WebTerminalInfo): boolean =>
    info.tls !== true && (info.allowedHosts ?? []).length > 0;

  const withFront = (info: WebTerminalInfo): WebTerminalInfo => {
    if (!info.running || !advertisesFront(info) || frontState !== 'gone') return info;
    return {
      ...info,
      // Drop the fronted URLs: an https address with no serve behind it is
      // worse than no address, because it looks like the working one.
      urls: (info.urls ?? []).filter((u) => !u.startsWith('https://')),
      allowedHosts: [],
      // Do not overwrite a refusal the daemon already made — the bind is a
      // harder fact than our tailscale probe.
      pairRefusal: info.pairRefusal ?? {
        reason: 'no-front',
        detail:
          'the tailscale serve front this server was started behind is no longer configured, ' +
          'so its https address reaches nothing. Start wmux web again with the tailnet option.',
      },
    };
  };

  ipcMain.removeHandler(IPC.WEB_STATUS);
  ipcMain.handle(
    IPC.WEB_STATUS,
    wrapHandler(IPC.WEB_STATUS, async (_event, input: unknown): Promise<WebTerminalInfo> => {
      const args = input && typeof input === 'object' ? (input as { verifyFront?: boolean }) : {};
      const info = await call('daemon.web.status', {});
      // Deliberate events only: the popover opening, the tailnet toggle going
      // on, a new pairing code being minted. Never the 10s poll.
      if (args.verifyFront === true && info.running && advertisesFront(info)) {
        frontState = await checkWebFront({
          webPort: info.port ?? WEB_DEFAULT_PORT,
          ...(exec ? { exec } : {}),
        });
      }
      return withFront(info);
    }),
  );

  /**
   * One readiness check at a time: a second request while one runs gets the
   * same answer rather than a second pair of tailscale processes.
   */
  let diagnoseInFlight: Promise<WebDiagnosis> | null = null;

  const diagnose = async (): Promise<WebDiagnosis> => {
    // ONE deadline from entry, covering the daemon RPC and both tailscale
    // reads. On expiry the abort kills a tailscale read still running instead
    // of leaving it to its own 15s exec timeout.
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => {
        abort.abort();
        resolve('timeout');
      }, WEB_DIAGNOSE_TIMEOUT_MS);
    });
    const timedOutProbe = {
      ok: false as const,
      problem: 'status-unreadable' as const,
      detail: 'tailscale did not answer in time',
    };
    try {
      const info = await Promise.race([call('daemon.web.status', {}), deadline]);
      if (info === 'timeout') {
        return {
          tailscale: { ok: false, problem: timedOutProbe.problem, lines: describeTailscaleProblem(timedOutProbe.problem, timedOutProbe.detail, { context: 'check' }) },
          web: { running: false, error: 'the background daemon did not answer in time' },
        };
      }
      const probe = await Promise.race([
        diagnoseTailscale({
          webPort: info.port ?? WEB_DEFAULT_PORT,
          signal: abort.signal,
          ...(exec ? { exec } : {}),
        }),
        deadline.then(() => timedOutProbe),
      ]);
      return {
        tailscale: probe.ok
          ? { ok: true, serve: probe.serve }
          : {
              ok: false,
              problem: probe.problem,
              lines: describeTailscaleProblem(probe.problem, probe.detail, { context: 'check' }),
            },
        web: withFront(info),
      };
    } finally {
      clearTimeout(timer);
    }
  };

  ipcMain.removeHandler(IPC.WEB_DIAGNOSE);
  ipcMain.handle(
    IPC.WEB_DIAGNOSE,
    wrapHandler(IPC.WEB_DIAGNOSE, async (): Promise<WebDiagnosis> => {
      // READ-ONLY by contract: `daemon.web.status` and the two tailscale
      // status reads, nothing else. `frontState` is deliberately not written
      // either — it is folded into every later WEB_STATUS reply, so updating it
      // here would be a state change made by a "check".
      diagnoseInFlight ??= diagnose().finally(() => {
        diagnoseInFlight = null;
      });
      return diagnoseInFlight;
    }),
  );

  /**
   * The Remote page's checklist (and the pre-connect check of a tailnet
   * address). READ-ONLY: one `tailscale status --json`. Concurrent asks for
   * the same peer share one read.
   */
  const checksInFlight = new Map<string, Promise<TailscaleChecklist>>();
  const runCheck = async (peer: string): Promise<TailscaleChecklist> => {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), TAILSCALE_CHECK_TIMEOUT_MS);
    try {
      return await checkTailscale({
        ...(peer ? { peer } : {}),
        signal: abort.signal,
        ...(exec ? { exec } : {}),
      });
    } finally {
      clearTimeout(timer);
    }
  };
  ipcMain.removeHandler(IPC.WEB_TAILSCALE_CHECK);
  ipcMain.handle(
    IPC.WEB_TAILSCALE_CHECK,
    wrapHandler(IPC.WEB_TAILSCALE_CHECK, async (_event, input: unknown): Promise<TailscaleChecklist> => {
      const raw = input && typeof input === 'object' ? (input as { peer?: unknown }).peer : undefined;
      // A host name or an address, nothing longer: it is only compared, never run.
      const peer = typeof raw === 'string' && raw.length <= 253 ? raw.trim() : '';
      let pending = checksInFlight.get(peer);
      if (!pending) {
        pending = runCheck(peer).finally(() => checksInFlight.delete(peer));
        checksInFlight.set(peer, pending);
      }
      return pending;
    }),
  );

  /**
   * The checklist's buttons. Takes a target name, never a path or a URL from
   * the renderer: `download` opens Tailscale's download page, `app` brings the
   * installed Tailscale app forward. Neither signs in, connects or installs
   * anything — that stays the person's own act inside Tailscale.
   */
  ipcMain.removeHandler(IPC.WEB_TAILSCALE_OPEN);
  ipcMain.handle(
    IPC.WEB_TAILSCALE_OPEN,
    wrapHandler(IPC.WEB_TAILSCALE_OPEN, async (_event, input: unknown): Promise<WebTailscaleOpenResult> => {
      const target: WebTailscaleOpenTarget | null = input === 'download' || input === 'app' ? input : null;
      if (target === null) return { ok: false, opened: null };
      if (target === 'download') {
        await opener.openExternal(TAILSCALE_DOWNLOAD_URL);
        return { ok: true, opened: 'download' };
      }
      const launches = tailscaleAppLaunch();
      if (launches === null) return { ok: false, opened: null };
      for (const { cmd, args } of launches) {
        // Absolute candidates (Windows) must exist; `open -a` finds the app itself.
        if (cmd !== 'open' && !(await opener.exists(cmd))) continue;
        if (await opener.launch(cmd, args)) return { ok: true, opened: 'app' };
      }
      // No app to open: the download page is where it comes from.
      await opener.openExternal(TAILSCALE_DOWNLOAD_URL);
      return { ok: true, opened: 'download' };
    }),
  );

  ipcMain.removeHandler(IPC.WEB_START);
  ipcMain.handle(
    IPC.WEB_START,
    wrapHandler(
      IPC.WEB_START,
      async (_event, input: unknown): Promise<WebTerminalInfo> => {
        // A default parameter only covers `undefined` — an explicit `null`
        // payload would throw here instead of resolving `{running:false}`,
        // breaking this handler's never-rejects contract.
        const args: WebStartArgs = input && typeof input === 'object' ? (input as WebStartArgs) : {};
        // Safe defaults enforced main-side too: read-only + loopback unless the
        // renderer explicitly opted into input / network exposure.
        const allowInput = args.allowInput === true;
        // `tailscale serve` proxies loopback, so the two transports are
        // alternatives. Tailnet wins if a confused caller asks for both — it is
        // the stronger one, and picking the weaker would quietly put a terminal
        // on every interface for someone who asked for HTTPS.
        const tailscale = args.tailscale === true;
        const expose = !tailscale && args.expose === true;
        // A boolean from the popover is the operator's choice. Anything else
        // stays ABSENT, and `inheritUnsetGrants` has the daemon keep the
        // running (or persisted) value of every grant not sent, instead of
        // resetting a flag set with `wmux web --allow-…` to false. Input is
        // already decided above (fail-closed, as before).
        const { allowTranscript, allowUpload, allowDangerousLaunch } = pickGrants(args);
        const grants = {
          ...(allowTranscript !== undefined ? { allowTranscript } : {}),
          ...(allowUpload !== undefined ? { allowUpload } : {}),
          ...(allowDangerousLaunch !== undefined ? { allowDangerousLaunch } : {}),
        };

        // "Use port N" sends a port, which the daemon remembers once it
        // binds; otherwise the remembered port (WEB_DEFAULT_PORT until one was
        // chosen). The tailnet front registers the same port, so it is
        // decided before anything starts.
        const chosenPort = typeof args.port === 'number' && Number.isInteger(args.port) && args.port >= 1024 && args.port <= 65535 ? args.port : null;
        const port = chosenPort ?? (await call('daemon.web.status', {})).preferredPort ?? WEB_DEFAULT_PORT;

        const start = await startWebTransport({
          port,
          tailscale,
          expose,
          ...(exec ? { exec } : {}),
          startServer: async ({ host, allowedHosts }) => {
            const info = await call('daemon.web.start', {
              port,
              ...(chosenPort !== null ? { rememberPort: true } : {}),
              host,
              allowInput,
              ...grants,
              allowedHosts,
              tailscale,
              inheritUnsetGrants: true,
            });
            // `call` never rejects; it reports failure as `error`. Feed that
            // back so a failed start rolls the serve registration back instead
            // of leaving a proxy in front of nothing.
            return { failed: info.error !== undefined || info.running !== true, value: info };
          },
        });

        if (!start.ok) {
          // Not an exception: the popover renders this as a quiet reason, the
          // same as every other failure on this surface.
          return {
            running: false,
            transportError:
              start.kind === 'binding'
                ? { reason: 'binding' as const, lines: [start.error] }
                : {
                    reason: start.problem,
                    lines: describeTailscaleProblem(start.problem, start.detail),
                  },
          };
        }
        // We just registered it (or deliberately did not), so this is known
        // without asking tailscale again.
        frontState = tailscale ? 'ours' : null;
        if (start.value.running !== true && start.value.error !== undefined) {
          // The RPC error carries only Node's message; the daemon kept the
          // bind's code and port, which the popover turns into a sentence.
          const after = await call('daemon.web.status', {});
          if (after.listenError) return { ...start.value, listenError: after.listenError, preferredPort: after.preferredPort };
        }
        return start.value;
      },
    ),
  );

  ipcMain.removeHandler(IPC.WEB_SET_GRANTS);
  ipcMain.handle(
    IPC.WEB_SET_GRANTS,
    wrapHandler(IPC.WEB_SET_GRANTS, async (_event, input: unknown): Promise<WebTerminalInfo> => {
      const grants = pickGrants(input && typeof input === 'object' ? (input as WebGrantArgs) : {});
      // The raw status, not `withFront`: that blanks `allowedHosts` when the
      // tailnet front looks gone, and restarting with the blanked list would
      // make the loss permanent.
      const info = await call('daemon.web.status', {});
      if (!info.running || info.error !== undefined || Object.keys(grants).length === 0) {
        return withFront(info);
      }
      // Restart in place, the same thing `wmux web --allow-transcript` does
      // on a running server: same port, bind, allowed hosts and transport, so
      // the daemon keeps the token, the device roster and any native TLS
      // listener (decideWebStartPolicy), and the tailnet front — registered on
      // this same port — keeps pointing at it. NOT routed through WEB_START,
      // which pins the default port and derives the bind from the checkboxes
      // and would move a server the CLI started elsewhere. Open streams drop
      // and reconnect, as they do on a CLI re-run.
      const next = await call('daemon.web.start', {
        port: info.port ?? WEB_DEFAULT_PORT,
        host: info.host,
        allowedHosts: info.allowedHosts ?? [],
        tailscale: info.tailscale === true,
        allowInput: info.allowInput === true,
        // The daemon never inherits proxy sign-in; an in-place restart that
        // left it out would sign every proxied browser out with no warning.
        ...(info.trustedProxy ? { trustedProxy: { header: info.trustedProxy.header, user: info.trustedProxy.user, from: info.trustedProxy.from } } : {}),
        ...grants,
        inheritUnsetGrants: true,
        // Atomic on the daemon side: a stop that lands after the status read
        // above wins, instead of this restart reviving a server the operator
        // just stopped.
        onlyIfRunning: true,
      });
      if (next.error !== undefined) {
        // A failed reply carries no trustworthy running status. Report what
        // is actually up (the old server may still be) with the error on it,
        // so the popover does not flip to a stopped body over a live server.
        const status = await call('daemon.web.status', {});
        return withFront(status.error === undefined ? { ...status, error: next.error } : next);
      }
      return withFront(next);
    }),
  );

  ipcMain.removeHandler(IPC.WEB_PAIR_REFRESH);
  ipcMain.handle(
    IPC.WEB_PAIR_REFRESH,
    wrapHandler(IPC.WEB_PAIR_REFRESH, async (): Promise<WebTerminalInfo> => {
      const info = await call('daemon.web.pairRefresh', {});
      // Minting a code is a deliberate "I am about to pair a phone" moment, and
      // it is the last chance to notice the front died before the operator
      // points a camera at a QR. Cheap here: it happens once per human action.
      if (info.running && advertisesFront(info)) {
        frontState = await checkWebFront({
          webPort: info.port ?? WEB_DEFAULT_PORT,
          ...(exec ? { exec } : {}),
        });
      }
      return withFront(info);
    }),
  );

  ipcMain.removeHandler(IPC.WEB_PAIR_START);
  ipcMain.handle(
    IPC.WEB_PAIR_START,
    wrapHandler(IPC.WEB_PAIR_START, async (_event, input: unknown): Promise<WebTerminalInfo> => {
      const pairArgs =
        input && typeof input === 'object' ? (input as { name?: unknown; allowInput?: unknown; flow?: unknown }) : {};
      const name = String(pairArgs.name ?? '');
      // Absent stays ABSENT across this hop. Collapsing it to `false` here
      // would reach the daemon as an explicit refusal and override
      // `defaultPendingGrant()`, muting every device paired by a caller that
      // does not send the field — which is the whole point of the daemon
      // reading it as optional.
      const allowInput = typeof pairArgs.allowInput === 'boolean' ? pairArgs.allowInput : undefined;
      // Same discipline for the card: forwarded only when stated, so the
      // daemon's own default (the phone card) stays the one place it lives.
      const flow = pairArgs.flow === 'computer' || pairArgs.flow === 'phone' ? pairArgs.flow : undefined;
      const dc = getDaemonClient();
      if (!dc || !dc.isConnected) {
        return {
          running: false,
          error: 'wmux web runs inside the background daemon, which is not running.',
        };
      }
      // `daemon.web.pairStart` answers {ok,code,expiresAt} or {ok:false,error},
      // NOT a WebTerminalInfo — it is the roster seam, shared with the CLI. The
      // popover only ever renders WebTerminalInfo, so read the fresh status
      // rather than hand-assemble one and let the two drift.
      let failure: string | undefined;
      try {
        const res = (await dc.rpc('daemon.web.pairStart', {
          name,
          ...(allowInput !== undefined ? { allowInput } : {}),
          ...(flow !== undefined ? { flow } : {}),
        })) as {
          ok?: boolean;
          error?: string;
        };
        if (res?.ok !== true) failure = res?.error ?? 'pairing could not be started';
      } catch (err) {
        failure = (err as Error)?.message ?? String(err);
      }
      const info = await call('daemon.web.status', {});
      // NOT `error`: that field means the control operation as a whole failed
      // and carries no trustworthy running status. This reply has a healthy
      // server; only the pairing-code operation failed.
      if (failure) return { ...withFront(info), pairStartError: failure };
      // A fresh code is the last moment before a camera is pointed at it.
      if (info.running && advertisesFront(info)) {
        frontState = await checkWebFront({
          webPort: info.port ?? WEB_DEFAULT_PORT,
          ...(exec ? { exec } : {}),
        });
      }
      return withFront(info);
    }),
  );

  ipcMain.removeHandler(IPC.WEB_PAIR_CANCEL);
  ipcMain.handle(
    IPC.WEB_PAIR_CANCEL,
    wrapHandler(IPC.WEB_PAIR_CANCEL, async (): Promise<WebTerminalInfo> => {
      // Answers a fresh WebTerminalInfo like every other control call, so the
      // popover renders the server's word on what is pending now.
      return withFront(await call('daemon.web.pairCancel', {}));
    }),
  );

  const asUnused = (raw: unknown): Pick<WebDeviceSummary, 'unused'> => {
    const u = raw as { days?: unknown; daysLeft?: unknown } | null | undefined;
    return typeof u?.days === 'number' && typeof u.daysLeft === 'number'
      ? { unused: { days: u.days, daysLeft: u.daysLeft } }
      : {};
  };

  /**
   * Keep only records the renderer can actually render.
   *
   * The daemon is trusted, but `WebDeviceSummary` is a hand-kept MIRROR of its
   * `DeviceSummary` rather than an import, so nothing makes the two move
   * together. The narrowing that matters is `revokedAt`: a non-number that is
   * merely `!== undefined` (a `null` from a future serializer) would paint a
   * LIVE device as a tombstone and take its revoke button away — an operator
   * locked out of revoking the one device they came here for.
   */
  const asDeviceSummary = (raw: unknown): WebDeviceSummary | null => {
    if (!raw || typeof raw !== 'object') return null;
    const d = raw as Record<string, unknown>;
    if (typeof d['deviceId'] !== 'string' || d['deviceId'] === '') return null;
    if (typeof d['createdAt'] !== 'number' || typeof d['lastSeenAt'] !== 'number') return null;
    return {
      deviceId: d['deviceId'],
      name: typeof d['name'] === 'string' ? d['name'] : '',
      createdAt: d['createdAt'],
      lastSeenAt: d['lastSeenAt'],
      // A daemon too old to send this predates per-device grants, which means
      // every device on it typed under the server flag. `true` reports what
      // that roster can actually do; defaulting to false would draw a screen
      // full of read-only badges for devices that are typing right now.
      allowInput: typeof d['allowInput'] === 'boolean' ? d['allowInput'] : true,
      ...(typeof d['revokedAt'] === 'number' ? { revokedAt: d['revokedAt'] } : {}),
      ...(d['endedBy'] === 'unused' ? { endedBy: 'unused' as const } : {}),
      ...asUnused(d['unused']),
      // A grandfathered grant (the Remote page offers to set it); absent otherwise.
      ...(d['inputGrantImplicit'] === true ? { inputGrantImplicit: true as const } : {}),
      // Display-only, and optional: a daemon too old to send either still
      // yields a complete roster rather than a 'malformed' one.
      kind: normalizeDeviceKind(d['kind']),
      activeNow: d['activeNow'] === true,
      // Absent from an older daemon, and kept absent: the renderer reads that
      // as "unknown", which an empty list would turn into "watching nothing".
      ...(Array.isArray(d['viewingSessions'])
        ? { viewingSessions: d['viewingSessions'].filter((id): id is string => typeof id === 'string' && id !== '') }
        : {}),
    };
  };

  ipcMain.removeHandler(IPC.WEB_DEVICE_LIST);
  ipcMain.handle(
    IPC.WEB_DEVICE_LIST,
    wrapHandler(
      IPC.WEB_DEVICE_LIST,
      async (): Promise<{ devices: WebDeviceSummary[]; error?: WebDeviceListError }> => {
        const dc = getDaemonClient();
        // A REASON CODE, not a sentence. Every other string in this modal goes
        // through t(); an English message baked in here would be the only part
        // of a credential screen that ignores the operator's locale.
        if (!dc || !dc.isConnected) return { devices: [], error: 'unavailable' };
        try {
          // `daemon.web.deviceList` answers {devices}, NOT a WebTerminalInfo — it
          // reads the roster store, which outlives any one run of the server. A
          // stopped server still has devices worth revoking.
          const res = (await dc.rpc('daemon.web.deviceList', {})) as { devices?: unknown };
          if (!Array.isArray(res?.devices)) return { devices: [], error: 'malformed' };
          const parsed = res.devices.map(asDeviceSummary);
          // ALL or nothing. Dropping the unparseable ones and showing the rest
          // would present a partial roster as the complete one — and the
          // record hidden that way is a live device the operator then cannot
          // revoke, which is the exact fail-open this screen exists to avoid.
          if (parsed.some((d) => d === null)) return { devices: [], error: 'malformed' };
          return { devices: parsed as WebDeviceSummary[] };
        } catch (err) {
          console.warn(`[web] deviceList failed: ${(err as Error)?.message ?? String(err)}`);
          return { devices: [], error: 'unavailable' };
        }
      },
    ),
  );

  ipcMain.removeHandler(IPC.WEB_DEVICE_REVOKE);
  ipcMain.handle(
    IPC.WEB_DEVICE_REVOKE,
    wrapHandler(IPC.WEB_DEVICE_REVOKE, async (_event, input: unknown): Promise<WebDeviceRevokeResult> => {
      const deviceId =
        input && typeof input === 'object' ? String((input as { deviceId?: unknown }).deviceId ?? '') : '';
      if (!deviceId) return { ok: false, reason: 'not-found' };
      const dc = getDaemonClient();
      // 'unavailable' rather than a generic failure: nothing was revoked AND
      // nothing was attempted, which the operator must read differently from a
      // roster write that failed halfway.
      if (!dc || !dc.isConnected) return { ok: false, reason: 'unavailable' };
      try {
        const res = (await dc.rpc('daemon.web.deviceRevoke', { deviceId })) as WebDeviceRevokeResult;
        if (res && typeof res === 'object' && typeof res.ok === 'boolean') {
          // `closed` rides along: it is the only evidence of whether the device
          // is off the air right now, which is a separate question from whether
          // the roster write landed.
          return typeof res.closed === 'number' ? res : { ok: res.ok, ...(res.reason ? { reason: res.reason } : {}) };
        }
        console.warn(`[web] deviceRevoke ${deviceId}: malformed daemon response`);
        return { ok: false, reason: 'unknown' };
      } catch (err) {
        // 'unknown', NOT 'persist-failed'. A timeout, a cut pipe, or an older
        // daemon that has no such method means the revoke may never have run —
        // so nothing was necessarily blocked and no stream was necessarily cut.
        // Reporting persist-failed here would let the UI tell the operator
        // their connections were severed when the request never left the box.
        //
        // Logged because the daemon audits only SUCCESSFUL revocations: without
        // this line a failed attempt on a credential surface leaves no trace
        // anywhere. The deviceId is a public handle, never secret material.
        console.warn(`[web] deviceRevoke ${deviceId} failed: ${(err as Error)?.message ?? String(err)}`);
        return { ok: false, reason: 'unknown' };
      }
    }),
  );

  ipcMain.removeHandler(IPC.WEB_DEVICE_SET_INPUT);
  ipcMain.handle(
    IPC.WEB_DEVICE_SET_INPUT,
    wrapHandler(IPC.WEB_DEVICE_SET_INPUT, async (_event, input: unknown): Promise<WebDeviceSetInputResult> => {
      const args = input && typeof input === 'object' ? (input as { deviceId?: unknown; allowInput?: unknown }) : {};
      const deviceId = typeof args.deviceId === 'string' ? args.deviceId : '';
      // Never coerce. A missing or non-boolean grant must not be read as "take
      // it away" or "hand it over" — both are decisions the caller did not make.
      if (!deviceId || typeof args.allowInput !== 'boolean') return { ok: false, reason: 'not-found' };
      const dc = getDaemonClient();
      if (!dc || !dc.isConnected) return { ok: false, reason: 'unavailable' };
      try {
        const res = (await dc.rpc('daemon.web.deviceSetInput', {
          deviceId,
          allowInput: args.allowInput,
        })) as WebDeviceSetInputResult;
        if (res && typeof res === 'object' && typeof res.ok === 'boolean') return res;
        console.warn(`[web] deviceSetInput ${deviceId}: malformed daemon response`);
        return { ok: false, reason: 'unknown' };
      } catch (err) {
        // Same discipline as deviceRevoke: a daemon that did not answer leaves
        // the grant in an unknown state, and the caller re-lists to find out.
        console.warn(`[web] deviceSetInput ${deviceId} failed: ${(err as Error)?.message ?? String(err)}`);
        return { ok: false, reason: 'unknown' };
      }
    }),
  );

  ipcMain.removeHandler(IPC.WEB_STOP);
  ipcMain.handle(
    IPC.WEB_STOP,
    wrapHandler(IPC.WEB_STOP, async (): Promise<WebTerminalInfo> => {
      // Tearing the front down is part of stopping. Leaving it up would point a
      // tailnet HTTPS address at a port nothing is listening on — a 502 the
      // operator can only clear with a tailscale command they were never told
      // to run. stopWebTransport owns the read-port-before-stop ordering.
      const stop = await stopWebTransport({
        ...(exec ? { exec } : {}),
        readPort: async () => (await call('daemon.web.status', {})).port,
        stopServer: async () => {
          const info = await call('daemon.web.stop', {});
          const failed = info.error !== undefined;
          // A durable-revocation error is returned AFTER the daemon has stopped
          // the live listener. Confirm that fact rather than treating every
          // failed reply as "still running" and leaving a dead Tailscale front.
          const status = failed ? await call('daemon.web.status', {}) : undefined;
          const liveStopped =
            status !== undefined && status.error === undefined && status.running === false;
          // `call` has to use running:false for a rejected RPC because that
          // envelope carries no status. Once the fresh status succeeds, keep
          // its actual running state and attach the original stop error. This
          // leaves the toggle on when the listener itself failed to stop.
          const value =
            failed && status !== undefined && status.error === undefined
              ? { ...status, error: info.error }
              : info;
          return { failed, liveStopped, value };
        },
      });
      return stop.value;
    }),
  );

  return () => {
    ipcMain.removeHandler(IPC.WEB_STATUS);
    ipcMain.removeHandler(IPC.WEB_DIAGNOSE);
    ipcMain.removeHandler(IPC.WEB_TAILSCALE_CHECK);
    ipcMain.removeHandler(IPC.WEB_TAILSCALE_OPEN);
    ipcMain.removeHandler(IPC.WEB_START);
    ipcMain.removeHandler(IPC.WEB_SET_GRANTS);
    ipcMain.removeHandler(IPC.WEB_STOP);
    ipcMain.removeHandler(IPC.WEB_PAIR_REFRESH);
    ipcMain.removeHandler(IPC.WEB_PAIR_START);
    ipcMain.removeHandler(IPC.WEB_PAIR_CANCEL);
    ipcMain.removeHandler(IPC.WEB_DEVICE_LIST);
    ipcMain.removeHandler(IPC.WEB_DEVICE_REVOKE);
    ipcMain.removeHandler(IPC.WEB_DEVICE_SET_INPUT);
  };
}
