import path from 'node:path';
import { sendDaemonStringRequest } from '../client';
import { printResult, ensureOk, parseFlag, hasFlag, getResultError } from '../utils';
import {
  describeTailscaleProblem,
  startWebTransport,
  stopWebTransport,
  type TailnetServe,
} from '../tailscale';
import type { RpcResponse } from '../../shared/rpc';
import type { WebTlsConfig, WebTrustedProxyInfo, WebTrustedProxyWire } from '../../shared/web';
import { GITHUB_LOGIN } from '../../shared/phoneGitWrite';
import { isPermissionGateInstalled } from './setupHooks';
import { PLAINTEXT_INPUT_FLAG, planWebStart, type PreviousWebShape } from '../webStartPlan';
import { getWmuxDir } from '../../daemon/config';
import { loadWebState } from '../../daemon/web/webStateStore';
import { parseTrustedProxyConfig } from '../../daemon/web/trustedProxy';
import type { WebPairCliResult } from '../../shared/sshPcContract';

const DEFAULT_PORT = 7681;
const LOOPBACK_HOST = '127.0.0.1';
const EXPOSE_HOST = '0.0.0.0';

interface WebInfo {
  running: boolean;
  port?: number;
  host?: string;
  allowInput?: boolean;
  /** Whether `POST /api/upload` accepts photos. Separate opt-in from input. */
  allowUpload?: boolean;
  /** Whether `GET /api/sessions/:id/turns` serves the transcript turn view. */
  allowTranscript?: boolean;
  /** Whether chat launch may start an agent with approvals or the sandbox off. */
  allowDangerousLaunch?: boolean;
  /** Whether a paired phone may push, open PRs and squash-merge. */
  allowGitWrite?: boolean;
  /** The GitHub login those writes run as. */
  gitWriteLogin?: string;
  /** Whether the browser terminal draws inline images. Absent reads as on. */
  inlineImages?: boolean;
  /** True when the daemon itself terminates HTTPS. */
  tls?: boolean;
  token?: string;
  urls?: string[];
  clients?: number;
  pairCode?: string;
  /** Present instead of `pairCode` when this bind could never redeem one. */
  pairRefusal?: { reason: string; detail: string };
  pairExpiresAt?: number;
  /** False when the device roster is unavailable — pairing is refused. */
  deviceCredentials?: boolean;
  /** Accepted Host names: reverse-proxy fronts or a native certificate name. */
  allowedHosts?: string[];
  /** Present only while trusted proxy sign-in is on. */
  trustedProxy?: WebTrustedProxyInfo;
}

/**
 * Parse native TLS as one atomic transport choice.
 *
 * Relative paths are resolved in the CLI process because the daemon has a
 * different working directory. File contents stay out of the control-plane
 * payload; the daemon reads and validates them immediately before listening.
 */
export function resolveWebTlsConfig(
  args: string[],
  cwd: string = process.cwd(),
): WebTlsConfig | undefined {
  const hasCert = hasFlag(args, '--tls-cert');
  const hasKey = hasFlag(args, '--tls-key');
  if (!hasCert && !hasKey) return undefined;
  if (!hasCert || !hasKey) {
    throw new Error('--tls-cert and --tls-key must be provided together');
  }
  const certPath = parseFlag(args, '--tls-cert');
  const keyPath = parseFlag(args, '--tls-key');
  if (!certPath) throw new Error('--tls-cert requires a path');
  if (!keyPath) throw new Error('--tls-key requires a path');
  if (hasFlag(args, '--tailscale')) {
    throw new Error('native TLS cannot be combined with --tailscale');
  }
  return {
    certPath: path.resolve(cwd, certPath),
    keyPath: path.resolve(cwd, keyPath),
  };
}

const TRUST_PROXY_FLAGS = ['--trust-proxy-header', '--trust-proxy-user', '--trust-proxy-from'] as const;

/**
 * `--trust-proxy-header/--trust-proxy-user/--trust-proxy-from`, checked with
 * the daemon's own parser so a mistake fails before the running server is
 * restarted. Sent normalized; the daemon parses it again.
 */
