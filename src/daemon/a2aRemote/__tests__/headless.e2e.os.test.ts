// Two PCs, no app on either: A asks, B runs only the daemon in headless mode
// and starts the agent itself (real git worktree, a fake session port in
// place of the PTY). Real listeners on loopback TLS, as spawn.e2e.os.test.ts.
// Also a start cut between the worktree and the session, then a restart of
// B's stores: nothing of it is left. Hermetic about pane identity: nothing
// here reads WMUX_* from the environment it runs in.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { A2A_FEATURE_SPAWN, A2A_FEATURE_STATUS, type HostId } from '../../../shared/a2aRemote';
import { asSpawnLinkId, spawnFirstMessageId } from '../../../shared/a2aSpawn';
import type { DaemonConfig } from '../../types';
import type { HeadlessStartRecordV1 } from '../headlessStartStore';
import { A2aTaskService } from '../../a2a/A2aTaskService';
import { AppendOnlyLog } from '../../eventlog/AppendOnlyLog';
import { createSpawnWorktree, gitRunner, removeSpawnWorktree } from '../../../main/a2aRemote/spawnWorktree';
import { A2aRemoteController } from '../controller';
import { A2aRemoteDelivery } from '../delivery';
import { ExposedPaneCache } from '../exposedPanes';
import { ExposureStore } from '../exposureStore';
import { HeadlessMode, headlessFlagPath, headlessReleases } from '../headlessMode';
import { HeadlessStartStore } from '../headlessStartStore';
import { A2aHeadlessStarter, headlessTreeId, worktreeUnchanged, type HeadlessSessionInput, type HeadlessSessionPort } from '../headlessStarter';
import { A2A_REMOTE_NOTIFY_METHOD, A2A_REMOTE_RPC } from '../../../shared/a2aRemoteDelivery';
import { ASK_REASON, DAEMON_STOPPED_REASON, endHeadlessOnStop, HeadlessDelivery } from '../headlessDelivery';
import { remoteTaskId } from '../ids';
import { joinRemoteHost } from '../joiner';
import { registerA2aLinkRpc } from '../linkRpc';
import { LinkStore } from '../linkStore';
import { linkAlias } from '../outbound';
import { PeerStore } from '../peerStore';
import { RemoteHostStore } from '../remoteHostStore';
import { createA2aRoutes } from '../routes';
import { A2aServer } from '../server';
import { SpawnLinkStore } from '../spawnLinkStore';
import { SpawnOutgoingStore } from '../spawnOutgoingStore';
import { SpawnPolicyStore } from '../spawnPolicyStore';
import { A2aSpawnReceiver } from '../spawnReceiver';
import { A2aSpawnRequester } from '../spawnRequester';
import { SpawnRequestStore } from '../spawnRequestStore';
import { A2aSpawnStarter } from '../spawnStarter';
import { freePort } from './a2aServerRig';
import { applyTaskQueryView } from '../../../shared/a2aTaskQueryView';
import { remoteTaskViewOf } from '../../../main/worktask/remoteFanout';
import { RemoteA2aBridge } from '../../../main/a2a/RemoteA2aBridge';
import { decideRemoteAnchor } from '../../../renderer/hooks/a2aAddressing';
import type { PaneLeaf, Task } from '../../../shared/types';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 90_000 });

const FAST = { connectMs: 5_000, requestMs: 10_000 };
const TIMING = { backoffMinMs: 30, backoffMaxMs: 150, livenessMs: 10_000, connectMs: 5_000, requestMs: 10_000 };
const PROMPT = 'fix the build';
const quiet = (): void => undefined;

interface Pc {
  name: string;
  dir: string;
  hostId: string;
  remoteHosts: RemoteHostStore;
  delivery: A2aRemoteDelivery;
  server: A2aServer;
  policy: SpawnPolicyStore;
  spawn: A2aSpawnReceiver;
  links: LinkStore;
  tasks: A2aTaskService;
  asks: A2aSpawnRequester | null;
  headless: A2aHeadlessStarter | null;
  starts: HeadlessStartStore | null;
  /** Types the tasks into the (fake) agent and reads its transcript. */
  taskDelivery: HeadlessDelivery | null;
  sessions: FakeSessions;
  /** This PC's daemon RPCs, as a pane would call them. */
  rpc: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  stop: () => Promise<void>;
}

interface FakeSessions extends HeadlessSessionPort {
  made: HeadlessSessionInput[];
  live: Set<string>;
  /** What the fake agent was given, by session. */
  typed: Array<{ sessionId: string; prompt: string }>;
  /** False: the fake agent takes the task and never ends its turn. */
  answers: boolean;
  /** Hold `create` until released (a start cut between the worktree and the session). */
  hold?: Promise<void>;
}

const pcs: Pc[] = [];
const bridges: RemoteA2aBridge[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const bridge of bridges.splice(0)) {
    bridge.stop();
    await bridge.whenIdle();
  }
  for (const pc of pcs) pc.headless?.stop();
  await Promise.all(pcs.splice(0).map((pc) => Promise.race([pc.stop(), new Promise<void>((r) => setTimeout(r, 15_000))])));
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

function fakeSessions(): FakeSessions {
  const s: FakeSessions = {
    made: [],
    live: new Set(),
    typed: [],
    answers: true,
    resolveAgent: async () => '/opt/fake/bin/claude',
    create: async (input) => {
      if (s.hold) await s.hold;
      s.made.push(input);
      s.live.add(input.sessionId);
      return {};
    },
    alive: (id) => s.live.has(id),
    destroy: async (id) => {
      s.live.delete(id);
      return { ok: true };
    },
    killEarlier: async () => ({ ok: true }),
    stillRunning: async () => [],
  };
  return s;
}

