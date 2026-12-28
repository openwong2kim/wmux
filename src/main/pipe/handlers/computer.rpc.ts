import { createHash } from 'node:crypto';
import type { RpcRouter } from '../RpcRouter';
import type { RpcContext } from '../../../shared/rpc';
import { ComputerError, encodeComputerErrorMessage, withDisposition } from '../../../shared/computer/errors';
import { COMPUTER_CONTROL_ACTIONS, isControlAction, type ObservationMode } from '../../../shared/computer/protocol';
import type { ComputerAgent, ComputerService, ControlParams } from '../../computer/ComputerService';

/**
 * computer.* — desktop computer use (docs/computer-use-design.md).
 *
 * Errors cross the pipe as `[code] message` (encodeComputerErrorMessage) so
 * the MCP tool can recover the code and attach its next steps. The service is
 * resolved lazily: nothing is constructed, and no helper spawned, until an
 * agent actually calls in.
 */
export function registerComputerRpc(
  router: RpcRouter,
  getService: () => ComputerService,
  resolvePtyWorkspace: (ptyId: string) => Promise<string | null>,
  /** The name the person gave a workspace, for the consent prompt. */
  workspaceName: (workspaceId: string) => string | undefined = () => undefined,
  /**
   * Protected browser panes (browser.rpc.ts CallerBrowserProtection): null
   * when the caller may use the desktop, otherwise why not. Absent means no
   * pane can be protected (older wirings, tests).
   */
  callerProtection?: (method: string, ctx: RpcContext | undefined) => Promise<string | null>,
): void {
  // Listing apps needs no identity beyond a named client; getAppState and act
  // are what consent, the lock and snapshots key on. listWindows uses the
  // identity when the caller sends one (titles of consented apps) and
  // otherwise gets an agent with an empty key, for which every title is blank.
  type Identity = 'none' | 'required' | 'optional';
  const wrap = <T>(
    method: string,
    fn: (params: Record<string, unknown>, agent: ComputerAgent) => Promise<T>,
    identity: Identity = 'none',
  ) =>
    async (params: Record<string, unknown>, ctx?: RpcContext): Promise<T> => {
      try {
        const name = requireClient(ctx);
        // A protected pane's agent does not get the desktop: its own Chrome
        // window is one more app it could drive around the pane's browser
        // checks. Asked before anything else; a check that fails refuses.
        if (callerProtection && method !== 'computer.capabilities') {
          let refusal: string | null;
          try {
            refusal = await callerProtection(method, ctx);
          } catch (err) {
            refusal = `wmux could not check the calling pane's browser protection (${err instanceof Error ? err.message : String(err)})`;
          }
          if (refusal !== null) {
            throw new ComputerError('policy_denied', `computer use is not available from a protected browser pane: ${refusal}`);
          }
        }
        // A present but malformed identity is refused, never quietly treated
        // as no identity.
        for (const field of ['senderPtyId', 'callerInstance'] as const) {
          if (params[field] !== undefined && typeof params[field] !== 'string') {
            throw new ComputerError('invalid_argument', `${field} must be a string`);
          }
        }
        const sendsIdentity = params.senderPtyId !== undefined || params.callerInstance !== undefined
          || Boolean(ctx?.commanderWorkspace);
        const agent = identity === 'required' || (identity === 'optional' && sendsIdentity)
          ? await callerAgent(ctx, params, resolvePtyWorkspace, workspaceName)
          : identity === 'optional' ? { key: '', label: name } : unkeyed(name);
        return await fn(params, agent);
      } catch (caught) {
        // An input action refused here, before the service (which stamps
        // its own errors), sent nothing.
        const err = method === 'computer.act' ? withDisposition(caught, 'not_delivered') : caught;
        if (err instanceof ComputerError) throw new Error(encodeComputerErrorMessage(err.toPayload()));
        throw new Error(encodeComputerErrorMessage({ code: 'internal', message: err instanceof Error ? err.message : String(err) }));
      }
    };

  router.register('computer.capabilities', wrap('computer.capabilities', () => getService().capabilities()));

  router.register('computer.listApps', wrap('computer.listApps', () => getService().listApps()));

  router.register('computer.listWindows', wrap('computer.listWindows', (params, agent) =>
    getService().listWindows(agent, typeof params.app === 'string' ? params.app : undefined), 'optional'));

  router.register('computer.getAppState', wrap('computer.getAppState', (params, agent): Promise<unknown> => {
    // The `desktop` action: a read-only agent-desktop command, observed under
    // this method's name so every rule keyed on it applies unchanged.
    if (params.desktop !== undefined) {
      const desktop = params.desktop as { command?: unknown; args?: unknown } | null;
      if (typeof desktop !== 'object' || desktop === null || Array.isArray(desktop)) {
        throw new ComputerError('invalid_argument', 'desktop must be an object with command and args');
      }
      return getService().desktop(agent, {
        command: desktop.command,
        args: desktop.args,
        ...(typeof params.app === 'string' && params.app.length > 0 && { app: params.app }),
        ...(typeof params.window === 'string' && { window: params.window }),
      });
    }
    if (typeof params.app !== 'string' || params.app.length === 0) {
      throw new ComputerError('invalid_argument', 'app is required');
    }
    return getService().getAppState(agent, {
      app: params.app,
      ...(typeof params.window === 'string' && { window: params.window }),
      ...(typeof params.mode === 'string' && { mode: params.mode as ObservationMode }),
    });
  }, 'required'));

  router.register('computer.act', wrap('computer.act', (params, agent): Promise<unknown> => {
    // A desktop ref action: the `desktop` field is read first and travels
    // alone (besides the identity), so no other control field but personWindow can ride on it.
    if (params.desktop !== undefined) {
      const desktop = params.desktop as { command?: unknown; args?: unknown } | null;
      if (typeof desktop !== 'object' || desktop === null || Array.isArray(desktop)) {
        throw new ComputerError('invalid_argument', 'desktop must be an object with command and args');
      }
      const extra = Object.keys(params).filter((k) => k !== 'desktop' && k !== 'personWindow' && k !== 'senderPtyId' && k !== 'callerInstance' && params[k] !== undefined);
      if (extra.length > 0) throw new ComputerError('invalid_argument', `a desktop action takes no ${extra.join(', ')}`);
      if (params.personWindow !== undefined && !isBoolean(params.personWindow)) {
        throw new ComputerError('invalid_argument', 'personWindow must be a boolean');
      }
      return getService().desktopAct(agent, { command: desktop.command, args: desktop.args, personWindow: params.personWindow === true });
    }
    if (typeof params.action !== 'string' || !isControlAction(params.action)) {
      throw new ComputerError('invalid_argument', `action must be one of ${COMPUTER_CONTROL_ACTIONS.join(', ')}`);
    }
    // openApp addresses its app by selector; every other input action by snapshot.
    if (params.action === 'openApp') {
      if (typeof params.app !== 'string' || params.app.trim().length === 0) {
        throw new ComputerError('invalid_argument', 'openApp needs app');
      }
      return getService().openApp(agent, { app: params.app });
    }
    return getService().control(agent, parseControlParams(params));
  }, 'required'));
}