export function resolveTrustedProxy(args: string[]): WebTrustedProxyWire | undefined {
  if (!TRUST_PROXY_FLAGS.some((flag) => hasFlag(args, flag))) return undefined;
  const config = parseTrustedProxyConfig({
    header: parseFlag(args, '--trust-proxy-header'),
    user: parseFlag(args, '--trust-proxy-user'),
    from: parseFlag(args, '--trust-proxy-from')?.split(','),
  });
  return config && { header: config.header, user: config.user, from: [...config.from] };
}

/**
 * `wmux web pair --name <device> [--kind desktop|phone] [--json]` — start a
 * pairing for one named device on the server that is ALREADY running, and
 * print its code. Written for a computer adding this host over SSH, which
 * reads `--json` off stdout:
 *
 *  - prints only a WebPairCliResult — never the operator token, which
 *    `--status --json` carries;
 *  - never starts, restarts or reconfigures the server: a transport change
 *    revokes every device paired on this host, so a server that is not
 *    running is an error here, not something to fix;
 *  - `--kind desktop` pairs through the computer card and asks for the
 *    workspace-create grant; `phone` (the default) never carries it.
 */
async function runWebPair(args: string[], jsonMode: boolean): Promise<void> {
  const fail = (error: string): void => {
    if (jsonMode) console.log(JSON.stringify({ ok: false, error }, null, 2));
    else console.error(`Error: ${error}`);
    process.exitCode = 1;
  };
  const name = parseFlag(args, '--name')?.trim();
  if (!name) return fail('--name <device> is required');
  const kind = parseFlag(args, '--kind') ?? 'phone';
  if (kind !== 'desktop' && kind !== 'phone') return fail('--kind must be desktop or phone');
  try {
    const status = await sendDaemonStringRequest('daemon.web.status', {});
    if (!status.ok) return fail(status.error);
    const info = (status.result ?? {}) as WebInfo;
    if (!info.running || typeof info.port !== 'number') {
      return fail('wmux web is not running — start it first with `wmux web`');
    }
    const started = await sendDaemonStringRequest('daemon.web.pairStart', {
      name,
      flow: kind === 'desktop' ? 'computer' : 'phone',
      ...(kind === 'desktop' ? { grantCreateWorkspace: true } : {}),
    });
    if (!started.ok) return fail(started.error);
    const pair = (started.result ?? {}) as { ok?: boolean; code?: unknown; expiresAt?: unknown; error?: unknown };
    if (pair.ok !== true || typeof pair.code !== 'string' || typeof pair.expiresAt !== 'number') {
      return fail(typeof pair.error === 'string' ? pair.error : 'pairing could not be started');
    }
    const result: WebPairCliResult = {
      code: pair.code,
      expiresAt: pair.expiresAt,
      port: info.port,
      allowInput: info.allowInput === true,
    };
    if (jsonMode) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(`Pairing code for "${name}": ${result.code}`);
    console.log(`  expires: ${new Date(result.expiresAt).toLocaleTimeString()}  port: ${result.port}  input: ${result.allowInput ? 'allowed' : 'read-only'}`);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}

/**
 * `wmux web` — expose wmux terminal panes to a browser / PWA.
 *
 * Safe defaults: read-only (execute-impossible stays the default) AND
 * loopback-only bind. Network exposure and keyboard input are each an explicit
 * opt-in flag. The server runs INSIDE the daemon, so it survives a GUI close
 * and never contends with the desktop for a pane.
 */
export async function handleWeb(args: string[], jsonMode: boolean): Promise<void> {
  // `pair` reads the running server and never (re)starts it — see runWebPair.
  if (args[0] === 'pair') return runWebPair(args.slice(1), jsonMode);
  // The access token and its `?token=` addresses print only on request.
  const showToken = hasFlag(args, '--show-token');
  // --status / --stop are control verbs; otherwise we (re)start.
  if (hasFlag(args, '--status')) {
    const response = await sendDaemonStringRequest('daemon.web.status', {});
    return report(response, jsonMode, 'status', showToken);
  }
  if (hasFlag(args, '--stop')) {
    // The read-before-stop ordering and the "only remove our own" rule now live
    // in stopWebTransport, so the GUI cannot get a different answer than this.
    const stop = await stopWebTransport({
      readPort: async () => webPortOf(await sendDaemonStringRequest('daemon.web.status', {})),
      stopServer: async () => {
        const res = await sendDaemonStringRequest('daemon.web.stop', {});
        const failed = getResultError(res) !== undefined;
        // #620: the daemon stops the live listener before reporting a durable
        // revocation failure. Confirm that state before deciding whether the
        // tailnet front is still needed; preserve the original response so the
        // CLI still prints the revocation error and exits 1.
        let liveStopped = false;
        if (failed) {
          try {
            liveStopped = webIsStopped(
              await sendDaemonStringRequest('daemon.web.status', {}),
            );
          } catch {
            // Verification is advisory. If the daemon disappeared before it
            // could answer, preserve the original stop error and leave the
            // front alone rather than guessing that no listener remains.
          }
        }
        return { failed, liveStopped, value: res };
      },
    });
    const response = stop.value;
    if (jsonMode) {
      const output = annotateWebStopJsonResponse(response, stop.serveRemoved);
      if (stop.serveRemoved && !response.ok) {
        // printResult intentionally renders RPC-envelope errors for humans.
        // This command has an additional machine-relevant fact to preserve, so
        // emit the original error envelope plus that fact and keep exit 1.
        console.log(JSON.stringify(output, null, 2));
        process.exit(1);
      }
      return printResult(output);
    }
    if (stop.serveRemoved && getResultError(response) !== undefined) {
      console.log('`tailscale serve` configuration removed.');
    }
    ensureOk(response);
    console.log('wmux web stopped.');
    if (stop.serveRemoved) console.log('`tailscale serve` configuration removed.');
    return;
  }

  let tls: WebTlsConfig | undefined;
  try {
    tls = resolveWebTlsConfig(args);
  } catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
    return;
  }

  // Every option NOT given on this command line keeps its previous value — the
  // running server's, or the persisted record's when the daemon holds one it
  // could not bring back. Re-running `wmux web --allow-input` used to restart
  // a tailnet server loopback-only and without its transcript grant, cutting
  // every paired phone off. Turning something off is explicit now:
  // `--no-allow-<x>`, `--loopback`, `--no-tls`, or `--stop`.
  let plan: ReturnType<typeof planWebStart>;
  try {
    plan = planWebStart(args, tls, await loadPreviousWebShape(), DEFAULT_PORT);
  } catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
    return;
  }
  // The daemon refuses input over plain HTTP on a network bind unless the
  // operator says HTTPS is terminated in front of it. Sent only when given:
  // otherwise the daemon keeps the running (or persisted) choice.
  const plaintextOn = hasFlag(args, `--${PLAINTEXT_INPUT_FLAG.slice(2)}`);
  const plaintextOff = hasFlag(args, `--no-${PLAINTEXT_INPUT_FLAG.slice(2)}`);
  if (plaintextOn && plaintextOff) {
    console.error(`Error: ${PLAINTEXT_INPUT_FLAG} and --no-${PLAINTEXT_INPUT_FLAG.slice(2)} cannot be used together`);
    process.exit(1);
    return;
  }
  const { port, grants } = plan;
  // Inline images (#1641) are on unless the operator says otherwise. Sent only
  // when given: the daemon keeps the running or persisted choice otherwise.
  const imagesOn = hasFlag(args, '--inline-images');
  const imagesOff = hasFlag(args, '--no-inline-images');
  if (imagesOn && imagesOff) {
    console.error('Error: --inline-images and --no-inline-images cannot be used together');
    process.exit(1);
  }
  let gitWrite: { gitWriteLogin?: string };
  try {
    gitWrite = resolveGitWriteLogin(args);
  } catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
    return;
  }
  let trustedProxy: WebTrustedProxyWire | undefined;
  try {
    trustedProxy = resolveTrustedProxy(args);
  } catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
    return;
  }
  if (!Number.isInteger(port) || port <= 0 || port >= 65536) {
    console.error('Error: --port must be an integer between 1 and 65535');
    process.exit(1);
  }
  // `--json` carries these inside the result instead: a JSON consumer reads
  // stdout as one document.
  if (!jsonMode && plan.kept.length > 0) {
    console.log(
      `Keeping previous settings not given on this command line: ${plan.kept.join(', ')}. ` +
        'Turn one off with --no-allow-<x>, --loopback or --no-tls, or use --stop.',
    );
  }
  if (!jsonMode) {
    for (const line of plan.narrowed) console.warn(`WARNING: this restart narrows access: ${line}.`);
  }
  // A grant the previous server did not report is left out, and the daemon
  // is asked to keep it rather than read the silence as "off".
  const unknownGrant = Object.values(grants).some((v) => v === undefined);
  const grantParams = {
    ...(grants.allowInput !== undefined ? { allowInput: grants.allowInput } : {}),
    ...(grants.allowUpload !== undefined ? { allowUpload: grants.allowUpload } : {}),
    ...(grants.allowTranscript !== undefined ? { allowTranscript: grants.allowTranscript } : {}),
    // The ceiling is sent only when on, so the daemon's fail-closed default is
    // what every other invocation gets — except when inheritance is on, where
    // an explicit off must be said out loud or it would be inherited.
    ...(grants.allowDangerousLaunch === true || (unknownGrant && grants.allowDangerousLaunch === false)
      ? { allowDangerousLaunch: grants.allowDangerousLaunch }
      : {}),
    // The git write ceiling follows the same rule.
    ...(grants.allowGitWrite === true || (unknownGrant && grants.allowGitWrite === false)
      ? { allowGitWrite: grants.allowGitWrite }
      : {}),
    ...(unknownGrant ? { inheritUnsetGrants: true } : {}),
  };

  // #596: the token survives a restart, so same-transport option changes no
  // longer lock out a paired phone. `--new-token` is the explicit manual
  // revocation path; crossing the encrypted/plaintext boundary also rotates
  // every credential automatically.
  const newToken = hasFlag(args, '--new-token');

  // `--tailscale`: the HTTPS front door is registered BEFORE the server starts
  // (so the Host allowlist carries the MagicDNS name from the first boot) and
  // rolled back if the start fails. Both live in startWebTransport.
  const tailscale = plan.tailscale;
  const start = await startWebTransport({
    port,
    tailscale,
    ...(plan.explicitHost !== undefined ? { explicitHost: plan.explicitHost } : {}),
    expose: plan.expose,
    allowedHosts: plan.allowedHosts,
    startServer: async ({ host, allowedHosts: hosts }) => {
      const res = await sendDaemonStringRequest('daemon.web.start', {
        port,
        host,
        ...grantParams,
        ...(plaintextOn || plaintextOff ? { allowPlaintextInput: plaintextOn } : {}),
        ...(imagesOn || imagesOff ? { inlineImages: imagesOn } : {}),
        ...gitWrite,
        ...(trustedProxy ? { trustedProxy } : {}),
        allowedHosts: hosts,
        newToken,
        // Explicit false distinguishes "the operator chose HTTP" from a re-run
        // that did not decide, which keeps a live TLS listener (and every
        // paired device) instead of silently crossing the HTTPS boundary.
        ...(plan.tls !== undefined ? { tls: plan.tls } : {}),
        // Forwarded so the daemon persists which transport this is. Without it
        // a `--tailscale` server comes back from a restart reporting plain
        // transport, and the GUI checkbox reads unchecked over a tailnet server
        // — the operator's next Stop → Start then drops them onto loopback.
        tailscale,
      });
      return { failed: getResultError(res) !== undefined, value: res };
    },
  });

  if (!start.ok) {
    if (start.kind === 'binding') console.error(`Error: ${start.error}`);
    else for (const line of describeTailscaleProblem(start.problem, start.detail)) console.error(line);
    process.exit(1);
  }
  for (const warning of start.warnings) console.warn(warning);
  const value =
    jsonMode && start.value.ok && isRecord(start.value.result)
      ? { ...start.value, result: { ...start.value.result, kept: plan.kept, narrowed: plan.narrowed } }
      : start.value;
  return report(value, jsonMode, 'start', showToken, start.tailnet);
}