/** A git repository with one commit, and a git config of its own (nothing of the user's). */
function makeRepo(dir: string): { repo: string; gitEnv: Record<string, string> } {
  const repo = path.join(dir, 'repo');
  const globalConfig = path.join(dir, 'global.gitconfig');
  fs.writeFileSync(globalConfig, '');
  const gitEnv = { GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1' };
  const g = (...args: string[]): void => void execFileSync('git', args, { cwd: dir, env: { ...process.env, ...gitEnv } });
  fs.mkdirSync(repo);
  g('init', '-q', '-b', 'main', repo);
  g('-C', repo, 'config', 'user.name', 't');
  g('-C', repo, 'config', 'user.email', 't@example.invalid');
  fs.writeFileSync(path.join(repo, 'README.md'), 'r\n');
  g('-C', repo, 'add', '.');
  g('-C', repo, 'commit', '-qm', 'init');
  return { repo, gitEnv };
}

interface HeadlessParts {
  starter: A2aHeadlessStarter;
  starts: HeadlessStartStore;
  spawnStarter: A2aSpawnStarter;
}

/** B's headless side over `a2aDir`: the start record store, the starter and its ports. */
function headlessParts(opts: {
  a2aDir: string; dir: string; gitEnv: Record<string, string>; mode: HeadlessMode; sessions: FakeSessions; runId: string;
  receiver: () => A2aSpawnReceiver; requests: SpawnRequestStore; links: LinkStore; spawnStarter: A2aSpawnStarter; spawnLinks: SpawnLinkStore;
  paneGone?: (workspaceId: string, paneId: string) => Promise<void>;
  startEnding?: (rec: HeadlessStartRecordV1, why: string) => Promise<void>;
}): HeadlessParts {
  const store = { dir: opts.a2aDir, scheduleHarden: quiet };
  const starts = new HeadlessStartStore(store);
  const wtOpts = { worktreesRoot: path.join(opts.dir, 'worktrees'), noHooksDir: path.join(opts.dir, 'no-hooks'), env: opts.gitEnv };
  const starter = new A2aHeadlessStarter({
    mode: opts.mode,
    receiver: {
      claim: (h, s) => opts.receiver().claim(h, s),
      started: (h, s, end) => opts.receiver().started(h, s, end),
      failed: (h, s, code) => opts.receiver().failed(h, s, code),
    },
    requests: opts.requests,
    links: opts.links,
    activationOwed: (linkId) => opts.spawnLinks.get(linkId)?.phase === 'committed',
    starts,
    sessions: () => opts.sessions,
    worktrees: {
      create: (input) => createSpawnWorktree(input, wtOpts),
      remove: (input) => removeSpawnWorktree(input, wtOpts),
      exists: (p) => fs.existsSync(p),
      // `dir` is a realpath already, as createSpawnWorktree resolves its root.
      pathFor: (spawnId) => path.join(wtOpts.worktreesRoot, `remote-${spawnId}`),
      baseOf: async (wt) => {
        const out = await gitRunner(wt, wtOpts)(['rev-parse', 'HEAD']);
        return out.code === 0 ? out.stdout.trim() : null;
      },
      pristine: (wt, base, branch) => worktreeUnchanged(gitRunner(wt, wtOpts), base, branch),
    },
    releases: headlessReleases(opts.a2aDir),
    paneGone: opts.paneGone ?? (async () => undefined),
    abandon: (h, s) => opts.spawnStarter.abandon(h, s),
    ...(opts.startEnding ? { startEnding: opts.startEnding } : {}),
    runId: opts.runId,
    log: quiet,
  });
  return { starter, starts, spawnStarter: opts.spawnStarter };
}

async function makePc(name: string, opts: { headless?: boolean; asking?: boolean } = {}): Promise<Pc> {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'a2a-headless-e2e-')));
  dirs.push(dir);
  const a2aDir = path.join(dir, 'a2a');
  const port = await freePort();
  const store = { dir: a2aDir, scheduleHarden: quiet };
  const log = new AppendOnlyLog({ dir: path.join(dir, 'log'), fsync: () => undefined });
  log.open();
  const tasks = new A2aTaskService({ log, origin: { machineId: name, daemonEpoch: 1 } });
  tasks.restoreFromLog();
  let delivery: A2aRemoteDelivery | null = null;
  let spawnStarter: A2aSpawnStarter | null = null;
  let headless: A2aHeadlessStarter | null = null;
  const links = new LinkStore({
    ...store,
    onTransition: (l) => { delivery?.onLinkTransition(l); spawnStarter?.onLinkTransition(l); headless?.onLinkTransition(l); },
  });
  const exposures = new ExposureStore(store);
  const panes = new ExposedPaneCache();
  const peers = new PeerStore(store);
  const remoteHosts = new RemoteHostStore({ dir: a2aDir });
  const policy = new SpawnPolicyStore(store);
  const requests = new SpawnRequestStore(store);
  const sessions = fakeSessions();
  const spawnLinks = new SpawnLinkStore(store);
  fs.mkdirSync(a2aDir, { recursive: true });
  if (opts.headless) {
    fs.writeFileSync(headlessFlagPath(a2aDir), 'on\n');
    spawnStarter = new A2aSpawnStarter({
      links, spawnLinks, exposures, taskService: tasks, policy,
      hostName: () => 'PC-A', aliasFor: (l) => linkAlias(l, 'PC-A'), broadcast: quiet, log: quiet,
    });
  }
  const mode = new HeadlessMode({ a2aDir, appHostAtBoot: false });
  const asks = opts.asking
    ? new A2aSpawnRequester({
      store: new SpawnOutgoingStore(store),
      links,
      taskService: tasks,
      enqueue: (h, env) => void delivery!.outbox.enqueue(h, env),
      hosts: () => delivery!.status().map((h) => ({ hostId: h.hostId, name: h.name, online: h.state === 'connected' })),
      features: (h) => delivery!.peerFeatures(h),
      aliasFor: (l) => linkAlias(l, 'PC'),
      broadcast: quiet,
      log: quiet,
    })
    : null;
  const started = spawnStarter;
  const spawn = new A2aSpawnReceiver({
    policy,
    requests,
    enqueue: (h, env) => void delivery!.outbox.enqueue(h, env),
    agentInstalled: async () => true,
    // No app here: it never catches up. Headless mode does not wait for it.
    appReady: () => false,
    headless: () => mode.active(),
    onChange: (h, spawnId, state) => {
      if (state === 'approved') void headless?.start(h as HostId, spawnId);
    },
    ...(asks ? {
      isOutstanding: (h, id) => asks.isOutstanding(h, id),
      onResult: (from, result) => asks.onResult(from, result),
      onTargets: (from, t) => asks.onTargets(from, t),
    } : {}),
    ...(started ? { start: started, abandon: (h, id) => started.abandon(h, id), liveSpawns: (h) => started.liveCount(h) } : {}),
    log: quiet,
  });
  const routes = createA2aRoutes({ exposures, panes, links, broadcast: quiet, log: quiet });
  const config = { a2aRemote: { enabled: true, port } } as unknown as DaemonConfig;
  const server = new A2aServer({
    controller: new A2aRemoteController({ config, persist: quiet }),
    identityDir: a2aDir,
    peers,
    onPeerRevoked: (hostId) => delivery?.onPeerRevoked(hostId),
    routes,
    hostname: () => name,
    ipv4s: () => ['127.0.0.1'],
    bindHost: '127.0.0.1',
    log: quiet,
  });
  await server.whenIdle();
  const handlers = new Map<string, (p: Record<string, unknown>) => Promise<unknown>>();
  const onRpc = (m: string, h: (p: Record<string, unknown>) => Promise<unknown>): void => void handlers.set(m, h);
  registerA2aLinkRpc(onRpc, {
    links, exposures, panes, remoteHosts, broadcast: quiet, log: quiet, timeouts: FAST,
    notifyLinkChange: (...args) => delivery?.notifyLinkChange(...args),
  });
  delivery = new A2aRemoteDelivery({
    dir: a2aDir,
    links,
    taskService: tasks,
    peers,
    remoteHosts,
    broadcast: quiet,
    refreshLink: (linkId) => handlers.get('a2a.remote.links.refresh')!({ linkId }),
    spawn,
    ...(started ? { spawnLinks: started } : {}),
    ...(asks ? { spawnAsks: asks } : {}),
    features: [A2A_FEATURE_SPAWN, A2A_FEATURE_STATUS],
    log: quiet,
    timing: TIMING,
    heartbeatMs: 200,
    syncMs: 50,
  });
  delivery.registerRoutes(routes);
  delivery.registerRpc(onRpc);
  delivery.start();
  let starts: HeadlessStartStore | null = null;
  let taskDelivery: HeadlessDelivery | null = null;
  if (opts.headless && spawnStarter) {
    const { gitEnv } = makeRepo(dir);
    const parts = headlessParts({
      a2aDir, dir, gitEnv, mode, sessions, runId: 'run-1', receiver: () => spawn, requests, links, spawnStarter, spawnLinks,
      paneGone: async (workspaceId, paneId) => void (await handlers.get('a2a.remote.local.paneGone')!({ workspaceId, paneId, reason: 'pane-closed' })),
      startEnding: (rec, why) => taskDelivery?.startEnding(rec, why) ?? Promise.resolve(),
    });
    headless = parts.starter;
    starts = parts.starts;
    // As index.ts wires it: the delivery RPCs in-process, the ledger's transition and the sync.
    const call = async (method: string, params: Record<string, unknown>): Promise<{ ok: boolean; error?: string }> => {
      const res = (await handlers.get(method)!(params)) as { ok?: unknown; error?: unknown };
      return { ok: res?.ok === true, ...(typeof res?.error === 'string' ? { error: res.error } : {}) };
    };
    const transcripts = path.join(dir, 'transcripts');
    fs.mkdirSync(transcripts, { recursive: true });
    taskDelivery = new HeadlessDelivery({
      mode,
      starts: parts.starts,
      runId: 'run-1',
      tasks: { pending: () => tasks.listRemotePending(), remote: () => tasks.listRemote(), held: () => tasks.listRemoteHeld(), get: (id) => tasks.getTask(id) },
      mark: (input) => call('a2a.remote.mark', input),
      rejectHeld: (input) => call('a2a.remote.rejectHeld', input),
      followUpsDirect: () => policy.get().followUps === 'direct',
      // The fake agent: records the prompt and writes its turn as Claude Code would.
      deliver: async (sessionId, _agent, prompt, authorized, onWrite) => {
        if (!authorized()) return 'busy';
        onWrite();
        sessions.typed.push({ sessionId, prompt });
        const at = (n: number): string => new Date(Date.now() + n).toISOString();
        fs.appendFileSync(path.join(transcripts, `${sessionId}.jsonl`), [
          { type: 'user', uuid: 'u1', timestamp: at(0), message: { role: 'user', content: prompt } },
          ...(sessions.answers ? [{ type: 'assistant', uuid: 'a1', timestamp: at(1), message: { role: 'assistant', content: [{ type: 'text', text: 'PONG\nLinux' }], stop_reason: 'end_turn' } }] : []),
        ].map((e) => `${JSON.stringify(e)}\n`).join(''));
        return 'sent';
      },
      transcriptPath: (sessionId) => path.join(transcripts, `${sessionId}.jsonl`),
      transcriptSize: (file) => (fs.existsSync(file) ? fs.statSync(file).size : 0),
      reply: (input) => call('a2a.remote.reply', input),
      transition: async ({ taskId, workspaceId, to, summary }) => {
        const moved = await tasks.transition({ taskId, to, callerWorkspaceId: workspaceId, ...(summary ? { evidence: { summary, items: [] } } : {}) });
        if (moved.ok) await delivery!.syncTask(taskId);
        return moved.ok ? { ok: true } : { ok: false, error: moved.error };
      },
      log: quiet,
    });
  }
  const pc: Pc = {
    name, dir, hostId: server.ensureIdentity().hostId, remoteHosts, delivery, server, policy, spawn, links, tasks, asks, headless, starts, sessions, taskDelivery,
    rpc: (method, params) => handlers.get(method)!(params),
    stop: async () => {
      await delivery!.stop();
      server.dispose();
      await server.whenIdle();
      log.close();
    },
  };
  pcs.push(pc);
  return pc;
}