type FieldCheck = (value: unknown) => boolean;
const isString: FieldCheck = (v) => typeof v === 'string';
const isNumber: FieldCheck = (v) => typeof v === 'number' && Number.isFinite(v);
const isStringArray: FieldCheck = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string');
const isBoolean: FieldCheck = (v) => typeof v === 'boolean';
const oneOf = (values: readonly string[]): FieldCheck => (v) => typeof v === 'string' && values.includes(v);

/**
 * The shape of a control call's params, checked at the pipe: any pipe client
 * (not only the MCP tool, whose schema already does this) reaches here. Unknown
 * fields and wrong types are refused, never passed on. What the values mean
 * (keys, chords, snapshot ownership) is ComputerService's to judge.
 */
const CONTROL_FIELDS: Record<Exclude<keyof ControlParams, 'action'>, FieldCheck> = {
  snapshotId: isString,
  index: (v) => Number.isInteger(v) && (v as number) >= 0,
  x: isNumber,
  y: isNumber,
  button: oneOf(['left', 'right', 'middle']),
  clickCount: isNumber,
  modifiers: isStringArray,
  value: isString,
  text: isString,
  key: isString,
  repeat: isNumber,
  keys: isStringArray,
  direction: oneOf(['up', 'down', 'left', 'right']),
  amount: isNumber,
  keepFront: isBoolean,
  personWindow: isBoolean,
  tryBackground: isBoolean,
};

function parseControlParams(params: Record<string, unknown>): ControlParams {
  const control: Record<string, unknown> = { action: params.action };
  for (const [field, value] of Object.entries(params)) {
    // The identity was consumed by the wrapper; the action was checked above.
    if (field === 'action' || field === 'senderPtyId' || field === 'callerInstance' || value === undefined) continue;
    // Own keys only: `constructor` or `toString` must not find Object's.
    const check = Object.prototype.hasOwnProperty.call(CONTROL_FIELDS, field)
      ? (CONTROL_FIELDS as Record<string, FieldCheck>)[field]
      : undefined;
    if (!check) throw new ComputerError('invalid_argument', `${String(params.action)} does not take ${field}`);
    if (!check(value)) throw new ComputerError('invalid_argument', `${field} has the wrong type or value`);
    control[field] = value;
  }
  return control as unknown as ControlParams;
}

const INSTANCE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A named MCP client, not dispatched from the plugin host. */
function requireClient(ctx: RpcContext | undefined): string {
  const name = ctx?.clientName?.trim();
  if (!name) throw new ComputerError('invalid_argument', 'computer use needs an identified MCP client');
  // The iframe plugin host is not a computer-use caller by design; refuse it
  // rather than key it on a name a plugin chose.
  if (ctx?.hostedWorkspace !== undefined) {
    throw new ComputerError('invalid_argument', 'computer use is not available to plugins');
  }
  return name;
}