/**
 * `--git-write-login <login>`. Sent only when given: the daemon keeps the
 * running or persisted login otherwise. (`--allow-git-write` is a grant and
 * goes through planWebStart like the others.)
 */
export function resolveGitWriteLogin(args: string[]): { gitWriteLogin?: string } {
  if (!hasFlag(args, '--git-write-login')) return {};
  const login = parseFlag(args, '--git-write-login') ?? '';
  if (!GITHUB_LOGIN.test(login)) throw new Error('--git-write-login must be a GitHub login');
  return { gitWriteLogin: login };
}

/**
 * What this re-run starts from: the running server, else the persisted record
 * the daemon keeps for a server it should be running (a boot restore that
 * failed). Undefined for a fresh start or after `--stop`, which clears the
 * record — so the old fail-closed defaults apply exactly there.
 */
async function loadPreviousWebShape(): Promise<PreviousWebShape | undefined> {
  try {
    const res = await sendDaemonStringRequest('daemon.web.status', {});
    if (res.ok && isRecord(res.result) && res.result['running'] === true) {
      const r = res.result as unknown as WebInfo & { tailscale?: boolean };
      return {
        port: typeof r.port === 'number' ? r.port : DEFAULT_PORT,
        host: typeof r.host === 'string' && r.host ? r.host : LOOPBACK_HOST,
        tailscale: r.tailscale === true,
        allowedHosts: Array.isArray(r.allowedHosts) ? r.allowedHosts.filter((h) => typeof h === 'string') : [],
        tls: r.tls === true,
        // Absent (an older daemon) stays unknown rather than reading as off.
        allowInput: typeof r.allowInput === 'boolean' ? r.allowInput : undefined,
        allowUpload: typeof r.allowUpload === 'boolean' ? r.allowUpload : undefined,
        allowTranscript: typeof r.allowTranscript === 'boolean' ? r.allowTranscript : undefined,
        allowDangerousLaunch: typeof r.allowDangerousLaunch === 'boolean' ? r.allowDangerousLaunch : undefined,
        allowGitWrite: typeof r.allowGitWrite === 'boolean' ? r.allowGitWrite : undefined,
      };
    }
  } catch {
    // Fall through to the record: a daemon that is still booting restores it.
  }
  const state = loadWebState(getWmuxDir());
  if (!state.enabled) return undefined;
  return {
    port: state.port,
    host: state.host,
    tailscale: state.tailscale,
    allowedHosts: [...state.allowedHosts],
    tls: state.tls !== undefined,
    allowInput: state.allowInput,
    allowUpload: state.allowUpload,
    allowTranscript: state.allowTranscript === true,
    allowDangerousLaunch: state.allowDangerousLaunch === true,
    allowGitWrite: state.allowGitWrite === true,
  };
}