async function pair(joiner: Pc, server: Pc): Promise<void> {
  const res = await joinRemoteHost(server.server.beginPairing().invite, {
    self: () => joiner.server.ensureIdentity(),
    selfName: joiner.name,
    remoteHosts: joiner.remoteHosts,
    timeouts: FAST,
  });
  expect(res.ok).toBe(true);
  joiner.delivery.syncSessions();
}

async function until(cond: () => boolean, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** B (the box) allows A, claude and its repository as root `web`, approval by allow list only. */
async function allow(b: Pc, aHostId: string, rules: Array<{ hostId: string; rootId: string; agent: 'claude' }>, followUps: 'direct' | 'ask' = 'direct'): Promise<void> {
  const set = await b.policy.set({
    v: 1, enabled: true, approval: 'allow-list', followUps, permissionMode: 'auto',
    hosts: { [aHostId]: { allowed: true } }, roots: [{ id: 'web', label: 'Web', path: path.join(b.dir, 'repo') }], agents: ['claude'], rules, version: 0,
  });
  expect(set.ok).toBe(true);
}

async function ask(a: Pc, b: Pc, fromPtyId?: string): Promise<string> {
  b.spawn.sendTargets({ ...b.policy.get(), hosts: {} });
  await until(() => a.asks!.list().places.some((p) => p.hostId === b.hostId && p.supported && p.targets !== undefined));
  const asked = a.asks!.ask({
    pc: b.hostId, agent: 'claude', folder: { root: 'web' }, text: PROMPT,
    from: { kind: 'pane', workspaceId: 'ws-a', paneId: 'pane-a' }, callerKey: 'pane-a', ...(fromPtyId ? { fromPtyId } : {}),
  });
  expect(asked).toMatchObject({ ok: true });
  return asked.ok ? asked.spawn.spawnId : '';
}

describe('headless remote spawn, two PCs and no app', () => {
  it('a request no rule matches is refused at once, and nothing is created', async () => {
    const a = await makePc('PC-A', { asking: true });
    const b = await makePc('PC-B', { headless: true });
    await pair(a, b);
    await allow(b, a.hostId, []);
    const spawnId = await ask(a, b);
    await until(() => a.asks!.list(spawnId).requests[0]?.state === 'refused', 10_000);
    expect(a.asks!.list(spawnId).requests[0]).toMatchObject({ code: 'not-allowed' });
    expect(b.sessions.made).toEqual([]);
    expect(b.starts!.list()).toEqual([]);
    expect(fs.existsSync(path.join(b.dir, 'worktrees'))).toBe(false);
  });

  /** A started request on B for A, and the id of its first task. */
  async function startedTask(a: Pc, b: Pc, followUps: 'direct' | 'ask' = 'direct', fromPtyId?: string): Promise<{ spawnId: string; taskId: string; rec: HeadlessStartRecordV1; linkId: string }> {
    await pair(a, b);
    await allow(b, a.hostId, [{ hostId: a.hostId, rootId: 'web', agent: 'claude' }], followUps);
    const spawnId = await ask(a, b, fromPtyId);
    await until(() => a.asks!.list(spawnId).requests[0]?.state === 'started');
    const linkId = asSpawnLinkId(a.asks!.list(spawnId).requests[0].linkId)!;
    const taskId = remoteTaskId(linkId, spawnFirstMessageId(linkId));
    await until(() => b.tasks.getTask(taskId) !== undefined);
    return { spawnId, taskId, rec: b.starts!.get(a.hostId, spawnId)!, linkId };
  }

  /** The asking pane sends a later task to the agent it started (a follow-up). */
  async function followUp(a: Pc, b: Pc, linkId: string, text: string): Promise<string> {
    const res = (await a.rpc(A2A_REMOTE_RPC.sendTask, { linkId, from: { workspaceId: 'ws-a', name: 'Web', paneId: 'pane-a' }, title: text, text })) as { ok: boolean; taskId: string; error?: string };
    expect(res).toMatchObject({ ok: true });
    await until(() => b.tasks.getTask(res.taskId) !== undefined);
    return res.taskId;
  }

  it('follow-ups with `direct`: each is typed in after the previous answer and answered in turn', async () => {
    const a = await makePc('PC-A', { asking: true });
    const b = await makePc('PC-B', { headless: true });
    const { taskId, rec, linkId } = await startedTask(a, b);
    await b.taskDelivery!.tick();
    await b.taskDelivery!.tick();
    await until(() => a.tasks.getTask(taskId)?.status.state === 'input-required');
    const second = await followUp(a, b, linkId, 'and now the kernel version');
    await b.taskDelivery!.tick();
    await b.taskDelivery!.tick();
    await until(() => a.tasks.getTask(second)?.status.state === 'input-required');
    expect(b.sessions.typed).toEqual([{ sessionId: rec.sessionId, prompt: PROMPT }, { sessionId: rec.sessionId, prompt: 'and now the kernel version' }]);
    expect(a.tasks.getTask(second)?.history.at(-1)).toMatchObject({ role: 'agent', parts: [{ kind: 'text', text: 'PONG\nLinux' }] });
    // The first task's own answer stands.
    expect(a.tasks.getTask(taskId)?.status.state).toBe('input-required');
  });

  it('a reply the asking pane sends on its task (`direct`): typed in as that task\'s next turn, and answered on it', async () => {
    const a = await makePc('PC-A', { asking: true });
    const b = await makePc('PC-B', { headless: true });
    const { taskId, rec } = await startedTask(a, b);
    await b.taskDelivery!.tick();
    await b.taskDelivery!.tick();
    await until(() => a.tasks.getTask(taskId)?.status.state === 'input-required');
    expect(await a.rpc(A2A_REMOTE_RPC.reply, { taskId, workspaceId: 'ws-a', text: 'and now the kernel version' })).toMatchObject({ ok: true });
    await until(() => (b.tasks.getTask(taskId)?.metadata.remote as { inbox?: unknown[] })?.inbox?.length === 1);
    await b.taskDelivery!.tick();
    await b.taskDelivery!.tick();
    expect(b.sessions.typed).toEqual([{ sessionId: rec.sessionId, prompt: PROMPT }, { sessionId: rec.sessionId, prompt: 'and now the kernel version' }]);
    await until(() => (a.tasks.getTask(taskId)?.history.filter((m) => m.role === 'agent').length ?? 0) === 2);
    await until(() => a.tasks.getTask(taskId)?.status.state === 'input-required');
  });

  it('a follow-up with `ask`: refused at once, the asking PC sees why; nothing typed for it', async () => {
    const a = await makePc('PC-A', { asking: true });
    const b = await makePc('PC-B', { headless: true });
    const { taskId, linkId } = await startedTask(a, b, 'ask');
    await b.taskDelivery!.tick();
    await b.taskDelivery!.tick();
    await until(() => a.tasks.getTask(taskId)?.status.state === 'input-required');
    const second = await followUp(a, b, linkId, 'and now the kernel version');
    expect(b.tasks.getTask(second)?.metadata.remote).toMatchObject({ held: 'awaiting-approval' });
    await b.taskDelivery!.tick();
    await until(() => a.tasks.getTask(second)?.status.state === 'failed');
    expect(JSON.stringify(a.tasks.getTask(second)?.status)).toContain(ASK_REASON);
    expect(b.sessions.typed).toHaveLength(1);
  });

  it('the task is typed into the agent the daemon started, and its answer comes back as the reply, input-required on both PCs', async () => {
    const a = await makePc('PC-A', { asking: true });
    const b = await makePc('PC-B', { headless: true });
    const { taskId, rec } = await startedTask(a, b);
    await b.taskDelivery!.tick();
    expect(b.sessions.typed).toEqual([{ sessionId: rec.sessionId, prompt: PROMPT }]);
    await b.taskDelivery!.tick();
    await until(() => a.tasks.getTask(taskId)?.status.state === 'input-required');
    expect(a.tasks.getTask(taskId)?.history.at(-1)).toMatchObject({ role: 'agent', parts: [{ kind: 'text', text: 'PONG\nLinux' }] });
    expect(b.tasks.getTask(taskId)?.status.state).toBe('input-required');
    expect(b.tasks.getTask(taskId)?.metadata.remote).toMatchObject({ delivered: true });
    // Typed once.
    await b.taskDelivery!.tick();
    expect(b.sessions.typed).toHaveLength(1);
  });

  /**
   * A's main (the real RemoteA2aBridge) and, in place of its renderer, the
   * renderer's own anchor decision over A's caller pane: the answer the
   * pane would get. Every reply's outcome is recorded.
   */
  function callerSide(a: Pc, surfaces: Array<{ id: string; ptyId: string }>): { bridge: RemoteA2aBridge; outcomes: unknown[] } {
    const leaves = [{ id: 'pane-a', type: 'leaf', activeSurfaceId: surfaces[0].id, surfaces: surfaces.map((x) => ({ ...x, title: x.id, shell: '', cwd: '' })) }] as unknown as PaneLeaf[];
    const outcomes: unknown[] = [];
    const bridge = new RemoteA2aBridge({
      daemonRpc: (method, params) => a.rpc(method, params),
      sendToRenderer: async (method, params) => {
        if (method !== A2A_REMOTE_NOTIFY_METHOD) return { ok: true, delivered: true };
        const task = params['task'] as Task;
        const item = (task.metadata.remote as { inbox?: Array<{ messageId: string; kind: string }> }).inbox?.find((i) => i.messageId === params['messageId']);
        if (item?.kind !== 'reply') return { ok: true, delivered: true };
        const to = decideRemoteAnchor(leaves, task.metadata.from, params['resnapshot'] === true, () => true);
        const out = 'held' in to ? { ok: true, delivered: false, held: to.held } : { ok: true, delivered: true, ptyId: to.pty };
        outcomes.push(out);
        return out;
      },
      onDaemonEvent: () => () => undefined,
      backstopMs: 50,
      log: quiet,
    });
    bridge.start();
    bridges.push(bridge);
    return { bridge, outcomes };
  }

  it('a fan-out caller\'s pty is its first task\'s anchor: the box\'s reply reaches that pane with no Retry', async () => {
    const a = await makePc('PC-A', { asking: true });
    const b = await makePc('PC-B', { headless: true });
    const { taskId } = await startedTask(a, b, 'direct', 'pty-a');
    expect(a.tasks.getTask(taskId)?.metadata.from).toMatchObject({ paneId: 'pane-a', ptyId: 'pty-a' });
    // The pane holds a shell tab beside the agent: only the stamped pty is the anchor.
    const { outcomes } = callerSide(a, [{ id: 'surf-a', ptyId: 'pty-a' }, { id: 'surf-sh', ptyId: 'pty-sh' }]);
    await b.taskDelivery!.tick();
    await b.taskDelivery!.tick();
    await until(() => outcomes.length > 0);
    expect(outcomes[0]).toEqual({ ok: true, delivered: true, ptyId: 'pty-a' });
    const reply = (a.tasks.getTask(taskId)?.metadata.remote as { inbox?: Array<{ kind: string; delivered?: boolean; held?: string }> }).inbox?.find((i) => i.kind === 'reply');
    await until(() => (a.tasks.getTask(taskId)?.metadata.remote as { inbox?: Array<{ kind: string; delivered?: boolean }> }).inbox?.some((i) => i.kind === 'reply' && i.delivered === true) === true);
    expect(reply?.held).toBeUndefined();
  });

  it('with no pty stamped (an older request) and two terminals in the pane, the reply is held, never guessed', async () => {
    const a = await makePc('PC-A', { asking: true });
    const b = await makePc('PC-B', { headless: true });
    const { taskId } = await startedTask(a, b);
    expect(a.tasks.getTask(taskId)?.metadata.from.ptyId).toBeUndefined();
    const { outcomes } = callerSide(a, [{ id: 'surf-a', ptyId: 'pty-a' }, { id: 'surf-b', ptyId: 'pty-b' }]);
    await b.taskDelivery!.tick();
    await b.taskDelivery!.tick();
    await until(() => (a.tasks.getTask(taskId)?.metadata.remote as { inbox?: Array<{ kind: string; held?: string }> }).inbox?.some((i) => i.kind === 'reply' && i.held === 'occupant-changed') === true);
    // The box sends its state after the reply, as a message of its own.
    await until(() => a.tasks.getTask(taskId)?.status.state === 'input-required');
    expect(outcomes).toEqual([{ ok: true, delivered: false, held: 'occupant-changed' }]);
    // The fan-out row learns it from the state view, so the caller is still told (the reply never reached the pane).
    const [view] = applyTaskQueryView([a.tasks.getTask(taskId)!], { view: 'state', taskIds: [taskId] }).flatMap(remoteTaskViewOf);
    expect(view).toMatchObject({ state: 'input-required', replyHeld: true });
  });

  it('a status with the worktree facts crosses the link: the asking PC\'s state view hands them to its fan-out row as sent', async () => {
    const a = await makePc('PC-A', { asking: true });
    const b = await makePc('PC-B', { headless: true });
    const { taskId } = await startedTask(a, b);
    const progress = { head: 'abc1234def56', committedAt: '2026-11-24T01:00:00.000Z', changedFiles: 3 };
    expect(b.delivery.sendStatus(taskId, { kind: 'waiting-input', since: new Date().toISOString(), detail: { progress } })).toEqual({ ok: true });
    // As the daemon's a2a.task.query serves it: the kept status on the task, then the state view.
    const shown = (): Task => a.delivery.withRemoteStatus(a.tasks.getTask(taskId)!);
    await until(() => (shown().metadata.remote as { status?: unknown } | undefined)?.status !== undefined);
    const [view] = applyTaskQueryView([shown()], { view: 'state', taskIds: [taskId] }).flatMap(remoteTaskViewOf);
    expect(view.status).toMatchObject({ kind: 'waiting-input', progress });
  });

  it('nothing is typed in while headless mode is off', async () => {
    const a = await makePc('PC-A', { asking: true });
    const b = await makePc('PC-B', { headless: true });
    const { taskId } = await startedTask(a, b);
    fs.rmSync(headlessFlagPath(path.join(b.dir, 'a2a')));
    await b.taskDelivery!.tick();
    await b.taskDelivery!.tick();
    expect(b.sessions.typed).toEqual([]);
    expect(b.tasks.getTask(taskId)?.metadata.remote).not.toMatchObject({ delivered: true });
  });

  it('the daemon stopping: an answered task is canceled on the asking PC with why before the links close, not left to a broken link', async () => {
    const a = await makePc('PC-A', { asking: true });
    const b = await makePc('PC-B', { headless: true });
    const { taskId } = await startedTask(a, b);
    await b.taskDelivery!.tick();
    await b.taskDelivery!.tick();
    await until(() => a.tasks.getTask(taskId)?.status.state === 'input-required');
    // As the daemon's shutdown runs it: the starts end, the peers take it, then the links close and the
    // process is gone (its server with it: nothing queued later would ever leave).
    await endHeadlessOnStop(b.taskDelivery, b.delivery, quiet);
    // Taken: the asking PC acknowledged every reply and state queued for the task.
    expect(await b.delivery.drain([taskId], 0)).toBe(true);
    await b.delivery.stop();
    b.server.dispose();
    await until(() => a.tasks.getTask(taskId)?.status.state === 'canceled');
    const said = a.tasks.getTask(taskId)?.history.filter((m) => m.role === 'agent').map((m) => m.parts.map((p) => (p.kind === 'text' ? p.text : '')).join(''));
    expect(said).toEqual(['PONG\nLinux', `Canceled: the agent ended: ${DAEMON_STOPPED_REASON}`]);
  });

  for (const slow of [false, true]) {
    it(`done, then its session ends${slow ? ', its cancel not carried before the link ends' : ''}: the asking PC's fan-out row is not failed, its reply kept`, async () => {
      const a = await makePc('PC-A', { asking: true });
      const b = await makePc('PC-B', { headless: true });
      const { taskId, rec } = await startedTask(a, b);
      await b.taskDelivery!.tick();
      await b.taskDelivery!.tick();
      await until(() => a.tasks.getTask(taskId)?.status.state === 'input-required');
      // A slow or briefly lost connection: nothing B queues meanwhile is carried until the link has ended.
      const carry = b.delivery as unknown as { onEnqueue(rec: { hostId: string }): void };
      const held = slow ? vi.spyOn(carry, 'onEnqueue').mockImplementation(() => undefined) : null;
      b.sessions.live.delete(rec.sessionId);
      b.headless!.onSessionGone(rec.sessionId);
      await b.headless!.reconcile();
      if (held) {
        // The link has ended there: what was queued for the task was refused, only the link's notice is owed.
        await until(() => b.delivery.outbox.pending(a.hostId as HostId).every((r) => r.envelope.kind === 'link'));
        held.mockRestore();
        carry.onEnqueue({ hostId: a.hostId });
      }
      await until(() => ['failed', 'canceled'].includes(a.tasks.getTask(taskId)?.status.state ?? ''));
      const caller = a.tasks.getTask(taskId)!;
      expect(caller.history.some((m) => m.role === 'agent' && m.parts.some((p) => p.kind === 'text' && p.text === 'PONG\nLinux'))).toBe(true);
      // What main's follow pass reads (the state view): a failure it maps to `cancelled`, or the cancel itself.
      const [view] = applyTaskQueryView([caller], { view: 'state', taskIds: [taskId] }).flatMap(remoteTaskViewOf);
      if (view.state === 'failed') expect(view).toMatchObject({ answered: true, linkEnded: true });
      else expect(view.state).toBe('canceled');
    });
  }

  it('an agent whose session ends mid-turn: the asking PC sees the task failed, with why', async () => {
    const a = await makePc('PC-A', { asking: true });
    const b = await makePc('PC-B', { headless: true });
    b.sessions.answers = false;
    const { taskId, rec } = await startedTask(a, b);
    await b.taskDelivery!.tick();
    await b.taskDelivery!.tick();
    expect(b.tasks.getTask(taskId)?.status.state).toBe('working');
    b.sessions.live.delete(rec.sessionId);
    b.headless!.onSessionGone(rec.sessionId);
    await b.headless!.reconcile();
    await until(() => a.tasks.getTask(taskId)?.status.state === 'failed');
    expect(JSON.stringify(a.tasks.getTask(taskId)?.status)).toContain("the agent's session ended");
  });

  it('a request a rule matches is started by the daemon: worktree, session, `started` with that session, and the prompt only as the first task', async () => {
    const a = await makePc('PC-A', { asking: true });
    const b = await makePc('PC-B', { headless: true });
    await pair(a, b);
    await allow(b, a.hostId, [{ hostId: a.hostId, rootId: 'web', agent: 'claude' }]);
    const spawnId = await ask(a, b);
    await until(() => a.asks!.list(spawnId).requests[0]?.state === 'started');

    const rec = b.starts!.get(a.hostId, spawnId)!;
    expect(rec).toMatchObject({ phase: 'started', lineage: `remote-spawn:${a.hostId}` });
    expect(fs.existsSync(path.join(b.dir, 'worktrees', `remote-${headlessTreeId(a.hostId, spawnId)}`))).toBe(true);
    expect(b.sessions.made).toHaveLength(1);
    expect(b.sessions.made[0]).toMatchObject({ sessionId: rec.sessionId, workspaceId: rec.workspaceId, agentBin: '/opt/fake/bin/claude' });
    expect(JSON.stringify(b.sessions.made[0])).not.toContain(PROMPT);

    const linkId = asSpawnLinkId(a.asks!.list(spawnId).requests[0].linkId)!;
    expect(a.links.get(linkId)).toMatchObject({ state: 'active', remote: { hostId: b.hostId, kind: 'pane', workspaceId: rec.workspaceId, paneId: rec.sessionId } });
    const task = b.tasks.getTask(remoteTaskId(linkId, spawnFirstMessageId(linkId)));
    expect(task?.metadata.to).toMatchObject({ workspaceId: rec.workspaceId, paneId: rec.sessionId });
    expect(task?.history[0].parts).toEqual([{ kind: 'text', text: PROMPT }]);

    // The agent wrote something: its worktree is kept when it ends.
    fs.writeFileSync(path.join(b.dir, 'worktrees', `remote-${headlessTreeId(a.hostId, spawnId)}`, 'notes.txt'), 'work\n');
    // The agent's session ends: its link breaks on both PCs and nothing counts as live.
    b.sessions.live.delete(rec.sessionId);
    b.headless!.onSessionGone(rec.sessionId);
    await b.headless!.reconcile();
    expect(b.links.get(linkId)?.state).toBe('broken');
    await until(() => a.links.get(linkId)?.state === 'broken');
    expect(b.starts!.get(a.hostId, spawnId)?.phase).toBe('ended');
    // The worktree (the agent's work) is kept.
    expect(fs.existsSync(path.join(b.dir, 'worktrees', `remote-${headlessTreeId(a.hostId, spawnId)}`))).toBe(true);
  });

  it('removing the asking PC ends its agent here', async () => {
    const a = await makePc('PC-A', { asking: true });
    const b = await makePc('PC-B', { headless: true });
    await pair(a, b);
    await allow(b, a.hostId, [{ hostId: a.hostId, rootId: 'web', agent: 'claude' }]);
    const spawnId = await ask(a, b);
    await until(() => a.asks!.list(spawnId).requests[0]?.state === 'started');
    const rec = b.starts!.get(a.hostId, spawnId)!;
    expect(b.sessions.live.has(rec.sessionId)).toBe(true);
    // The unpair cascade: the PC's links end and its requests are forgotten.
    b.links.forgetHost(a.hostId as HostId);
    await b.headless!.reconcile();
    expect(b.sessions.live.has(rec.sessionId)).toBe(false);
    // Its worktree was left unchanged (no commit, clean): removed with its branch, and nothing is left to list.
    expect(b.starts!.get(a.hostId, spawnId)).toBeUndefined();
    expect(fs.existsSync(path.join(b.dir, 'worktrees', `remote-${headlessTreeId(a.hostId, spawnId)}`))).toBe(false);
  });

  it('a worktree holding only ignored files the agent wrote is kept', async () => {
    const a = await makePc('PC-A', { asking: true });
    const b = await makePc('PC-B', { headless: true });
    await pair(a, b);
    await allow(b, a.hostId, [{ hostId: a.hostId, rootId: 'web', agent: 'claude' }]);
    const spawnId = await ask(a, b);
    await until(() => a.asks!.list(spawnId).requests[0]?.state === 'started');
    const wt = path.join(b.dir, 'worktrees', `remote-${headlessTreeId(a.hostId, spawnId)}`);
    // No commit, nothing git status lists by default: the agent's output is all ignored.
    fs.appendFileSync(path.join(b.dir, 'repo', '.git', 'info', 'exclude'), 'out/\n');
    fs.mkdirSync(path.join(wt, 'out'));
    fs.writeFileSync(path.join(wt, 'out', 'report.md'), 'the agent\'s work\n');
    b.links.forgetHost(a.hostId as HostId);
    await b.headless!.reconcile();
    expect(b.starts!.get(a.hostId, spawnId)?.phase).toBe('ended');
    expect(fs.readFileSync(path.join(wt, 'out', 'report.md'), 'utf8')).toBe('the agent\'s work\n');
  });

  it('a commit left on its branch is kept, even with the worktree back on the base commit', async () => {
    const a = await makePc('PC-A', { asking: true });
    const b = await makePc('PC-B', { headless: true });
    await pair(a, b);
    await allow(b, a.hostId, [{ hostId: a.hostId, rootId: 'web', agent: 'claude' }]);
    const spawnId = await ask(a, b);
    await until(() => a.asks!.list(spawnId).requests[0]?.state === 'started');
    const wt = path.join(b.dir, 'worktrees', `remote-${headlessTreeId(a.hostId, spawnId)}`);
    const git = (...args: string[]): string => execFileSync('git', ['-C', wt, ...args], {
      env: { ...process.env, GIT_CONFIG_GLOBAL: path.join(b.dir, 'global.gitconfig'), GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8',
    }).trim();
    const base = git('rev-parse', 'HEAD');
    // The agent commits, then checks the base out again (detached): HEAD and status look untouched.
    fs.writeFileSync(path.join(wt, 'work.txt'), 'work\n');
    git('add', '.');
    git('commit', '-qm', 'work');
    const work = git('rev-parse', 'HEAD');
    git('checkout', '-q', '--detach', base);
    b.links.forgetHost(a.hostId as HostId);
    await b.headless!.reconcile();
    expect(b.starts!.get(a.hostId, spawnId)?.phase).toBe('ended');
    expect(git('rev-parse', `refs/heads/wmux/remote/${headlessTreeId(a.hostId, spawnId)}`)).toBe(work);
    expect(fs.existsSync(wt)).toBe(true);
  });

  /**
   * B's daemon "dies" with the worktree made and no session; `cut` changes what
   * it left on disk. Then a new daemon run over the same files reconciles:
   * nothing of the start is left, its branch and git's worktree entry included.
   */
  async function cutThenRestart(cut: (b: Pc, hostId: string, spawnId: string, wt: string) => void = () => undefined): Promise<void> {
    const a = await makePc('PC-A', { asking: true });
    const b = await makePc('PC-B', { headless: true });
    await pair(a, b);
    await allow(b, a.hostId, [{ hostId: a.hostId, rootId: 'web', agent: 'claude' }]);
    // The session never comes: the daemon "dies" with the worktree made.
    b.sessions.hold = new Promise<void>(() => undefined);
    const spawnId = await ask(a, b);
    const wt = path.join(b.dir, 'worktrees', `remote-${headlessTreeId(a.hostId, spawnId)}`);
    await until(() => fs.existsSync(wt) && b.starts!.get(a.hostId, spawnId)?.worktreePath !== undefined);
    b.headless!.stop();
    cut(b, a.hostId, spawnId, wt);

    // A new daemon run over the same files: its stores, receiver and starter.
    const a2aDir = path.join(b.dir, 'a2a');
    const store = { dir: a2aDir, scheduleHarden: quiet };
    const requests = new SpawnRequestStore(store);
    const links = new LinkStore(store);
    const policy = new SpawnPolicyStore(store);
    const log = new AppendOnlyLog({ dir: path.join(b.dir, 'log2'), fsync: () => undefined });
    log.open();
    const tasks = new A2aTaskService({ log, origin: { machineId: 'b2', daemonEpoch: 2 } });
    const spawnLinks = new SpawnLinkStore(store);
    const spawnStarter = new A2aSpawnStarter({
      links, spawnLinks, exposures: new ExposureStore(store), taskService: tasks, policy,
      hostName: () => 'PC-A', aliasFor: (l) => linkAlias(l, 'PC-A'), broadcast: quiet, log: quiet,
    });
    const answers: string[] = [];
    const receiver = new A2aSpawnReceiver({
      policy, requests, enqueue: (_h, env) => void answers.push(env.spawnResult?.code ?? ''), log: quiet,
      start: spawnStarter, abandon: (h, s) => spawnStarter.abandon(h, s), headless: () => true,
    });
    const sessions = fakeSessions();
    const gitEnv = { GIT_CONFIG_GLOBAL: path.join(b.dir, 'global.gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
    const mode = new HeadlessMode({ a2aDir, appHostAtBoot: false });
    const parts = headlessParts({ a2aDir, dir: b.dir, gitEnv, mode, sessions, runId: 'run-2', receiver: () => receiver, requests, links, spawnStarter, spawnLinks });
    receiver.recover();
    await parts.starter.reconcile();
    receiver.stop();
    log.close();

    expect(fs.existsSync(wt)).toBe(false);
    expect(parts.starts.list()).toEqual([]);
    expect(requests.get(a.hostId as HostId, spawnId)).toMatchObject({ state: 'decided', code: 'failed' });
    expect(answers).toContain('failed');
    expect(spawnStarter.liveCount()).toBe(0);
    expect(sessions.made).toEqual([]);
    const git = (...args: string[]): string => execFileSync('git', ['-C', path.join(b.dir, 'repo'), ...args], { env: { ...process.env, ...gitEnv }, encoding: 'utf8' });
    const tree = headlessTreeId(a.hostId, spawnId);
    expect(git('worktree', 'list', '--porcelain')).not.toContain(`remote-${tree}`);
    expect(git('branch', '--list', `wmux/remote/${tree}`).trim()).toBe('');
  }

  it('a start cut between the worktree and the session leaves nothing after a restart', async () => {
    await cutThenRestart();
  });

  it('a start cut inside `git worktree add` (path not recorded yet, worktree still locked) leaves nothing after a restart', async () => {
    await cutThenRestart((b, hostId, spawnId, wt) => {
      // Only the path it was about to use is on record, and git still holds
      // the worktree locked, as a `git worktree add` killed mid-checkout leaves it.
      b.starts!.update(hostId, spawnId, { worktreePath: undefined, cwd: undefined, baseCommit: undefined });
      expect(b.starts!.get(hostId, spawnId)?.worktreeIntended).toBe(wt);
      execFileSync('git', ['-C', path.join(b.dir, 'repo'), 'worktree', 'lock', '--reason', 'initializing', wt], {
        env: { ...process.env, GIT_CONFIG_GLOBAL: path.join(b.dir, 'global.gitconfig'), GIT_CONFIG_NOSYSTEM: '1' },
      });
    });
  });
});