/** For the methods that key nothing on the caller (listing apps and windows). */
function unkeyed(name: string): ComputerAgent {
  return { key: name, label: name };
}

/** A workspace name as it may appear inside a quoted label. */
function quotable(text: string): string {
  // Workspace names are user- (and agent-) editable: no control characters,
  // and no double quote that could close the label's quotes early.
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/"/g, "'").trim().slice(0, 60);
}

/**
 * The agent identity consent grants, the input lock and snapshot ownership are
 * keyed on. The MCP client name alone is shared by every agent of one kind
 * (all Claude Code panes report the same name), so it is narrowed, in order:
 *
 *   1. `senderPtyId` — the caller's pane from its own PID-map walk, resolved
 *      server-side to the workspace that owns it right now (the fan-out R2
 *      lane). Per pane, so split panes of one workspace are distinct too. A
 *      pty that does not resolve, or disagrees with the caller's workspace
 *      claim, is refused, never demoted.
 *   2. a validated commander token — an orchestrator brain has no pane.
 *   3. otherwise `callerInstance`, a random id each MCP server process mints
 *      once: a caller with no pane (walk miss, external client) is its own
 *      principal and shares nothing with another process. Without one, refuse.
 *
 * Caller-supplied `workspaceId` is never used, and the weak WMUX_PTY_ID env
 * hint is never sent here: an inherited one would put several agents on one
 * pane's grants. `senderPtyId` is still caller-asserted within the same-user
 * ceiling (#113), like fan-out's. Grants live in main's memory only, so a
 * reused ptyId inherits them until wmux restarts or the stop key clears them;
 * a pane moved to another workspace changes key and asks again.
 */
async function callerAgent(
  ctx: RpcContext | undefined,
  params: Record<string, unknown>,
  resolvePtyWorkspace: (ptyId: string) => Promise<string | null>,
  workspaceName: (workspaceId: string) => string | undefined,
): Promise<ComputerAgent> {
  const name = requireClient(ctx);
  // What the person (consent prompt) and other agents (input_busy) see: the
  // client name and the workspace by its name. The key carries pane and
  // workspace ids and stays internal.
  const nameOf = (workspaceId: string): string => {
    let shown: string | undefined;
    try {
      shown = workspaceName(workspaceId);
    } catch {
      shown = undefined;
    }
    return shown ? quotable(shown) : '';
  };
  const inWorkspace = (workspaceId: string, role = 'in') => {
    const clean = nameOf(workspaceId);
    return clean ? `${name} ${role} workspace "${clean}"` : `${name} ${role} a wmux workspace`;
  };
  // What the agent's on-screen marker is named by (agentMarkers.ts).
  const markerName = (workspaceId?: string) => {
    const clean = workspaceId ? nameOf(workspaceId) : '';
    return { client: quotable(name), ...(clean && { workspaceName: clean }) };
  };
  const claim = ctx?.workspaceClaim;
  if (claim?.kind === 'stale') {
    throw new ComputerError('invalid_argument', 'this agent\'s workspace claim is no longer valid');
  }
  const ptyId = typeof params.senderPtyId === 'string' ? params.senderPtyId.trim() : '';
  if (ptyId) {
    let ws: string | null = null;
    try {
      ws = await resolvePtyWorkspace(ptyId);
    } catch {
      ws = null;
    }
    if (!ws) {
      throw new ComputerError('invalid_argument', 'this agent\'s pane could not be verified; if wmux is still starting, try again in a moment');
    }
    if (claim?.kind === 'bound' && claim.workspaceId !== ws) {
      throw new ComputerError('invalid_argument', 'this agent\'s pane and workspace claim disagree');
    }
    return { key: `${name} @ ${ws}/${ptyId}`, label: inWorkspace(ws), ptyId, ...markerName(ws) };
  }
  if (ctx?.commanderWorkspace) {
    return {
      key: `${name} @ ${ctx.commanderWorkspace}/commander`,
      label: inWorkspace(ctx.commanderWorkspace, 'orchestrating'),
      ...markerName(ctx.commanderWorkspace),
    };
  }
  const instance = typeof params.callerInstance === 'string' ? params.callerInstance : '';
  if (!INSTANCE_RE.test(instance)) {
    throw new ComputerError('invalid_argument', 'computer use needs the calling agent\'s pane or session identity');
  }
  const where = claim?.kind === 'bound' ? `@ ${claim.workspaceId}` : '(no pane)';
  // Hashed, so the key never holds an instance id another agent could
  // present as its own (only the label is shown, but keep it that way).
  return {
    key: `${name} ${where} #${createHash('sha256').update(instance).digest('hex').slice(0, 12)}`,
    label: claim?.kind === 'bound' ? inWorkspace(claim.workspaceId) : `${name} (outside wmux panes)`,
    ...markerName(claim?.kind === 'bound' ? claim.workspaceId : undefined),
  };
}