/** The port a running web server reports, or undefined when it is not running. */
function webPortOf(response: RpcResponse): number | undefined {
  if (!response.ok || !isRecord(response.result)) return undefined;
  const port = response.result['port'];
  return typeof port === 'number' && Number.isInteger(port) ? port : undefined;
}

function webIsStopped(response: RpcResponse): boolean {
  return (
    response.ok &&
    isRecord(response.result) &&
    response.result['running'] === false &&
    getResultError(response) === undefined
  );
}

/**
 * Preserve front-removal state in JSON even when the stop RPC itself failed.
 *
 * A success already has a result object to annotate. An error envelope has no
 * result by contract, so the additive flag lives at its top level while `ok`
 * and `error` remain untouched for existing consumers.
 */
export function annotateWebStopJsonResponse(
  response: RpcResponse,
  serveRemoved: boolean,
): RpcResponse | (Extract<RpcResponse, { ok: false }> & { tailscaleServeRemoved: true }) {
  if (!serveRemoved) return response;
  if (!response.ok) return { ...response, tailscaleServeRemoved: true };
  if (!isRecord(response.result)) return response;
  return {
    ...response,
    result: { ...response.result, tailscaleServeRemoved: true },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Pick a `host:port` for the `/pair` URL — a reachable LAN/tailnet address if
 * we have one, else fall back to the bind host:port. */
function pickPairHost(urls: string[], info: WebInfo, loopbackOnly: boolean): string {
  if (!loopbackOnly) {
    for (const u of urls) {
      try {
        const parsed = new URL(u);
        if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== '::1') return parsed.host;
      } catch {
        /* ignore malformed */
      }
    }
  }
  // IPv6 literals must be bracketed in a URL authority (`[::1]:7681`).
  const host = info.host ?? '127.0.0.1';
  const authority = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `${authority}:${info.port ?? DEFAULT_PORT}`;
}

/**
 * The origin to print for pairing, scheme included.
 *
 * A named TLS front wins over everything, INCLUDING a loopback bind — that
 * combination is not an edge case, it is what `wmux web --tailscale` produces on
 * purpose (bind 127.0.0.1, let `tailscale serve` terminate HTTPS). `pickPairHost`
 * skips the URL scan when the bind is loopback, which is right for a bare
 * loopback server and wrong the moment a front exists, so the front is checked
 * before that gate rather than inside it.
 *
 * This is also why `--status` needed the front in the first place: `tailnet` is
 * only populated by the invocation that SET UP the serve, so a later `--status`
 * had nothing to go on and printed a loopback URL to an operator holding a
 * phone.
 */
function pickPairOrigin(urls: string[], info: WebInfo, loopbackOnly: boolean): string {
  // Both a Tailscale front and native TLS put an HTTPS address first. Derive
  // the origin from the daemon's advertised URL instead of reconstructing it:
  // native TLS keeps the listener's non-default port, while a front normally
  // terminates on 443.
  const secure = urls.find((url) => url.startsWith('https://'));
  if (secure) {
    try {
      return new URL(secure).origin;
    } catch {
      /* fall through to the bind */
    }
  }
  return `${info.tls ? 'https' : 'http'}://${pickPairHost(urls, info, loopbackOnly)}`;
}

/**
 * The `--status` warning for a server running WITHOUT per-device credentials,
 * or `null` when there is nothing to say.
 *
 * Printed ONLY in the false case. Announcing "per-device credentials: on" at
 * every healthy start would be noise nobody reads; saying nothing when they are
 * off would let an operator believe a lost phone can be cut off individually
 * when the only lever is rotating everybody — so the silence is the defect, not
 * the fallback itself.
 *
 * `undefined` is deliberately NOT a warning. A daemon predating this field
 * cannot answer the question, and inventing a scary alarm for "old daemon" is
 * the same class of lie as staying quiet for a real one.
 *
 * Extracted so the three cases are unit-testable without a daemon or a captured
 * console — the same reason `revokeDeviceAndDisconnect` lives on its own.
 */
export function deviceCredentialWarning(info: Pick<WebInfo, 'deviceCredentials'>): string[] | null {
  if (info.deviceCredentials !== false) return null;
  return [
    '  ⚠ Per-device credentials are OFF — the device roster could not be',
    '    loaded, so pairing is refused: a device could only be given the',
    '    shared token, which nothing can revoke one device at a time.',
    '    Check the daemon log for the reason.',
  ];
}

/**
 * The status without the access token: `token` is left out and every
 * `?token=` address loses that parameter (an address that does not parse is
 * left out). `tokenHidden` says a token was there.
 */
export function withoutToken(result: Record<string, unknown>): Record<string, unknown> {
  const token = result['token'];
  if (typeof token !== 'string' || token === '') return result;
  const rest = { ...result };
  delete rest['token'];
  const urls = Array.isArray(result['urls'])
    ? result['urls'].flatMap((raw) => {
        const url = String(raw);
        let bare: string;
        try {
          const parsed = new URL(url);
          parsed.searchParams.delete('token');
          bare = parsed.toString();
        } catch {
          // Not a URL `new URL` reads (an unbracketed IPv6 host): cut the
          // parameter out of the text instead.
          bare = url.replace(`?token=${token}`, '').replace(`&token=${token}`, '');
        }
        return bare.includes(token) ? [] : [bare];
      })
    : undefined;
  return { ...rest, ...(urls ? { urls } : {}), tokenHidden: true };
}

function report(
  raw: RpcResponse,
  jsonMode: boolean,
  mode: 'start' | 'status',
  showToken: boolean,
  tailnet?: TailnetServe,
): void {
  const response =
    !showToken && raw.ok && isRecord(raw.result) ? { ...raw, result: withoutToken(raw.result) } : raw;
  if (jsonMode) {
    // A `--json` consumer must see the tailnet front door too — it is where the
    // phone connects, and it is nowhere in the daemon's own status payload.
    if (tailnet && response.ok && isRecord(response.result)) {
      return printResult({ ...response, result: { ...response.result, tailscale: tailnet } });
    }
    return printResult(response);
  }
  ensureOk(response);
  const info = response.result as WebInfo & { tokenHidden?: boolean };

  if (!info.running) {
    console.log('wmux web is not running. Start it with `wmux web`.');
    return;
  }

  const urls = info.urls ?? [];
  const exposed = info.host === EXPOSE_HOST || info.host === '::';
  const loopbackOnly = info.host === LOOPBACK_HOST || info.host === '::1';
  const nativeTls = info.tls === true;

  console.log('');
  console.log(`  wmux web ${mode === 'start' ? 'started' : 'running'} — ${info.allowInput ? 'INPUT ENABLED' : 'read-only'}${info.allowUpload ? (info.allowInput ? '  ·  uploads ENABLED' : '  ·  uploads need input') : ''}${info.allowTranscript ? '  ·  transcript ENABLED' : ''}${info.allowDangerousLaunch ? '  ·  DANGEROUS LAUNCH ENABLED' : ''}${info.allowGitWrite ? '  ·  GIT WRITE ENABLED' : ''}${info.inlineImages === false ? '  ·  inline images off' : ''}`);
  console.log(`  bind ${info.host}:${info.port}${typeof info.clients === 'number' ? `  ·  ${info.clients} viewer(s)` : ''}`);
  if (info.trustedProxy) {
    const proxy = info.trustedProxy;
    console.log(`  trusted proxy sign-in: ${proxy.user} in ${proxy.header} from ${proxy.from.join(', ')}`);
    console.log('    Not kept across a daemon restart or a re-run without --trust-proxy-*.');
  }
  console.log('');

  // Severity-ordered warning: even read-only exposes the ENTIRE scrollback.
  console.log('  ⚠ Anyone who opens the page can read the FULL scrollback of the');
  console.log('    selected pane — even in read-only mode. Do not serve panes that');
  console.log('    have secrets, tokens, or private output on screen.');
  console.log('');

  const roster = deviceCredentialWarning(info);
  if (roster) {
    for (const line of roster) console.log(line);
    console.log('');
  }

  if (tailnet) {
    console.log('  Fronted by `tailscale serve` — HTTPS, tailnet-only, no open LAN port.');
    console.log('  The proxy is removed again by `wmux web --stop`.');
    if (exposed) {
      console.log('  ⚠ The bind is ALSO reachable in plaintext on every interface (--expose).');
    }
  } else if (nativeTls) {
    console.log('  Native TLS enabled — HTTPS terminates directly in wmux.');
    console.log('  Certificate trust depends on the certificate and chain you supplied.');
    console.log(
      '  DNS certificates use --allow-host <certificate-dns-name>; IP URLs require matching IP SANs.',
    );
    if (loopbackOnly) {
      console.log('  This bind is LOCAL-ONLY — use --expose or --host for phone access.');
    }
  } else if (loopbackOnly) {
    console.log('  This bind is LOCAL-ONLY (127.0.0.1) — not reachable from your phone.');
    console.log('  For remote access, either:');
    console.log('    • run `wmux web --tailscale` for one-command HTTPS over your tailnet,');
    console.log('    • run `wmux web --expose --tls-cert <cert> --tls-key <key>` for');
    console.log('      native HTTPS on tailnet + LAN, or');
    console.log('    • run `wmux web --expose` to bind plaintext on tailnet + LAN, or');
    console.log('    • keep loopback and front it with `tailscale serve` (adds HTTPS) —');
    console.log('      restart with `wmux web --allow-host <your-magicdns-name>` so the');
    console.log('      proxied Host header is accepted.');
  } else if (exposed) {
    console.log('  ⚠ UNENCRYPTED. Anyone on this network who can sniff traffic (open Wi-Fi,');
    console.log('    ARP spoofing, compromised switch) can read the access token and the');
    console.log('    full scrollback. Use `--tls-cert` + `--tls-key` or `tailscale serve`.');
  }
  if (tailnet) {
    console.log('');
    console.log('  Open on your phone (any device on your tailnet):');
    console.log(`    ${tailnet.url}/${info.token ? `?token=${info.token}` : ''}`);
  } else if (urls.length) {
    console.log('');
    // A front means the phone can reach this even though the bind is loopback.
    const phoneReachable =
      !loopbackOnly || (info.tls !== true && (info.allowedHosts ?? []).length > 0);
    console.log(phoneReachable ? '  Open on your phone (same Tailscale tailnet or LAN):' : '  Open locally:');
    for (const u of urls) console.log(`    ${u}`);
  } else if (info.token) {
    console.log(`  token: ${info.token}`);
  }
  if (info.tokenHidden) {
    console.log('');
    console.log('  The access token is hidden. `wmux web --status --show-token` prints');
    console.log('  it and the addresses that sign in with it, without a restart.');
  }

  // Pairing code: far easier to key in on a phone than the 36-char UUID token.
  // Prefer the tailnet origin, else the first non-loopback URL's host, so the
  // phone hits a reachable /pair.
  if (info.pairCode) {
    const pairOrigin = tailnet ? tailnet.url : pickPairOrigin(urls, info, loopbackOnly);
    console.log('');
    console.log(
      loopbackOnly && nativeTls
        ? '  Pair locally (this bind is not reachable from your phone):'
        : '  Pair from phone (no token typing):',
    );
    console.log(`    open  ${pairOrigin}/pair`);
    console.log(`    enter code  ${info.pairCode}   (valid 10 min, single use)`);
  } else if (info.pairRefusal) {
    // The server withholds the code when it could never be redeemed. Say why
    // instead of silently dropping the whole section — an absent pairing block
    // reads as "this build has no pairing", not as "this bind cannot pair".
    console.log('');
    console.log('  Pairing unavailable:');
    for (const line of info.pairRefusal.detail.split('\n')) console.log(`    ${line}`);
  }
  console.log('');
  if (!info.allowInput) {
    console.log('  Read-only: the browser can watch panes but cannot type.');
    console.log('  Re-run with --allow-input to enable keyboard input.');
  } else {
    console.log('  Input is ENABLED: the browser can type into your panes.');
    // #970 — --allow-input is what arms the permission gate, but the gate is a
    // hook in Claude Code's settings, not something this server can switch on.
    // On the signals-only hook profile no tool call ever raises an approval and
    // nothing else reports it: the phone just never rings. Say it here, where
    // the operator is already reading about what input enabled.
    if (!isPermissionGateInstalled()) {
      console.log('  ⚠ The PreToolUse permission gate hook is NOT installed (signals-only');
      console.log('    hook profile), so no tool call will raise a remote approval. Run');
      console.log('    `wmux setup-hooks --with-gate` and restart your Claude Code sessions.');
    }
  }
  if (info.allowUpload && !info.allowInput) {
    console.log('  Photo upload is on but needs input. A device that cannot type cannot');
    console.log('  use an upload, so every upload is refused. Re-run with --allow-input too.');
  } else if (info.allowUpload) {
    console.log('  Photo upload is ENABLED: a paired phone can write JPEG/PNG files');
    console.log('  into ~/.wmux/uploads/phone. They are deleted after 24 hours.');
  } else {
    console.log('  Photo upload is off. Re-run with --allow-upload to let a paired');
    console.log('  phone send photos into ~/.wmux/uploads/phone.');
  }
  if (info.allowTranscript) {
    console.log('  Transcript access is ENABLED: a paired phone can read the full Claude');
    console.log('  session transcript, including thinking, tool inputs, and file contents');
    console.log('  the agent read.');
  } else {
    console.log('  Transcript access is off. Re-run with --allow-transcript to let a');
    console.log('  paired phone read the full Claude session transcript.');
  }
  if (info.allowDangerousLaunch) {
    console.log('  Dangerous launch is ENABLED: a paired phone with input can start Claude');
    console.log('  with --dangerously-skip-permissions or Codex with approvals and the');
    console.log('  sandbox off. Each launch needs an explicit confirmation and is logged.');
  }
  if (info.allowGitWrite) {
    console.log(`  Git write is ENABLED: a paired phone with an explicit input grant can push,`);
    console.log(`  open PRs and squash-merge${info.gitWriteLogin ? ` as @${info.gitWriteLogin}` : ' once --git-write-login is set'}. Push and merge`);
    console.log('  need a fresh preview and confirmation; force-push is never offered.');
  }
  if (tailnet || nativeTls) {
    console.log('  PWA: served over HTTPS, so "Add to Home Screen", Android install and');
    console.log('  offline caching all work.');
  } else {
    console.log('  PWA: iOS "Add to Home Screen" works over HTTP; Android install');
    console.log('  and offline caching need HTTPS (front it with `tailscale serve`).');
  }
  console.log('');
  console.log('  This stays on across daemon restarts (crash, reboot, update) and the');
  console.log(`  ${info.tokenHidden ? 'access token' : 'token above'} keeps working, so a phone left open reconnects by itself.`);
  console.log('  Stop with `wmux web --stop` — that also revokes every web credential.');
  console.log('');
}
