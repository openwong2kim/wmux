import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AutomationEvent, AutomationRun } from '../../../shared/automation';
import type { SessionPromptScheduleResult } from '../../../shared/sessionPromptSchedule';
import { AutomationEngine, screenShowsPrompt, type AutomationAgentView, type AutomationEnginePorts } from '../AutomationEngine';
import { AUTOMATION_RUNS_FILE, AUTOMATIONS_FILE, snapshotPath } from '../store';
import { trackedTempDir } from '../../../test-utils/trackedTempDir';
import { FolderTrustRefusedError } from '../../folderTrustState';

const drive = vi.hoisted(() => ({ answers: true, patience: [] as unknown[] }));
vi.mock('../../../main/pty/networkRepo', () => ({
  DRIVE_PATIENCE_MS: 30_000,
  folderAnswers: async (_dir: string, patience: unknown) => { drive.patience.push(patience); return drive.answers; },
}));

const MIN = 60_000;

// Every engine a case makes is stopped after it (a started one keeps timers
// that write into its dir), and its queued saves are let finish: a save makes
// the dir again if it is gone. Only then does trackedTempDir remove the dirs.
const engines: AutomationEngine[] = [];
afterEach(async () => {
  for (const engine of engines.splice(0)) {
    engine.stop();
    await engine.whenSaved();
  }
});
const tempDir = (prefix: string): string => trackedTempDir(prefix);

const draft = (over: Record<string, unknown> = {}) => ({
  name: 'Nightly',
  trigger: { kind: 'schedule', weekdays: [0, 1, 2, 3, 4, 5, 6], time: '08:30', graceMinutes: 60 },
  action: { kind: 'launch', cwd: '/work/repo', agent: 'claude', prompt: 'do the thing' },
  ...over,
});

interface Harness {
  engine: AutomationEngine;
  dir: string;
  clock: { t: number };
  created: Array<{ id: string; cwd: string; command: string; env: Record<string, string> }>;
  destroyed: string[];
  killed: number[];
  keys: string[];
  delivered: string[];
  events: AutomationEvent[];
  alive: Set<string>;
  state: { screen: string; agent: AutomationAgentView; pendingApproval: boolean; turnEndAt?: number; deliver: SessionPromptScheduleResult };
}

function harness(opts: { dir?: string; ports?: Partial<AutomationEnginePorts> } = {}): Harness {
  const dir = opts.dir ?? tempDir('wmux-engine-');
  const clock = { t: new Date(2026, 8, 28, 9, 0).getTime() };
  let seq = 0;
  const h: Omit<Harness, 'engine'> = {
    dir, clock, created: [], destroyed: [], killed: [], keys: [], delivered: [], events: [], alive: new Set(),
    state: {
      screen: '╭──╮\n│ > │\n╰──╯',
      agent: { slug: 'claude', verified: true, status: 'idle', inputQuiet: true, incarnationId: 'inc-1' },
      pendingApproval: false,
      deliver: 'sent',
    },
  };
  const ports: AutomationEnginePorts = {
    wmuxDir: dir,
    parentEnv: { PATH: '/bin' },
    log: () => undefined,
    emit: (e) => h.events.push(e),
    now: () => clock.t,
    sleep: async (ms) => { clock.t += ms; },
    newId: () => `id${++seq}`,
    isDirectory: () => true,
    buildBaseCommand: async (choice) => choice.agent,
    createSession: async (p) => { h.created.push(p); h.alive.add(p.id); },
    sessionPid: (id) => (h.alive.has(id) ? 4242 : null),
    isAttached: () => false,
    destroySession: async (id) => { h.destroyed.push(id); h.alive.delete(id); },
    readScreen: async () => h.state.screen,
    sendKey: async (_id, seq2) => { h.keys.push(seq2); },
    readAgent: () => h.state.agent,
    armAgentTracker: () => undefined,
    deliverPrompt: async (_id, _slug, _inc, prompt) => { h.delivered.push(prompt); return h.state.deliver; },
    hasPendingApproval: () => h.state.pendingApproval,
    transcriptTurnEndAt: () => h.state.turnEndAt,
    snapshotText: async () => 'final screen',
    killTree: async (pid) => { h.killed.push(pid); },
    ...opts.ports,
  };
  const engine = new AutomationEngine(ports);
  engines.push(engine);
  return { ...h, engine };
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
};

/** Launch awaits real file writes, which slow CI runners finish after `settle`; wait on the state instead. */
const settleLaunch = async (h: Harness): Promise<void> => {
  await vi.waitFor(() => {
    expect(h.engine.listRuns().some((r) => r.state === 'launching')).toBe(false);
  }, { timeout: 5000, interval: 5 });
};

async function startedRun(h: Harness, over: Record<string, unknown> = {}): Promise<AutomationRun> {
  await h.engine.start({ timers: false });
  const created = await h.engine.create(draft(over));
  if (!created.ok) throw new Error(created.error);
  const res = await h.engine.runNow(created.automation.id, 'manual');
  if (!res.ok) throw new Error(res.error);
  await settleLaunch(h);
  return h.engine.listRuns()[0];
}

describe('AutomationEngine — revision & grants', () => {
  it('bumps the revision on a what-runs edit and skips a stale grant instead of downgrading it', async () => {
    const h = harness();
    await h.engine.start({ timers: false });
    const a = await h.engine.create(draft());
    if (!a.ok) throw new Error();
    expect(a.automation).toMatchObject({ enabled: true, revision: 1, permission: { mode: 'approval' }, createdBy: 'desktop-ui' });
    const g = await h.engine.grant(a.automation.id, 'bypass', undefined);
    expect(g.ok && g.automation.permission).toEqual({ mode: 'bypass', grantedRevision: 1 });
    // Renaming does not change what runs.
    const renamed = await h.engine.update(a.automation.id, draft({ name: 'Renamed' }));
    expect(renamed.ok && renamed.automation.revision).toBe(1);
    // A client-sent grant inside the draft is ignored; the prompt edit bumps.
    const edited = await h.engine.update(a.automation.id, {
      ...draft({ action: { kind: 'launch', cwd: '/work/repo', agent: 'claude', prompt: 'something else' } }),
      permission: { mode: 'bypass', grantedRevision: 2 },
    });
    expect(edited.ok && edited.automation.revision).toBe(2);
    expect(edited.ok && edited.automation.permission.grantedRevision).toBe(1);
    // The update queued the stale-grant notice right away, held back (not
    // broadcast, not listed) while the editor's update → confirm → grant runs.
    expect(h.engine.list().pendingAttention?.map((x) => x.kind)).toEqual(['grant-raised']);
    const regrantEvents = () => h.events.filter((e) => e.type === 'attention' && e.kind === 'needs-regrant');
    h.engine.tick(h.clock.t + 60_000);
    expect(regrantEvents()).toHaveLength(0);
    h.engine.tick(h.clock.t + 5 * MIN + 1_000);
    h.engine.tick(h.clock.t + 5 * MIN + 2_000);
    expect(regrantEvents()).toHaveLength(1);
    expect(h.engine.list().pendingAttention?.map((x) => x.kind)).toEqual(['grant-raised', 'needs-regrant']);
    // A manual/test run refuses; nothing is spawned.
    expect(await h.engine.runNow(a.automation.id, 'test')).toEqual({ ok: false, error: expect.any(String) });
    // The schedule's own occurrence is recorded skipped, never launched as approval.
    const skipped = await h.engine.startRun(h.engine.list().automations[0], h.clock.t, 'scheduled');
    expect(skipped).toMatchObject({ state: 'skipped', reason: 'needs_regrant', effectiveMode: 'bypass', revision: 2 });
    await settle();
    expect(h.created).toEqual([]);
    // Granting again at the new revision clears the stale notice (and is a
    // raise in its own right) and runs.
    await h.engine.grant(a.automation.id, 'bypass', undefined);
    expect(h.engine.list().pendingAttention?.map((x) => x.kind)).toEqual(['grant-raised', 'grant-raised']);
    expect((await h.engine.runNow(a.automation.id, 'test')).ok).toBe(true);
    await settle();
    expect(h.created[0].command).toBe('claude --dangerously-skip-permissions --disallowedTools mcp__wmux');
  });

  it('a skipped occurrence announces its held-back notice at once', async () => {
    const h = harness();
    await h.engine.start({ timers: false });
    const a = await h.engine.create(draft());
    if (!a.ok) throw new Error();
    await h.engine.grant(a.automation.id, 'auto', undefined);
    await h.engine.update(a.automation.id, draft({ action: { kind: 'launch', cwd: '/work/repo', agent: 'claude', prompt: 'edited' } }));
    await h.engine.startRun(h.engine.list().automations[0], h.clock.t, 'scheduled');
    expect(h.events.filter((e) => e.type === 'attention' && e.kind === 'needs-regrant')).toHaveLength(1);
    expect(h.engine.list().pendingAttention?.map((x) => x.kind)).toContain('needs-regrant');
  });

  it('boot: a schedule already holding a stale grant gets one needs-regrant notice', async () => {
    const dir = tempDir('wmux-engine-');
    fs.writeFileSync(path.join(dir, AUTOMATIONS_FILE), JSON.stringify({
      version: 1,
      automations: [
        { ...draft(), id: 'a1', enabled: true, revision: 3, createdAt: 1, permission: { mode: 'bypass', grantedRevision: 2 } },
        { ...draft(), id: 'a2', enabled: true, revision: 3, createdAt: 1, permission: { mode: 'bypass', grantedRevision: 3 } },
      ],
      attention: [],
    }));
    const h = harness({ dir });
    await h.engine.start({ timers: false });
    expect(h.engine.list().pendingAttention?.map((x) => [x.automationId, x.kind])).toEqual([['a1', 'needs-regrant']]);
    // Not queued twice across restarts.
    const again = harness({ dir });
    await again.engine.start({ timers: false });
    expect(again.engine.list().pendingAttention).toHaveLength(1);
  });

  it('a grant pinned to a revision the schedule has left is refused', async () => {
    const h = harness();
    await h.engine.start({ timers: false });
    const a = await h.engine.create(draft());
    if (!a.ok) throw new Error();
    // An edit lands while the native confirm (pinned to revision 1) is open.
    await h.engine.update(a.automation.id, draft({ action: { kind: 'launch', cwd: '/work/repo', agent: 'claude', prompt: 'edited' } }));
    const stale = await h.engine.grant(a.automation.id, 'auto', undefined, 1);
    expect(stale).toEqual({ ok: false, error: expect.stringContaining('changed') });
    expect(h.engine.list().automations[0].permission).toEqual({ mode: 'approval' });
    const fresh = await h.engine.grant(a.automation.id, 'auto', undefined, 2);
    expect(fresh.ok && fresh.automation.permission).toEqual({ mode: 'auto', grantedRevision: 2 });
  });

  it('the tick skips a due occurrence whose grant is stale', async () => {
    const h = harness();
    await h.engine.start({ timers: false });
    const a = await h.engine.create(draft());
    if (!a.ok) throw new Error();
    await h.engine.grant(a.automation.id, 'auto', undefined);
    await h.engine.update(a.automation.id, draft({ action: { kind: 'launch', cwd: '/work/repo', agent: 'claude', prompt: 'edited' } }));
    h.engine.tick(new Date(2026, 8, 29, 8, 31).getTime());
    await settle();
    expect(h.created).toEqual([]);
    expect(h.engine.listRuns()[0]).toMatchObject({ state: 'skipped', reason: 'needs_regrant', trigger: 'scheduled' });
  });

  it('auto: claude only; the grant survives a restart and launches with the auto flag', async () => {
    const h = harness();
    await h.engine.start({ timers: false });
    const codex = await h.engine.create(draft({ action: { kind: 'launch', cwd: '/work/repo', agent: 'codex', prompt: 'x' } }));
    if (!codex.ok) throw new Error();
    expect(await h.engine.grant(codex.automation.id, 'auto', undefined)).toEqual({ ok: false, error: expect.any(String) });
    const a = await h.engine.create(draft());
    if (!a.ok) throw new Error();
    const g = await h.engine.grant(a.automation.id, 'auto', undefined);
    expect(g.ok && g.automation.permission).toEqual({ mode: 'auto', grantedRevision: 1 });
    h.engine.stop();
    const again = harness({ dir: h.dir });
    await again.engine.start({ timers: false });
    const restored = again.engine.list().automations.find((x) => x.id === a.automation.id);
    expect(restored?.permission).toEqual({ mode: 'auto', grantedRevision: 1 });
    const res = await again.engine.runNow(a.automation.id, 'manual');
    expect(res.ok && res.run.effectiveMode).toBe('auto');
    await settle();
    expect(again.created[0].command).toBe("claude --permission-mode auto --disallowedTools mcp__wmux");
  });

  it('a raised grant queues an attention item', async () => {
    const h = harness();
    await h.engine.start({ timers: false });
    const a = await h.engine.create(draft());
    if (!a.ok) throw new Error();
    await h.engine.grant(a.automation.id, 'scoped', ['Read', 'Edit']);
    expect(h.events).toContainEqual({ type: 'attention', automationId: a.automation.id, automationName: 'Nightly', kind: 'grant-raised' });
    expect(h.engine.list().pendingAttention?.map((x) => x.kind)).toEqual(['grant-raised']);
    expect((await h.engine.grant(a.automation.id, 'scoped', ['Bash(rm:*)'])).ok).toBe(false);
  });

  it('propose always stores a disabled approval-mode draft and queues attention until acked', async () => {
    const h = harness();
    await h.engine.start({ timers: false });
    const p = await h.engine.propose({ ...draft(), enabled: true, permission: { mode: 'bypass', grantedRevision: 1 } });
    if (!p.ok) throw new Error(p.error);
    expect(p.automation).toMatchObject({
      enabled: false, proposed: true, permission: { mode: 'approval' }, createdBy: 'mcp-proposal', nextRunAt: null,
    });
    const pending = h.engine.list().pendingAttention ?? [];
    expect(pending).toHaveLength(1);
    // Survives a restart (a desktop that connects later still sees it).
    const again = harness({ dir: h.dir });
    await again.engine.start({ timers: false });
    expect(again.engine.list().pendingAttention).toHaveLength(1);
    await again.engine.ackAttention([pending[0].id]);
    expect(again.engine.list().pendingAttention).toEqual([]);
    const enabled = await again.engine.setEnabled(p.automation.id, true);
    expect(enabled.ok && enabled.automation.proposed).toBeUndefined();
    // Reviewing a draft keeps it in approval until a human grants more.
    expect(enabled.ok && enabled.automation.permission).toEqual({ mode: 'approval' });
  });
});

describe('AutomationEngine — launch & readiness', () => {
  it('launches into an auto- PTY with the scrubbed env and pastes the prompt once ready', async () => {
    const h = harness();
    const run = await startedRun(h);
    expect(h.created).toHaveLength(1);
    expect(h.created[0].id).toBe(`auto-${run.id}`);
    expect(h.created[0].env.CLAUDE_CODE_SANDBOXED).toBe('1');
    expect(h.delivered).toEqual(['do the thing']);
    expect(run.state).toBe('running');
    expect(h.engine.ownsPane(`auto-${run.id}`)).toBe(true);
    expect(h.engine.holdsDaemon()).toBe(true);
  });

  it('dismisses a known first-run interstitial with ESC, then delivers', async () => {
    const h = harness();
    h.state.screen = 'Try the new fullscreen renderer?\n❯ 1. Yes\n  2. Not now\nEnter to confirm · Esc to cancel';
    const original = h.engine['ports'].sendKey;
    h.engine['ports'].sendKey = async (id, s) => { await original(id, s); h.state.screen = '│ > │'; };
    const run = await startedRun(h);
    expect(h.keys).toEqual(['\x1b']);
    expect(run.state).toBe('running');
  });

  it('an unknown blocking screen fails first_run_blocked and never pastes', async () => {
    const h = harness();
    h.state.screen = 'Pick one\n❯ 1. Alpha\n  2. Beta\nEnter to confirm';
    const run = await startedRun(h);
    expect(h.delivered).toEqual([]);
    expect(h.keys).toEqual([]);
    expect(run).toMatchObject({ state: 'failed', reason: 'first_run_blocked', hasSnapshot: true });
    expect(h.killed).toEqual([4242]);
    expect(h.destroyed).toHaveLength(1);
  });

  it('a missing account fails before any session exists', async () => {
    const h = harness();
    const run = await startedRun(h, { action: { kind: 'launch', cwd: '/w', agent: 'claude', accountId: 'nope', prompt: 'x' } });
    expect(run).toMatchObject({ state: 'failed', reason: 'account_missing' });
    expect(h.created).toEqual([]);
  });

  it('a claim that cannot be persisted never spawns', async () => {
    const file = path.join(tempDir('wmux-ro-'), 'not-a-dir');
    fs.writeFileSync(file, 'x');
    const h = harness({ dir: file });
    const run = await startedRun(h);
    expect(run).toMatchObject({ state: 'failed', reason: 'launch_failed' });
    expect(h.created).toEqual([]);
  });

  it('skip_if_active: a second start while one is active is recorded skipped(overlap)', async () => {
    const h = harness();
    const first = await startedRun(h);
    const second = await h.engine.runNow(first.automationId, 'manual');
    expect(second.ok && second.run).toMatchObject({ state: 'skipped', reason: 'overlap' });
    expect(h.created).toHaveLength(1);
    // Still running: plain overlap, no session note (#2065).
    expect(second.ok && second.run.detail).toBeUndefined();
  });

  it('boot: a run left launching/running is marked unknown and never relaunched', async () => {
    const dir = tempDir('wmux-boot-');
    fs.writeFileSync(path.join(dir, AUTOMATIONS_FILE), JSON.stringify({
      version: 1,
      automations: [{ ...draft(), id: 'a1', enabled: false, revision: 1, createdAt: 1 }],
    }));
    fs.writeFileSync(path.join(dir, AUTOMATION_RUNS_FILE), JSON.stringify({
      version: 1,
      runs: [{ id: 'r1', automationId: 'a1', revision: 1, effectiveMode: 'bypass', scheduledFor: 1, trigger: 'scheduled', state: 'running', ptyId: 'auto-r1', startedAt: 1 }],
    }));
    const h = harness({ dir });
    await h.engine.start({ timers: false });
    h.engine.tick();
    await settle();
    const [run] = h.engine.listRuns();
    expect(run).toMatchObject({ id: 'r1', state: 'unknown', reason: 'interrupted' });
    expect(run.ptyId).toBeUndefined();
    expect(h.created).toEqual([]);
  });

  it('the tick fires a due occurrence inside grace', async () => {
    const h = harness();
    await h.engine.start({ timers: false });
    const a = await h.engine.create(draft());
    if (!a.ok) throw new Error();
    // Created at 09:00 → next is tomorrow 08:30; jump there plus 10 minutes.
    h.clock.t = a.automation.nextRunAt! + 10 * MIN;
    h.engine.tick();
    await settleLaunch(h);
    const [run] = h.engine.listRuns();
    expect(run).toMatchObject({ trigger: 'scheduled', scheduledFor: a.automation.nextRunAt, state: 'running' });
  });
});

describe('AutomationEngine — completion & caps', () => {
  it('hook Stop completes, the session lingers, then is snapshotted, tree-killed and destroyed', async () => {
    const h = harness();
    const run = await startedRun(h);
    const pty = `auto-${run.id}`;
    await h.engine.onAgentEvent(pty, { kind: 'agent.stop', status: 'complete', agentSessionId: 'sess-1' });
    let [now] = h.engine.listRuns();
    expect(now).toMatchObject({ state: 'completed', agentSessionId: 'sess-1' });
    expect(h.destroyed).toEqual([]);
    h.clock.t += 11 * MIN;
    await h.engine.monitorOnce();
    [now] = h.engine.listRuns();
    expect(now.hasSnapshot).toBe(true);
    expect(fs.readFileSync(snapshotPath(h.dir, run.id)!, 'utf8')).toBe('final screen');
    expect(h.killed).toEqual([4242]);
    expect(h.destroyed).toEqual([pty]);
    expect(h.engine.ownsPane(pty)).toBe(false);
  });

  it('a Stop hook before the prompt was delivered is not a completion', async () => {
    const h = harness();
    h.state.deliver = 'busy';
    const deliver = h.engine['ports'].deliverPrompt;
    let stopSeen = false;
    h.engine['ports'].deliverPrompt = async (...args) => {
      if (!stopSeen) {
        stopSeen = true;
        await h.engine.onAgentEvent(args[0], { kind: 'agent.stop', status: 'complete' });
        h.state.deliver = 'sent';
      }
      return deliver(...args);
    };
    const run = await startedRun(h);
    expect(run.state).toBe('running');
  });

  it('StopFailure fails the run with agent_error', async () => {
    const h = harness();
    const run = await startedRun(h);
    await h.engine.onAgentEvent(`auto-${run.id}`, { kind: 'agent.stop_failure', status: 'error' });
    expect(h.engine.listRuns()[0]).toMatchObject({ state: 'failed', reason: 'agent_error' });
  });

  it('a StopFailure on sign-in fails the run as login_needed', async () => {
    const h = harness();
    const run = await startedRun(h);
    await h.engine.onAgentEvent(`auto-${run.id}`, { kind: 'agent.stop_failure', status: 'error', authFailure: true });
    expect(h.engine.listRuns()[0]).toMatchObject({ state: 'failed', reason: 'login_needed' });
  });

  it('refuses a run whose account is signed out before its pane exists, raises the notice, and keeps the reason on disk', async () => {
    const lost: Array<{ agent: string; env: Record<string, string> }> = [];
    const h = harness({ ports: { signedOut: async (agent) => agent === 'claude', authLost: (agent, env) => lost.push({ agent, env }) } });
    const run = await startedRun(h);
    expect(run).toMatchObject({ state: 'failed', reason: 'login_needed' });
    expect(h.created).toEqual([]);
    expect(lost).toHaveLength(1);
    expect(lost[0].agent).toBe('claude');
    // The final write lands after the run settles; then a fresh engine reads the reason back.
    await vi.waitFor(() => {
      expect(fs.readFileSync(path.join(h.dir, 'automation-runs.json'), 'utf8')).toContain('"login_needed"');
    }, { timeout: 5000, interval: 20 });
    const reread = harness({ dir: h.dir });
    await reread.engine.start({ timers: false });
    expect(reread.engine.listRuns()[0]).toMatchObject({ state: 'failed', reason: 'login_needed' });
  });

  describe('an account with a long-lived token in the vault, which a scheduled run does not get (#3266)', () => {
    it('is refused when the status command cannot tell: no pane, no signed-out notice', async () => {
      const lost: string[] = [];
      const h = harness({ ports: { signedOut: async () => null, vaultSignIn: () => true, authLost: (agent) => lost.push(agent) } });
      const run = await startedRun(h);
      expect(run).toMatchObject({ state: 'failed', reason: 'login_needed' });
      expect(h.created).toEqual([]);
      expect(lost).toEqual([]);
    });

    it('runs when its own folder is signed in; without a token an unknown answer still runs, as before', async () => {
      const signedIn = harness({ ports: { signedOut: async () => false, vaultSignIn: () => true } });
      expect((await startedRun(signedIn)).state).not.toBe('failed');
      expect(signedIn.created).toHaveLength(1);
      const noToken = harness({ ports: { signedOut: async () => null, vaultSignIn: () => false } });
      expect((await startedRun(noToken)).state).not.toBe('failed');
      expect(noToken.created).toHaveLength(1);
    });
  });

  it('PTY exit decides by exit code', async () => {
    for (const [code, expected] of [[0, { state: 'completed' }], [3, { state: 'failed', reason: 'process_exit' }], [null, { state: 'unknown' }]] as const) {
      const h = harness();
      const run = await startedRun(h);
      h.alive.delete(`auto-${run.id}`);
      await h.engine.onSessionDied(`auto-${run.id}`, code);
      expect(h.engine.listRuns()[0]).toMatchObject(expected);
      expect(h.engine.ownsPane(`auto-${run.id}`)).toBe(false);
    }
  });

  it('transcript turn end after delivery completes; detector complete needs a running first', async () => {
    const h = harness();
    await startedRun(h);
    h.state.agent = { ...h.state.agent, status: 'complete' };
    await h.engine.monitorOnce();
    expect(h.engine.listRuns()[0].state).toBe('running');
    h.state.turnEndAt = h.clock.t + 1;
    await h.engine.monitorOnce();
    expect(h.engine.listRuns()[0].state).toBe('completed');
  });

  it('agent gone but PTY up is ambiguous: unknown, not killed', async () => {
    const h = harness();
    const run = await startedRun(h);
    h.engine.onAgentProcessExit(`auto-${run.id}`);
    h.clock.t += 31_000;
    await h.engine.monitorOnce();
    expect(h.engine.listRuns()[0]).toMatchObject({ state: 'unknown', reason: 'process_exit' });
    expect(h.killed).toEqual([]);
    // …but the absolute cap still reaps it.
    h.clock.t += 241 * MIN;
    await h.engine.monitorOnce();
    expect(h.killed).toEqual([4242]);
  });

  it('absolute run cap applies in approval mode too', async () => {
    const h = harness();
    await startedRun(h);
    h.state.agent = { ...h.state.agent, status: 'running' };
    h.clock.t += 241 * MIN;
    await h.engine.monitorOnce();
    expect(h.engine.listRuns()[0]).toMatchObject({ state: 'failed', reason: 'timeout', hasSnapshot: true });
    expect(h.destroyed).toHaveLength(1);
  });

  it('awaiting beyond the timeout fails: 60 min unattended, 15 min in approval', async () => {
    const bypass = harness();
    await bypass.engine.start({ timers: false });
    const a = await bypass.engine.create(draft());
    if (!a.ok) throw new Error();
    await bypass.engine.grant(a.automation.id, 'bypass', undefined);
    await bypass.engine.runNow(a.automation.id, 'manual');
    await settle();
    expect(bypass.created[0].command).toBe('claude --dangerously-skip-permissions --disallowedTools mcp__wmux');
    bypass.state.pendingApproval = true;
    await bypass.engine.monitorOnce();
    expect(bypass.engine.listRuns()[0].state).toBe('awaiting');
    bypass.clock.t += 61 * MIN;
    await bypass.engine.monitorOnce();
    expect(bypass.engine.listRuns()[0]).toMatchObject({ state: 'failed', reason: 'await_timeout' });

    const approval = harness();
    await startedRun(approval);
    approval.state.pendingApproval = true;
    await approval.engine.monitorOnce();
    approval.clock.t += 14 * MIN;
    await approval.engine.monitorOnce();
    expect(approval.engine.listRuns()[0].state).toBe('awaiting');
    approval.clock.t += 2 * MIN;
    await approval.engine.monitorOnce();
    expect(approval.engine.listRuns()[0]).toMatchObject({ state: 'failed', reason: 'await_timeout', effectiveMode: 'approval' });
    expect(approval.destroyed).toHaveLength(1);
  });

  it('turn progress during a wait restarts the await clock; repaint-only output does not', async () => {
    const transcript: { lastEventAt?: number } = {};
    const h = harness({ ports: { transcriptLastEventAt: () => transcript.lastEventAt } });
    await startedRun(h);
    h.state.agent = { ...h.state.agent, status: 'awaiting_input' };
    await h.engine.monitorOnce();
    expect(h.engine.listRuns()[0].state).toBe('awaiting');
    // The transcript moved 10 min into the "wait": the agent is working.
    transcript.lastEventAt = h.clock.t + 10 * MIN;
    h.clock.t += 16 * MIN;
    await h.engine.monitorOnce();
    expect(h.engine.listRuns()[0].state).toBe('awaiting');
    // No progress for a full limit after that: it ends.
    h.clock.t += 10 * MIN;
    await h.engine.monitorOnce();
    expect(h.engine.listRuns()[0]).toMatchObject({ state: 'failed', reason: 'await_timeout' });
  });

  it('a running hook during a misread wait keeps the run alive', async () => {
    const h = harness();
    const run = await startedRun(h);
    h.state.agent = { ...h.state.agent, status: 'awaiting_input' };
    await h.engine.monitorOnce();
    h.clock.t += 14 * MIN;
    await h.engine.onAgentEvent(`auto-${run.id}`, { kind: 'agent.tool_started', status: 'running', decision: 'activity' });
    h.clock.t += 2 * MIN;
    await h.engine.monitorOnce();
    expect(h.engine.listRuns()[0].state).not.toBe('failed');
  });

  it('a configured await timeout wins in approval mode too', async () => {
    const h = harness();
    await startedRun(h, { policy: { awaitTimeoutMinutes: 1 } });
    h.state.pendingApproval = true;
    await h.engine.monitorOnce();
    h.clock.t += 2 * MIN;
    await h.engine.monitorOnce();
    expect(h.engine.listRuns()[0]).toMatchObject({ state: 'failed', reason: 'await_timeout' });
  });

  it('a finished turn followed by the idle awaiting_input notice stays completed past the approval timeout', async () => {
    // Hook path: a confirmed Stop, then Claude's idle "waiting for input" notification.
    const h = harness();
    const run = await startedRun(h);
    await h.engine.onAgentEvent(`auto-${run.id}`, { kind: 'agent.stop', status: 'complete', decision: 'emit' });
    await h.engine.onAgentEvent(`auto-${run.id}`, { kind: 'agent.awaiting_input', status: 'awaiting_input', decision: 'emit' });
    h.state.agent = { ...h.state.agent, status: 'awaiting_input' };
    h.clock.t += 16 * MIN;
    await h.engine.monitorOnce();
    expect(h.engine.listRuns()[0]).toMatchObject({ state: 'completed' });
    expect(h.engine.listRuns()[0].reason).toBeUndefined();

    // Monitor path: the Stop was not confirmed and the idle notice arrived
    // first; the transcript's turn end still completes the run.
    const m = harness();
    const run2 = await startedRun(m);
    await m.engine.onAgentEvent(`auto-${run2.id}`, { kind: 'agent.stop', status: 'complete', decision: 'internal' });
    await m.engine.onAgentEvent(`auto-${run2.id}`, { kind: 'agent.awaiting_input', status: 'awaiting_input', decision: 'emit' });
    expect(m.engine.listRuns()[0].state).toBe('awaiting');
    m.state.agent = { ...m.state.agent, status: 'awaiting_input' };
    m.state.turnEndAt = m.clock.t + 1;
    m.clock.t += 16 * MIN;
    await m.engine.monitorOnce();
    expect(m.engine.listRuns()[0]).toMatchObject({ state: 'completed' });
  });

  it('cancelRun terminates a live run', async () => {
    const h = harness();
    const run = await startedRun(h);
    expect((await h.engine.cancelRun(run.id)).ok).toBe(true);
    expect(h.engine.listRuns()[0]).toMatchObject({ state: 'failed', reason: 'cancelled' });
    expect(h.destroyed).toEqual([`auto-${run.id}`]);
  });
});

describe('AutomationEngine — review regressions', () => {
  it('an update landing during the claim save cannot pair the new prompt with the old grant', async () => {
    const h = harness();
    await h.engine.start({ timers: false });
    const a = await h.engine.create(draft());
    if (!a.ok) throw new Error();
    await h.engine.grant(a.automation.id, 'bypass', undefined);
    const started = h.engine.runNow(a.automation.id, 'manual');
    const edited = h.engine.update(a.automation.id, draft({ action: { kind: 'launch', cwd: '/work/repo', agent: 'claude', prompt: 'new prompt' } }));
    await Promise.all([started, edited]);
    await settle();
    expect(h.created[0].command).toBe('claude --dangerously-skip-permissions --disallowedTools mcp__wmux');
    expect(h.delivered).toEqual(['do the thing']);
    expect(h.engine.listRuns()[0].revision).toBe(1);
  });

  it('a session that exits before the prompt was delivered is a failed launch, even with code 0', async () => {
    const h = harness();
    h.state.agent = { ...h.state.agent, verified: false };
    let fired = false;
    h.engine['ports'].sleep = async (ms) => {
      h.clock.t += ms;
      if (!fired) {
        fired = true;
        const pty = h.created[0].id;
        h.alive.delete(pty);
        await h.engine.onSessionDied(pty, 0);
      }
    };
    await startedRun(h);
    expect(h.engine.listRuns()[0]).toMatchObject({ state: 'failed', reason: 'launch_failed' });
  });

  it('a finished turn showing the ready footer completes instead of sticking in awaiting', async () => {
    const h = harness();
    await startedRun(h);
    h.state.agent = { ...h.state.agent, status: 'running' };
    await h.engine.monitorOnce();
    h.state.agent = { ...h.state.agent, status: 'waiting' };
    await h.engine.monitorOnce();
    expect(h.engine.listRuns()[0].state).toBe('running');
    h.state.turnEndAt = h.clock.t + 1;
    await h.engine.monitorOnce();
    expect(h.engine.listRuns()[0].state).toBe('completed');
  });

  it('a Stop the hook layer did not confirm is not a completion', async () => {
    const h = harness();
    const run = await startedRun(h);
    await h.engine.onAgentEvent(`auto-${run.id}`, { kind: 'agent.stop', status: 'complete', decision: 'internal' });
    expect(h.engine.listRuns()[0].state).toBe('running');
    await h.engine.onAgentEvent(`auto-${run.id}`, { kind: 'agent.stop', status: 'complete', decision: 'emit' });
    expect(h.engine.listRuns()[0].state).toBe('completed');
  });

  it('a lingering session still counts as active for overlap', async () => {
    const h = harness();
    const run = await startedRun(h);
    await h.engine.onAgentEvent(`auto-${run.id}`, { kind: 'agent.stop', status: 'complete', decision: 'emit' });
    const second = await h.engine.runNow(run.automationId, 'manual');
    expect(second.ok && second.run).toMatchObject({ state: 'skipped', reason: 'overlap' });
    expect(h.created).toHaveLength(1);
    // Finished, only its session lingers: the skip says so (#2065).
    expect(second.ok && second.run.detail).toBe('previous_session_open');
  });

  it('an ambiguous run\'s open session is a plain overlap, not one that closes after the linger window', async () => {
    const h = harness();
    const run = await startedRun(h);
    h.engine.onAgentProcessExit(`auto-${run.id}`);
    h.clock.t += 31_000;
    await h.engine.monitorOnce();
    expect(h.engine.listRuns()[0]).toMatchObject({ state: 'unknown', reason: 'process_exit' });
    const second = await h.engine.runNow(run.automationId, 'manual');
    expect(second.ok && second.run).toMatchObject({ state: 'skipped', reason: 'overlap' });
    expect(second.ok && second.run.detail).toBeUndefined();
    expect(h.created).toHaveLength(1);
  });

  it('an attached client cannot hold a completed session open forever', async () => {
    const h = harness({ ports: { isAttached: () => true } });
    const run = await startedRun(h);
    await h.engine.onAgentEvent(`auto-${run.id}`, { kind: 'agent.stop', status: 'complete', decision: 'emit' });
    h.clock.t += 11 * MIN;
    await h.engine.monitorOnce();
    expect(h.destroyed).toEqual([]);
    h.clock.t += 60 * MIN;
    await h.engine.monitorOnce();
    expect(h.destroyed).toEqual([`auto-${run.id}`]);
  });

  it('a session destroyed from outside settles the run as unknown', async () => {
    const h = harness();
    const run = await startedRun(h);
    h.alive.delete(`auto-${run.id}`);
    await h.engine.monitorOnce();
    expect(h.engine.listRuns()[0]).toMatchObject({ state: 'unknown', reason: 'process_exit' });
    expect(h.engine.ownsPane(`auto-${run.id}`)).toBe(false);
  });

  it('codex scoped takes no tool list', async () => {
    const h = harness();
    await h.engine.start({ timers: false });
    const a = await h.engine.create(draft({ action: { kind: 'launch', cwd: '/w', agent: 'codex', prompt: 'x' } }));
    if (!a.ok) throw new Error();
    expect((await h.engine.grant(a.automation.id, 'scoped', ['Read'])).ok).toBe(false);
    const g = await h.engine.grant(a.automation.id, 'scoped', undefined);
    expect(g.ok && g.automation.permission).toEqual({ mode: 'scoped', grantedRevision: 1 });
  });

  it('a run cancelled while its session was being created reaps that session', async () => {
    let release: () => void = () => undefined;
    const h = harness();
    h.engine['ports'].createSession = async (p) => {
      await new Promise<void>((r) => { release = r; });
      h.created.push(p);
      h.alive.add(p.id);
    };
    await h.engine.start({ timers: false });
    const a = await h.engine.create(draft());
    if (!a.ok) throw new Error();
    const res = await h.engine.runNow(a.automation.id, 'manual');
    if (!res.ok) throw new Error();
    await settle();
    await h.engine.cancelRun(res.run.id);
    release();
    await settle();
    expect(h.engine.listRuns()[0]).toMatchObject({ state: 'failed', reason: 'cancelled' });
    expect(h.killed).toEqual([4242]);
    expect(h.destroyed).toContain(`auto-${res.run.id}`);
    expect(h.delivered).toEqual([]);
    expect(h.engine.ownsPane(`auto-${res.run.id}`)).toBe(false);
  });

  it('a prompt refused at a folder-trust prompt fails the run as first_run_blocked, with nothing pasted', async () => {
    const h = harness({ ports: { deliverPrompt: async () => 'folder_trust' } });
    const run = await startedRun(h);
    expect(run).toMatchObject({ state: 'failed', reason: 'first_run_blocked' });
    expect(h.keys).toEqual([]);
  });

  it('a throwing prompt delivery fails the launch instead of escaping', async () => {
    const h = harness({ ports: { deliverPrompt: async () => { throw new Error('boom'); } } });
    const run = await startedRun(h);
    expect(run).toMatchObject({ state: 'failed', reason: 'launch_failed' });
  });

  describe('a pasted prompt the delivery did not submit', () => {
    // The owner's dogfood run: Claude ready, the prompt pasted, then delivery
    // answered 'error' before Enter (a viewer attached mid-delivery). The
    // composer held the prompt; the session was fine.
    const pastedThenError = (h: { state: Harness['state'] }) => async (
      _id: string, _slug: unknown, _inc: string, prompt: string, onWrite?: (stage: 'paste' | 'submit') => void,
    ) => {
      onWrite?.('paste');
      h.state.screen = `▐▛███▜▌ Claude Code\n──────\n❯ ${prompt}\n──────\n⏵⏵ auto mode on`;
      return 'error' as const;
    };

    it('presses Enter again and runs once the agent takes the turn (submit_retried)', async () => {
      const h = harness();
      h.engine['ports'].deliverPrompt = pastedThenError(h);
      h.engine['ports'].sendKey = async (_id, key) => {
        h.keys.push(key);
        h.state.agent = { ...h.state.agent, status: 'running' };
      };
      const run = await startedRun(h);
      expect(h.keys).toEqual(['\r']);
      expect(run).toMatchObject({ state: 'running', detail: 'submit_retried' });
      expect(h.destroyed).toEqual([]);
    });

    it('an Enter refused at a folder-trust prompt fails the run as first_run_blocked', async () => {
      const h = harness();
      h.engine['ports'].deliverPrompt = pastedThenError(h);
      h.engine['ports'].sendKey = async () => { throw new FolderTrustRefusedError('trust'); };
      const run = await startedRun(h);
      expect(h.keys).toEqual([]);
      expect(run).toMatchObject({ state: 'failed', reason: 'first_run_blocked', detail: 'submit_unconfirmed' });
    });

    it('an Enter refused at a screen that cannot rule the prompt out is tried again within the deadline', async () => {
      const h = harness();
      h.engine['ports'].deliverPrompt = pastedThenError(h);
      let refusals = 1;
      h.engine['ports'].sendKey = async (_id, key) => {
        if (refusals-- > 0) throw new FolderTrustRefusedError('unknown');
        h.keys.push(key);
        h.state.agent = { ...h.state.agent, status: 'running' };
      };
      const run = await startedRun(h);
      expect(h.keys).toEqual(['\r']);
      expect(run).toMatchObject({ state: 'running', detail: 'submit_retried' });
    });

    it('never presses Enter when the prompt is nowhere on screen (prompt_not_in_composer)', async () => {
      const h = harness();
      h.engine['ports'].deliverPrompt = async (_id, _slug, _inc, _prompt, onWrite) => { onWrite?.('paste'); return 'error'; };
      const run = await startedRun(h);
      expect(h.keys).toEqual([]);
      expect(run).toMatchObject({ state: 'failed', reason: 'launch_failed', detail: 'prompt_not_in_composer' });
    });

    it('gives up at the readiness deadline after a bounded number of Enters (submit_unconfirmed)', async () => {
      const h = harness();
      h.engine['ports'].deliverPrompt = pastedThenError(h);
      const run = await startedRun(h);
      expect(h.keys).toEqual(['\r', '\r', '\r']);
      expect(run).toMatchObject({ state: 'failed', reason: 'launch_failed', detail: 'submit_unconfirmed' });
    });

    it('an error before anything was pasted still fails at once, with no Enter', async () => {
      const h = harness({ ports: { deliverPrompt: async () => 'error' } });
      const run = await startedRun(h);
      expect(h.keys).toEqual([]);
      expect(run).toMatchObject({ state: 'failed', reason: 'launch_failed' });
      expect(run.detail).toBeUndefined();
    });

    it('screenShowsPrompt matches across wrapping and a folded paste', () => {
      expect(screenShowsPrompt('❯ 나에게\n  인사해', '나에게 인사해')).toBe(true);
      expect(screenShowsPrompt('❯ [Pasted text #1 +40 lines]', 'a\nlong\nprompt')).toBe(true);
      expect(screenShowsPrompt('❯ ', '나에게 인사해')).toBe(false);
    });
  });

  it('a tick during remove() cannot start a run for the schedule being deleted', async () => {
    const h = harness();
    const run = await startedRun(h);
    const a = h.engine.list().automations[0];
    h.clock.t = a.nextRunAt! + MIN;
    const removing = h.engine.remove(run.automationId);
    h.engine.tick();
    await removing;
    await settle();
    expect(h.created).toHaveLength(1);
    expect(h.engine.list().automations).toEqual([]);
  });
});

describe('AutomationEngine — readiness diagnostics', () => {
  it('logs why a launch never became ready, without prompt text', async () => {
    const logs: string[] = [];
    const h = harness({ ports: { log: (_l, m) => { logs.push(m); } } });
    h.state.agent = { ...h.state.agent, verified: false, slug: null };
    const run = await startedRun(h);
    expect(run).toMatchObject({ state: 'failed', reason: 'launch_failed' });
    const line = logs.find((m) => m.includes('not ready after'));
    expect(line).toContain('everVerified=false');
    expect(line).toContain('"verified":false');
    expect(line).not.toContain('do the thing');
  });
});

describe('AutomationEngine — attached finished runs', () => {
  it('a completed run a human opened does not block the next occurrence; an unattended linger still does', async () => {
    let attached = false;
    const h = harness({ ports: { isAttached: () => attached } });
    const run = await startedRun(h);
    await h.engine.onAgentEvent(`auto-${run.id}`, { kind: 'agent.stop', status: 'complete', decision: 'emit' });
    const blocked = await h.engine.runNow(run.automationId, 'manual');
    expect(blocked.ok && blocked.run).toMatchObject({ state: 'skipped', reason: 'overlap' });
    attached = true;
    const next = await h.engine.runNow(run.automationId, 'manual');
    expect(next.ok && next.run.state).toBe('launching');
    await settle();
    expect(h.created).toHaveLength(2);
    expect(h.destroyed).toEqual([]);
  });
});

describe('AutomationEngine — ending a lingering session from Run now (#2065)', () => {
  const finish = (h: Harness, runId: string) =>
    h.engine.onAgentEvent(`auto-${runId}`, { kind: 'agent.stop', status: 'complete', decision: 'emit' });

  it('offers to end only a finished run\'s lingering session, never a live or ambiguous run\'s', async () => {
    const h = harness();
    const run = await startedRun(h);
    // Live: a plain overlap, no offer.
    const whileLive = await h.engine.runNow(run.automationId, 'manual');
    expect(whileLive.ok && whileLive.run).toMatchObject({ state: 'skipped', reason: 'overlap' });
    expect(whileLive.ok && whileLive.lingeringSession).toBeUndefined();
    // Finished, its session lingering: the offer names that session.
    await finish(h, run.id);
    const lingering = await h.engine.runNow(run.automationId, 'manual');
    expect(lingering.ok && lingering.run).toMatchObject({ state: 'skipped', detail: 'previous_session_open' });
    expect(lingering.ok && lingering.lingeringSession).toEqual({ runId: run.id, ptyId: `auto-${run.id}`, endedAt: h.engine.listRuns().find((r) => r.id === run.id)?.endedAt });
    expect(h.destroyed).toEqual([]);

    // Ambiguous (agent gone, PTY up): not on the linger timer, no offer.
    const other = harness();
    const amb = await startedRun(other);
    other.engine.onAgentProcessExit(`auto-${amb.id}`);
    other.clock.t += 31_000;
    await other.engine.monitorOnce();
    const ambiguous = await other.engine.runNow(amb.automationId, 'manual');
    expect(ambiguous.ok && ambiguous.lingeringSession).toBeUndefined();
  });

  it('a scheduled occurrence is still skipped as overlap and ends no session', async () => {
    const h = harness();
    const run = await startedRun(h);
    await finish(h, run.id);
    h.engine.tick(new Date(2026, 8, 29, 8, 31).getTime());
    await settle();
    const scheduled = h.engine.listRuns().find((r) => r.trigger === 'scheduled');
    expect(scheduled).toMatchObject({ state: 'skipped', reason: 'overlap', detail: 'previous_session_open' });
    expect(h.created).toHaveLength(1);
    expect(h.killed).toEqual([]);
    expect(h.destroyed).toEqual([]);
    // Only an explicit Run now gets the offer; asking for it still ends nothing.
    const manual = await h.engine.runNow(run.automationId, 'manual');
    expect(manual.ok && manual.lingeringSession?.runId).toBe(run.id);
    expect(h.destroyed).toEqual([]);
  });

  it('confirming ends exactly that session, then starts the run; another schedule\'s lingering session is untouched', async () => {
    const h = harness();
    await h.engine.start({ timers: false });
    const a = await h.engine.create(draft());
    const b = await h.engine.create(draft({ name: 'Other' }));
    if (!a.ok || !b.ok) throw new Error();
    const ra = await h.engine.runNow(a.automation.id, 'manual');
    const rb = await h.engine.runNow(b.automation.id, 'manual');
    if (!ra.ok || !rb.ok) throw new Error();
    await settleLaunch(h);
    await finish(h, ra.run.id);
    await finish(h, rb.run.id);
    // A run id that is not the blocker ends nothing.
    const wrong = await h.engine.runNow(a.automation.id, 'manual', rb.run.id);
    expect(wrong.ok && wrong.run.state).toBe('skipped');
    expect(h.destroyed).toEqual([]);
    const res = await h.engine.runNow(a.automation.id, 'manual', ra.run.id);
    expect(res.ok && res.run).toMatchObject({ state: 'launching', trigger: 'manual' });
    expect(res.ok && res.lingeringSession).toBeUndefined();
    expect(h.killed).toEqual([4242]);
    expect(h.destroyed).toEqual([`auto-${ra.run.id}`]);
    expect(h.engine.listRuns().find((r) => r.id === ra.run.id)).toMatchObject({ state: 'completed', hasSnapshot: true });
    await settleLaunch(h);
    expect(h.created).toHaveLength(3);
    expect(h.engine.ownsPane(`auto-${rb.run.id}`)).toBe(true);
  });

  it('confirming never ends a live run\'s session', async () => {
    const h = harness();
    const run = await startedRun(h);
    const res = await h.engine.runNow(run.automationId, 'manual', run.id);
    expect(res.ok && res.run).toMatchObject({ state: 'skipped', reason: 'overlap' });
    expect(h.killed).toEqual([]);
    expect(h.destroyed).toEqual([]);
    expect(h.engine.listRuns().find((r) => r.id === run.id)?.state).toBe('running');
  });
});

describe('AutomationEngine — browser identity', () => {
  const identity = (boundRevision: number, over: Record<string, unknown> = {}) => ({
    workspaceId: 'ws-1',
    paneId: 'pane-a',
    boundRevision,
    ...over,
  });

  it('no draft path can carry an identity: create, update and propose refuse it', async () => {
    const h = harness();
    await h.engine.start({ timers: false });
    const withIdentity = draft({ action: { kind: 'launch', cwd: '/work/repo', agent: 'claude', prompt: 'p', browserIdentity: identity(1) } });
    expect(await h.engine.create(withIdentity)).toEqual({ ok: false, error: expect.stringContaining('browser identity') });
    expect(await h.engine.propose(withIdentity)).toMatchObject({ ok: false });
    const a = await h.engine.create(draft());
    if (!a.ok) throw new Error();
    expect(await h.engine.update(a.automation.id, withIdentity)).toMatchObject({ ok: false });
    expect(h.engine.list().automations[0].action.browserIdentity).toBeUndefined();
  });

  it('a grant binds the identity at the next revision, in approval mode too, and only with a pinned revision', async () => {
    const h = harness();
    await h.engine.start({ timers: false });
    const a = await h.engine.create(draft());
    if (!a.ok) throw new Error();
    const id = a.automation.id;
    expect(await h.engine.grant(id, 'approval', undefined, undefined, identity(2))).toMatchObject({ ok: false });
    expect(await h.engine.grant(id, 'approval', undefined, 1, identity(1))).toMatchObject({ ok: false });
    const g = await h.engine.grant(id, 'approval', undefined, 1, identity(2));
    expect(g.ok && g.automation).toMatchObject({
      revision: 2,
      permission: { mode: 'approval', grantedRevision: 2 },
      action: { browserIdentity: { paneId: 'pane-a', boundRevision: 2 } },
    });
    // A grant that leaves the identity out cannot change the mode under it.
    expect(await h.engine.grant(id, 'bypass', undefined, 2)).toMatchObject({ ok: false });
    // Re-binding the identity is a new revision even when the mode is the same.
    const again = await h.engine.grant(id, 'auto', undefined, 2, identity(3));
    expect(again.ok && again.automation).toMatchObject({ revision: 3, permission: { mode: 'auto', grantedRevision: 3 } });
    // Removing it is a grant too.
    const removed = await h.engine.grant(id, 'approval', undefined, 3, null);
    expect(removed.ok && removed.automation.revision).toBe(4);
    expect(removed.ok && removed.automation.action.browserIdentity).toBeUndefined();
    expect(removed.ok && removed.automation.permission).toEqual({ mode: 'approval' });
  });

  it('an edit that changes what runs keeps the identity but leaves it ungranted', async () => {
    const h = harness();
    await h.engine.start({ timers: false });
    const a = await h.engine.create(draft());
    if (!a.ok) throw new Error();
    await h.engine.grant(a.automation.id, 'approval', undefined, 1, identity(2));
    const renamed = await h.engine.update(a.automation.id, draft({ name: 'Renamed' }));
    expect(renamed.ok && renamed.automation).toMatchObject({ revision: 2, action: { browserIdentity: { boundRevision: 2 } } });
    expect((await h.engine.runNow(a.automation.id, 'test')).ok).toBe(true);
    await settleLaunch(h);
    const edited = await h.engine.update(a.automation.id, draft({ action: { kind: 'launch', cwd: '/work/repo', agent: 'claude', prompt: 'other' } }));
    expect(edited.ok && edited.automation.revision).toBe(3);
    expect(edited.ok && edited.automation.action.browserIdentity?.boundRevision).toBe(2);
    const skipped = await h.engine.startRun(h.engine.list().automations[0], h.clock.t, 'scheduled');
    expect(skipped).toMatchObject({ state: 'skipped', reason: 'needs_regrant' });
  });

  it('Codex with an identity is approval-only', async () => {
    const h = harness();
    await h.engine.start({ timers: false });
    const a = await h.engine.create(draft({ action: { kind: 'launch', cwd: '/work/repo', agent: 'codex', prompt: 'p' } }));
    if (!a.ok) throw new Error();
    expect(await h.engine.grant(a.automation.id, 'bypass', undefined, 1, identity(2))).toMatchObject({ ok: false });
    expect((await h.engine.grant(a.automation.id, 'approval', undefined, 1, identity(2))).ok).toBe(true);
  });

  it('answers the run identity only for a live run of this incarnation, with the snapshot it launched with', async () => {
    const h = harness();
    await h.engine.start({ timers: false });
    const a = await h.engine.create(draft());
    if (!a.ok) throw new Error();
    await h.engine.grant(a.automation.id, 'auto', undefined, 1, identity(2));
    expect((await h.engine.runNow(a.automation.id, 'manual')).ok).toBe(true);
    await settleLaunch(h);
    const run = h.engine.listRuns()[0];
    expect(run.browserIdentity).toMatchObject({ paneId: 'pane-a', boundRevision: 2 });
    // The unattended run keeps the wmux server (browser-only is main's rule).
    expect(h.created[0].command).toBe('claude --permission-mode auto');
    // No workspace hint in its env: its workspace comes from main's walk.
    expect(h.created[0].env['WMUX_WORKSPACE_ID']).toBeUndefined();
    const ri = h.engine.runIdentity(run.ptyId);
    expect(ri.run).toMatchObject({ runId: run.id, automationId: a.automation.id, revision: 2, browserIdentity: { paneId: 'pane-a' } });
    expect(h.engine.identityRuns().runs).toEqual([{ ptyId: run.ptyId, pid: 4242, automationId: a.automation.id, revision: 2 }]);
    // The broadcast event says only that the run has one.
    const ev = h.events.filter((e) => e.type === 'run-changed').at(-1) as unknown as { run: Record<string, unknown> };
    expect(ev.run).not.toHaveProperty('browserIdentity');
    expect(ev.run.hasBrowserIdentity).toBe(true);
    // A later edit never changes what the running run is.
    await h.engine.grant(a.automation.id, 'auto', undefined, 2, identity(3, { paneId: 'pane-z' }));
    expect(h.engine.runIdentity(run.ptyId).run?.browserIdentity.paneId).toBe('pane-a');
    // A refused browser call is recorded on the run.
    expect(await h.engine.noteRunBrowser(run.id, 'browser_needs_consent')).toEqual({ ok: true });
    expect(h.engine.listRuns()[0].detail).toBe('browser_needs_consent');
    // A consent nobody could answer, too — and nothing outside the three.
    expect(await h.engine.noteRunBrowser(run.id, 'browser_consent_unattended')).toEqual({ ok: true });
    expect(h.engine.listRuns()[0].detail).toBe('browser_consent_unattended');
    expect(await h.engine.noteRunBrowser(run.id, 'submit_retried')).toEqual({ ok: false, error: 'Invalid detail' });
    // An unknown or ended run gets nothing.
    expect(h.engine.runIdentity('auto-nope').run).toBeNull();
    await h.engine.cancelRun(run.id);
    expect(h.engine.runIdentity(run.ptyId).run).toBeNull();
    expect(h.engine.identityRuns().runs).toEqual([]);
    // A fresh daemon incarnation answers nothing for the same PTY.
    const restarted = harness({ dir: h.dir });
    await restarted.engine.start({ timers: false });
    expect(restarted.engine.runIdentity(run.ptyId).run).toBeNull();
  });

  it('a schedule without an identity launches exactly as before', async () => {
    const h = harness();
    await h.engine.start({ timers: false });
    const a = await h.engine.create(draft());
    if (!a.ok) throw new Error();
    await h.engine.grant(a.automation.id, 'auto', undefined);
    await h.engine.runNow(a.automation.id, 'manual');
    await settleLaunch(h);
    expect(h.created[0].command).toBe('claude --permission-mode auto --disallowedTools mcp__wmux');
    expect(h.engine.listRuns()[0].browserIdentity).toBeUndefined();
    expect(h.engine.runIdentity(h.engine.listRuns()[0].ptyId).run).toBeNull();
  });
});

describe('AutomationEngine — whenSaved', () => {
  it('resolves only once the saves queued before it are on disk', async () => {
    const h = harness();
    await h.engine.start({ timers: false });
    // Not awaited: create queues its save before its first await.
    const created = h.engine.create(draft());
    await h.engine.whenSaved();
    const onDisk = JSON.parse(fs.readFileSync(path.join(h.dir, AUTOMATIONS_FILE), 'utf8')) as { automations: unknown[] };
    expect(onDisk.automations).toHaveLength(1);
    expect((await created).ok).toBe(true);
  });

  it('after stop, waits for a launch still under way, so nothing is written once it resolves', async () => {
    const h = harness();
    await h.engine.start({ timers: false });
    const created = await h.engine.create(draft());
    if (!created.ok) throw new Error(created.error);
    const res = await h.engine.runNow(created.automation.id, 'manual');
    if (!res.ok) throw new Error(res.error);
    // runNow returns once the claim is on disk; the launch goes on detached.
    expect(res.run.state).toBe('launching');
    h.engine.stop();
    await h.engine.whenSaved();
    expect(h.engine.listRuns().some((r) => r.state === 'launching')).toBe(false);
    const runsFile = path.join(h.dir, AUTOMATION_RUNS_FILE);
    const written = fs.readFileSync(runsFile, 'utf8');
    await settle();
    expect(fs.readFileSync(runsFile, 'utf8')).toBe(written);
  });
});

describe('AutomationEngine — failure breaker', () => {
  interface Breaker {
    h: Harness;
    id: string;
    /** false: the next run fails as launch_failed before any session exists. */
    folder: { ok: boolean };
    signedOut: { v: boolean };
  }

  async function breaker(opts: { dir?: string; ports?: Partial<AutomationEnginePorts>; id?: string } = {}): Promise<Breaker> {
    const folder = { ok: false };
    const signedOut = { v: false };
    const h = harness({
      dir: opts.dir,
      ports: { isDirectory: () => folder.ok, signedOut: async () => signedOut.v, ...opts.ports },
    });
    await h.engine.start({ timers: false });
    let id = opts.id;
    if (!id) {
      const created = await h.engine.create(draft());
      if (!created.ok) throw new Error(created.error);
      id = created.automation.id;
    }
    return { h, id, folder, signedOut };
  }

  const schedule = (b: Breaker) => {
    const a = b.h.engine.list().automations.find((x) => x.id === b.id);
    if (!a) throw new Error('schedule gone');
    return a;
  };
  const pausedItems = (b: Breaker) => (b.h.engine.list().pendingAttention ?? []).filter((x) => x.kind === 'failure-paused');
  const pausedEvents = (b: Breaker) => b.h.events.filter((e) => e.type === 'attention' && e.kind === 'failure-paused');
  const runById = (b: Breaker, runId: string) => {
    const run = b.h.engine.listRuns().find((r) => r.id === runId);
    if (!run) throw new Error('run gone');
    return run;
  };

  /** One scheduled occurrence, settled: with the folder missing it ends launch_failed, otherwise it is left running. */
  async function scheduled(b: Breaker): Promise<AutomationRun> {
    b.h.clock.t += MIN;
    const run = await b.h.engine.startRun(schedule(b), b.h.clock.t, 'scheduled');
    await settleLaunch(b.h);
    return runById(b, run.id);
  }

  async function failures(b: Breaker, n: number): Promise<void> {
    for (let i = 0; i < n; i++) expect(await scheduled(b)).toMatchObject({ state: 'failed', reason: 'launch_failed' });
  }

  it('a run in a folder whose drive does not answer fails without a look at it', async () => {
    const isDirectory = vi.fn(() => true);
    const log = vi.fn();
    const b = await breaker({ ports: { isDirectory, log } });
    drive.answers = false;
    try {
      await failures(b, 1);
    } finally {
      drive.answers = true;
    }
    expect(isDirectory).not.toHaveBeenCalled();
    const said = () => log.mock.calls.map(([, line]) => String(line)).filter((line) => line.includes('launch refused')).at(-1);
    expect(said()).toMatch(/The drive of this folder does not answer\.$/);
    isDirectory.mockReturnValueOnce(false);
    await failures(b, 1);
    expect(said()).toMatch(/Folder is missing$/);
    isDirectory.mockClear();
    // A disk that sleeps, as at night, gets the time to start up.
    expect(drive.patience.at(-1)).toBe(30_000);
    expect((await scheduled(b)).state).toBe('running');
    expect(isDirectory).toHaveBeenCalled();
  });

  /** A scheduled run that launches fully and is left running. */
  async function live(b: Breaker): Promise<AutomationRun> {
    b.folder.ok = true;
    const run = await scheduled(b);
    b.folder.ok = false;
    expect(run.state).toBe('running');
    return run;
  }

  async function exit(b: Breaker, run: AutomationRun, code: number | null): Promise<void> {
    b.h.alive.delete(`auto-${run.id}`);
    await b.h.engine.onSessionDied(`auto-${run.id}`, code);
  }

  it('three scheduled failures with one reason turn the schedule off with one reason-bearing notice', async () => {
    const b = await breaker();
    await failures(b, 2);
    expect(schedule(b)).toMatchObject({ enabled: true, failureStreak: { reason: 'launch_failed', count: 2 } });
    expect(pausedItems(b)).toEqual([]);
    await failures(b, 1);
    expect(schedule(b)).toMatchObject({ enabled: false, nextRunAt: null, failureStreak: { reason: 'launch_failed', count: 3 } });
    expect(pausedItems(b)).toEqual([expect.objectContaining({ automationId: b.id, automationName: 'Nightly', reason: 'launch_failed' })]);
    expect(pausedEvents(b)).toEqual([{ type: 'attention', automationId: b.id, automationName: 'Nightly', kind: 'failure-paused' }]);
    const tripped = b.h.events.filter((e) => e.type === 'run-changed' && e.pausedSchedule);
    expect(tripped).toEqual([expect.objectContaining({ run: expect.objectContaining({ state: 'failed', reason: 'launch_failed' }) })]);
    // A scheduled run already claimed when the breaker tripped fails later: nothing more.
    await failures(b, 1);
    expect(schedule(b)).toMatchObject({ enabled: false, failureStreak: { count: 3 } });
    expect(pausedItems(b)).toHaveLength(1);
    expect(pausedEvents(b)).toHaveLength(1);
  });

  it('a different reason starts the count again', async () => {
    const b = await breaker();
    await failures(b, 2);
    b.signedOut.v = true;
    expect(await scheduled(b)).toMatchObject({ state: 'failed', reason: 'login_needed' });
    expect(schedule(b)).toMatchObject({ enabled: true, failureStreak: { reason: 'login_needed', count: 1 } });
  });

  it('a completed scheduled run resets the streak', async () => {
    const b = await breaker();
    await failures(b, 2);
    const run = await live(b);
    await exit(b, run, 0);
    expect(runById(b, run.id).state).toBe('completed');
    expect(schedule(b).failureStreak).toBeUndefined();
    await failures(b, 2);
    expect(schedule(b)).toMatchObject({ enabled: true, failureStreak: { count: 2 } });
  });

  it('cancelled runs and overlap skips neither count nor break the streak', async () => {
    const b = await breaker();
    await failures(b, 2);
    const run = await live(b);
    expect(await scheduled(b)).toMatchObject({ state: 'skipped', reason: 'overlap' });
    await b.h.engine.cancelRun(run.id);
    expect(runById(b, run.id)).toMatchObject({ state: 'failed', reason: 'cancelled' });
    expect(schedule(b)).toMatchObject({ enabled: true, failureStreak: { reason: 'launch_failed', count: 2 } });
    await failures(b, 1);
    expect(schedule(b)).toMatchObject({ enabled: false, failureStreak: { count: 3 } });
  });

  it('a flood of missed occurrences that evicts the failures from history does not break the streak', async () => {
    const b = await breaker();
    await failures(b, 2);
    const earlier = b.h.engine.listRuns().map((r) => r.id);
    // Skips are stamped with the clock, and pruning keeps the newest by end time.
    b.h.clock.t += 12 * 24 * 60 * MIN;
    b.h.engine.tick(b.h.clock.t);
    await settleLaunch(b.h);
    const runs = b.h.engine.listRuns();
    expect(runs.filter((r) => r.state === 'skipped').length).toBeGreaterThanOrEqual(9);
    for (const id of earlier) expect(runs.map((r) => r.id)).not.toContain(id);
    // The tick also fired the one occurrence still in its grace window: the third failure.
    expect(runs.filter((r) => r.state === 'failed')).toEqual([expect.objectContaining({ reason: 'launch_failed' })]);
    expect(schedule(b)).toMatchObject({ enabled: false, failureStreak: { reason: 'launch_failed', count: 3 } });
    expect(pausedItems(b)).toHaveLength(1);
  });

  it('unknown ends, live or swept at restart, neither count nor break the streak; the streak survives the restart', async () => {
    const b = await breaker();
    await failures(b, 2);
    const ambiguous = await live(b);
    await exit(b, ambiguous, null);
    expect(runById(b, ambiguous.id).state).toBe('unknown');
    const open = await live(b);
    b.h.engine.stop();
    await b.h.engine.whenSaved();
    let n = 0;
    const again = await breaker({ dir: b.h.dir, id: b.id, ports: { newId: () => `b${++n}` } });
    again.h.clock.t = b.h.clock.t;
    expect(runById(again, open.id)).toMatchObject({ state: 'unknown', reason: 'interrupted' });
    expect(schedule(again)).toMatchObject({ enabled: true, failureStreak: { reason: 'launch_failed', count: 2 } });
    await failures(again, 1);
    expect(schedule(again)).toMatchObject({ enabled: false, failureStreak: { count: 3 } });
  });

  it('an unanswered wait (await_timeout) neither counts nor breaks the streak', async () => {
    const b = await breaker();
    await failures(b, 2);
    b.h.state.pendingApproval = true;
    for (let i = 0; i < 3; i++) {
      const run = await live(b);
      await b.h.engine.monitorOnce();
      expect(runById(b, run.id).state).toBe('awaiting');
      b.h.clock.t += 16 * MIN;
      await b.h.engine.monitorOnce();
      expect(runById(b, run.id)).toMatchObject({ state: 'failed', reason: 'await_timeout' });
    }
    expect(schedule(b)).toMatchObject({ enabled: true, failureStreak: { reason: 'launch_failed', count: 2 } });
    expect(pausedItems(b)).toEqual([]);
  });

  it('a run whose end is reported twice counts once', async () => {
    const b = await breaker();
    for (let i = 0; i < 3; i++) {
      const run = await live(b);
      await b.h.engine.onAgentEvent(`auto-${run.id}`, { kind: 'agent.stop_failure', status: 'error' });
      await exit(b, run, 3);
      if (i === 2) await b.h.engine.monitorOnce();
      expect(runById(b, run.id)).toMatchObject({ state: 'failed', reason: 'agent_error' });
    }
    expect(schedule(b)).toMatchObject({ enabled: false, failureStreak: { reason: 'agent_error', count: 3 } });
    expect(pausedItems(b)).toHaveLength(1);
    expect(pausedEvents(b)).toHaveLength(1);
  });

  it('manual and test runs never touch the streak, and run on a paused schedule', async () => {
    const b = await breaker();
    await failures(b, 2);
    const manual = await b.h.engine.runNow(b.id, 'manual');
    if (!manual.ok) throw new Error(manual.error);
    await settleLaunch(b.h);
    expect(runById(b, manual.run.id)).toMatchObject({ state: 'failed', reason: 'launch_failed' });
    expect(schedule(b)).toMatchObject({ enabled: true, failureStreak: { count: 2 } });
    await failures(b, 1);
    expect(schedule(b).enabled).toBe(false);

    const failedTest = await b.h.engine.runNow(b.id, 'test');
    expect(failedTest.ok).toBe(true);
    await settleLaunch(b.h);
    b.folder.ok = true;
    const passed = await b.h.engine.runNow(b.id, 'manual');
    if (!passed.ok) throw new Error(passed.error);
    await settleLaunch(b.h);
    await exit(b, runById(b, passed.run.id), 0);
    expect(runById(b, passed.run.id).state).toBe('completed');
    expect(schedule(b)).toMatchObject({ enabled: false, failureStreak: { reason: 'launch_failed', count: 3 } });
    expect(pausedItems(b)).toHaveLength(1);
  });

  it('turning the schedule back on clears the streak and the notice; one more failure does not trip it', async () => {
    const b = await breaker();
    await failures(b, 3);
    const res = await b.h.engine.setEnabled(b.id, true);
    expect(res.ok && res.automation.failureStreak).toBeUndefined();
    expect(schedule(b).enabled).toBe(true);
    expect(schedule(b).nextRunAt).not.toBeNull();
    expect(pausedItems(b)).toEqual([]);
    await failures(b, 1);
    expect(schedule(b)).toMatchObject({ enabled: true, failureStreak: { count: 1 } });
  });

  it('a person turning the schedule off mid-streak clears it, and the run in flight raises nothing', async () => {
    const b = await breaker();
    await failures(b, 2);
    const run = await live(b);
    await b.h.engine.setEnabled(b.id, false);
    expect(schedule(b).failureStreak).toBeUndefined();
    await exit(b, run, 3);
    expect(runById(b, run.id)).toMatchObject({ state: 'failed', reason: 'process_exit' });
    expect(schedule(b).failureStreak).toBeUndefined();
    expect(pausedItems(b)).toEqual([]);
    expect(pausedEvents(b)).toEqual([]);
  });

  it('a paused schedule stays paused across a restart, with its notice, and nothing is announced again', async () => {
    const b = await breaker();
    await failures(b, 3);
    b.h.engine.stop();
    await b.h.engine.whenSaved();
    let n = 0;
    const again = await breaker({ dir: b.h.dir, id: b.id, ports: { newId: () => `b${++n}` } });
    expect(schedule(again)).toMatchObject({ enabled: false, nextRunAt: null, failureStreak: { reason: 'launch_failed', count: 3 } });
    expect(pausedItems(again)).toEqual([expect.objectContaining({ reason: 'launch_failed' })]);
    again.h.engine.tick(again.h.clock.t + MIN);
    expect(again.h.events.filter((e) => e.type === 'attention')).toEqual([]);
  });

  it('an edit to what runs starts the streak over and answers the notice; a time-only edit keeps it', async () => {
    const b = await breaker();
    await failures(b, 2);
    const later = draft({ trigger: { kind: 'schedule', weekdays: [0, 1, 2, 3, 4, 5, 6], time: '09:45', graceMinutes: 60 } });
    expect((await b.h.engine.update(b.id, later)).ok).toBe(true);
    expect(schedule(b).failureStreak).toEqual({ reason: 'launch_failed', count: 2 });

    await failures(b, 1);
    expect(pausedItems(b)).toHaveLength(1);
    const fixed = draft({ action: { kind: 'launch', cwd: '/work/other', agent: 'claude', prompt: 'do the thing' } });
    expect((await b.h.engine.update(b.id, fixed)).ok).toBe(true);
    expect(schedule(b).failureStreak).toBeUndefined();
    expect(pausedItems(b)).toEqual([]);
    expect(schedule(b).enabled).toBe(false);
  });

  it('a run that started before an edit to what runs neither counts nor breaks the new streak', async () => {
    const b = await breaker();
    await failures(b, 2);
    const run = await live(b);
    const fixed = draft({ action: { kind: 'launch', cwd: '/work/other', agent: 'claude', prompt: 'do the thing' } });
    expect((await b.h.engine.update(b.id, fixed)).ok).toBe(true);
    await exit(b, run, 3);
    expect(runById(b, run.id)).toMatchObject({ state: 'failed', reason: 'process_exit' });
    expect(schedule(b).failureStreak).toBeUndefined();
  });

  it('a person turning a paused schedule off answers its notice', async () => {
    const b = await breaker();
    await failures(b, 3);
    expect(pausedItems(b)).toHaveLength(1);
    await b.h.engine.setEnabled(b.id, false);
    expect(pausedItems(b)).toEqual([]);
    expect(schedule(b).failureStreak).toBeUndefined();
  });
});

describe('AutomationEngine — one retry after a temporary provider error', () => {
  /** A harness whose continue port and folder-trust verdict are recorded and settable. */
  function retryHarness(opts: { dir?: string; trust?: 'trust' | 'clear' | 'unknown' } = {}) {
    const continues: Array<{ id: string; slug: string; incarnationId: string; wanted: boolean }> = [];
    const trust = { state: opts.trust ?? 'clear' as 'trust' | 'clear' | 'unknown' };
    const h = harness({
      ...(opts.dir ? { dir: opts.dir } : {}),
      ports: {
        deliverContinue: async (id, slug, incarnationId, stillWanted) => {
          continues.push({ id, slug, incarnationId, wanted: stillWanted() });
          return 'sent';
        },
        folderTrustState: async () => trust.state,
      },
    });
    return { ...h, continues, trust };
  }

  const fail = (h: Harness, run: AutomationRun, extra: Record<string, unknown> = {}) =>
    h.engine.onAgentEvent(`auto-${run.id}`, { kind: 'agent.stop_failure', status: 'error', ...extra });

  it('holds a network failure, continues once after 5 minutes, and a success completes the run', async () => {
    const h = retryHarness();
    const run = await startedRun(h);
    const failedAt = h.clock.t;
    await fail(h, run, { transientFailure: true });
    h.state.agent = { ...h.state.agent, status: 'error' };
    expect(h.engine.listRuns()[0]).toMatchObject({ state: 'running', retryAt: failedAt + 5 * MIN });
    expect(h.engine.listRuns()[0].reason).toBeUndefined();
    // Nothing final reached the event stream, so no failed toast.
    expect(h.events.some((e) => e.type === 'run-changed' && e.run.state === 'failed')).toBe(false);
    // A transcript turn end of the failed turn does not complete a held run.
    h.state.turnEndAt = failedAt + 1;
    await h.engine.monitorOnce(failedAt + 4 * MIN);
    expect(h.continues).toEqual([]);
    expect(h.engine.listRuns()[0].state).toBe('running');
    h.clock.t = failedAt + 5 * MIN;
    await h.engine.monitorOnce(h.clock.t);
    expect(h.continues).toEqual([{ id: `auto-${run.id}`, slug: 'claude', incarnationId: 'inc-1', wanted: true }]);
    // The original prompt went out once, at launch, and never again.
    expect(h.delivered).toEqual(['do the thing']);
    expect(h.engine.listRuns()[0]).toMatchObject({ state: 'running', retried: true });
    expect(h.engine.listRuns()[0].retryAt).toBeUndefined();
    // The old turn end is older than the continue: still running.
    await h.engine.monitorOnce(h.clock.t + 5_000);
    expect(h.engine.listRuns()[0].state).toBe('running');
    await h.engine.monitorOnce(h.clock.t + 6 * MIN);
    expect(h.continues).toHaveLength(1);
    await h.engine.onAgentEvent(`auto-${run.id}`, { kind: 'agent.stop', status: 'complete' });
    expect(h.engine.listRuns()[0]).toMatchObject({ state: 'completed', retried: true });
  });

  it('a second failure after the continue is final, and says it was retried once', async () => {
    const h = retryHarness();
    const run = await startedRun(h);
    await fail(h, run, { transientFailure: true });
    h.clock.t += 5 * MIN;
    await h.engine.monitorOnce(h.clock.t);
    await fail(h, run, { transientFailure: true });
    expect(h.engine.listRuns()[0]).toMatchObject({ state: 'failed', reason: 'agent_error', detail: 'retried_once', retried: true });
    // The only failed state the event stream (and so the toast) ever saw is this final one.
    expect(h.events.filter((e) => e.type === 'run-changed' && e.run.state === 'failed')).toHaveLength(1);
    await h.engine.monitorOnce(h.clock.t + 10 * MIN);
    expect(h.continues).toHaveLength(1);
  });

  it('auth, quota and unknown failures stay final at once', async () => {
    for (const extra of [{ authFailure: true }, {}] as const) {
      const h = retryHarness();
      const run = await startedRun(h);
      await fail(h, run, extra);
      const ended = h.engine.listRuns()[0];
      expect(ended).toMatchObject({ state: 'failed', reason: 'authFailure' in extra ? 'login_needed' : 'agent_error' });
      expect(ended.retryAt).toBeUndefined();
      expect(ended.detail).toBeUndefined();
      await h.engine.monitorOnce(h.clock.t + 10 * MIN);
      expect(h.continues).toEqual([]);
    }
  });

  it('the per-schedule opt-out and the global setting off keep today\'s behaviour, and arm nothing', async () => {
    const off = retryHarness();
    const run = await startedRun(off, { policy: { retryTransientErrors: false } });
    expect(off.engine.list().automations[0].policy.retryTransientErrors).toBe(false);
    expect(off.engine.armTransientRetry(`auto-${run.id}`)).toBe(false);
    await fail(off, run, { transientFailure: true });
    expect(off.engine.listRuns()[0]).toMatchObject({ state: 'failed', reason: 'agent_error' });

    const global = retryHarness();
    await global.engine.start({ timers: false });
    expect(global.engine.list().settings).toEqual({ retryTransientErrors: true });
    expect(await global.engine.setSettings({ retryTransientErrors: false })).toEqual({ ok: true, settings: { retryTransientErrors: false } });
    const created = await global.engine.create(draft());
    if (!created.ok) throw new Error(created.error);
    await global.engine.runNow(created.automation.id, 'manual');
    await settleLaunch(global);
    const globalRun = global.engine.listRuns()[0];
    expect(global.engine.armTransientRetry(`auto-${globalRun.id}`)).toBe(false);
    await fail(global, globalRun, { transientFailure: true });
    expect(global.engine.listRuns()[0]).toMatchObject({ state: 'failed', reason: 'agent_error' });
    await global.engine.monitorOnce(global.clock.t + 10 * MIN);
    expect([...off.continues, ...global.continues]).toEqual([]);
    // The setting is the daemon's own and survives a restart.
    global.engine.stop();
    await global.engine.whenSaved();
    const reread = harness({ dir: global.dir });
    await reread.engine.start({ timers: false });
    expect(reread.engine.list().settings).toEqual({ retryTransientErrors: false });
  });

  it('arming is synchronous, so the push gate knows; a later hook delivery of the same failure is ignored', async () => {
    const h = retryHarness();
    const run = await startedRun(h);
    expect(h.engine.armTransientRetry(`auto-${run.id}`, 'veto')).toBe(false);
    expect(h.engine.armTransientRetry('not-a-run-pane')).toBe(false);
    expect(h.engine.armTransientRetry(`auto-${run.id}`, 'emit')).toBe(true);
    expect(h.engine.listRuns()[0].retryAt).toBe(h.clock.t + 5 * MIN);
    // Armed once only.
    expect(h.engine.armTransientRetry(`auto-${run.id}`)).toBe(false);
    await fail(h, run, { transientFailure: true });
    expect(h.engine.listRuns()[0].state).toBe('running');
  });

  it('a pane no longer the run\'s, or showing a trust prompt, at retry time gets no write and ends failed at once', async () => {
    const cases: Array<(h: ReturnType<typeof retryHarness>) => void> = [
      (h) => { h.state.agent = { ...h.state.agent, incarnationId: 'inc-2' }; },
      (h) => { h.state.agent = { ...h.state.agent, slug: 'codex' }; },
      (h) => { h.trust.state = 'trust'; },
    ];
    for (const change of cases) {
      const h = retryHarness();
      const run = await startedRun(h);
      await fail(h, run, { transientFailure: true });
      change(h);
      h.clock.t += 5 * MIN;
      await h.engine.monitorOnce(h.clock.t);
      expect(h.continues).toEqual([]);
      expect(h.engine.listRuns()[0]).toMatchObject({ state: 'failed', reason: 'agent_error', detail: 'retry_blocked' });
      expect(h.delivered).toEqual(['do the thing']);
    }
  });

  it('a pane that stays busy or unclear past the short grace gets no write and ends failed', async () => {
    const cases: Array<(h: ReturnType<typeof retryHarness>) => void> = [
      (h) => { h.state.agent = { ...h.state.agent, status: 'running' }; },
      (h) => { h.state.agent = { ...h.state.agent, inputQuiet: false }; },
      (h) => { h.state.pendingApproval = true; },
      (h) => { h.trust.state = 'unknown'; },
    ];
    for (const change of cases) {
      const h = retryHarness();
      const run = await startedRun(h);
      await fail(h, run, { transientFailure: true });
      change(h);
      h.clock.t += 5 * MIN;
      await h.engine.monitorOnce(h.clock.t);
      // Asked again on the next passes, still held, nothing written.
      expect(h.engine.listRuns()[0]).toMatchObject({ state: 'running', retryAt: h.clock.t });
      await h.engine.monitorOnce(h.clock.t + 61_000);
      expect(h.continues).toEqual([]);
      expect(h.engine.listRuns()[0]).toMatchObject({ state: 'failed', reason: 'agent_error', detail: 'retry_blocked' });
      expect(h.delivered).toEqual(['do the thing']);
    }
  });

  it('a pane only momentarily not ready gets its continue on a later pass', async () => {
    const h = retryHarness();
    const run = await startedRun(h);
    await fail(h, run, { transientFailure: true });
    h.state.agent = { ...h.state.agent, inputQuiet: false };
    h.clock.t += 5 * MIN;
    await h.engine.monitorOnce(h.clock.t);
    expect(h.continues).toEqual([]);
    h.state.agent = { ...h.state.agent, inputQuiet: true };
    h.clock.t += 5_000;
    await h.engine.monitorOnce(h.clock.t);
    expect(h.continues).toHaveLength(1);
    expect(h.engine.listRuns()[0]).toMatchObject({ state: 'running', retried: true });
  });

  it('a late first pass still gets the grace, and a verification blip on the same process is not final', async () => {
    const h = retryHarness();
    const run = await startedRun(h);
    await fail(h, run, { transientFailure: true });
    h.state.agent = { ...h.state.agent, verified: false };
    // The machine slept through the due time and well past the grace.
    h.clock.t += 30 * MIN;
    await h.engine.monitorOnce(h.clock.t);
    expect(h.engine.listRuns()[0].state).toBe('running');
    expect(h.continues).toEqual([]);
    h.state.agent = { ...h.state.agent, verified: true };
    h.clock.t += 5_000;
    await h.engine.monitorOnce(h.clock.t);
    expect(h.continues).toHaveLength(1);
  });

  it('the session exiting while its continue is being delivered ends the run failed, not completed', async () => {
    const h = retryHarness();
    const run = await startedRun(h);
    const pane = `auto-${run.id}`;
    h.engine['ports'].deliverContinue = async () => {
      await h.engine.onSessionDied(pane, 0);
      return 'sent';
    };
    await fail(h, run, { transientFailure: true });
    h.clock.t += 5 * MIN;
    await h.engine.monitorOnce(h.clock.t);
    expect(h.engine.listRuns()[0]).toMatchObject({ state: 'failed', reason: 'agent_error', detail: 'retry_blocked' });
  });

  it('a continue the delivery keeps refusing ends the run failed, and the session going away while held does too', async () => {
    const refused = retryHarness();
    refused.engine['ports'].deliverContinue = async () => 'busy';
    const run = await startedRun(refused);
    await fail(refused, run, { transientFailure: true });
    refused.clock.t += 5 * MIN;
    await refused.engine.monitorOnce(refused.clock.t);
    expect(refused.engine.listRuns()[0]).toMatchObject({ state: 'running', retryAt: refused.clock.t });
    expect(refused.engine.listRuns()[0].retried).toBeUndefined();
    await refused.engine.monitorOnce(refused.clock.t + 61_000);
    expect(refused.engine.listRuns()[0]).toMatchObject({ state: 'failed', reason: 'agent_error', detail: 'retry_blocked' });

    const died = retryHarness();
    const diedRun = await startedRun(died);
    await fail(died, diedRun, { transientFailure: true });
    await died.engine.onSessionDied(`auto-${diedRun.id}`, 0);
    expect(died.engine.listRuns()[0]).toMatchObject({ state: 'failed', reason: 'agent_error', detail: 'retry_blocked' });
    expect(died.continues).toEqual([]);
  });

  it('the continued turn failing before its delivery returns still ends the run as retried once', async () => {
    const h = retryHarness();
    const run = await startedRun(h);
    const pane = `auto-${run.id}`;
    h.engine['ports'].deliverContinue = async () => {
      expect(h.engine.continuedRunPane(pane)).toBe(true);
      // The provider is still down: the hook lands while the submit is being confirmed.
      expect(h.engine.armTransientRetry(pane)).toBe(false);
      await h.engine.onAgentEvent(pane, { kind: 'agent.stop_failure', status: 'error', transientFailure: true });
      return 'sent';
    };
    await fail(h, run, { transientFailure: true });
    expect(h.engine.continuedRunPane(pane)).toBe(false);
    h.clock.t += 5 * MIN;
    await h.engine.monitorOnce(h.clock.t);
    expect(h.engine.listRuns()[0]).toMatchObject({ state: 'failed', reason: 'agent_error', detail: 'retried_once', retried: true });
    expect(h.engine.continuedRunPane(pane)).toBe(false);
  });

  it('a daemon restart while held closes the run failed with a clear reason, and nothing is sent', async () => {
    const h = retryHarness();
    const run = await startedRun(h);
    await fail(h, run, { transientFailure: true });
    h.engine.stop();
    await h.engine.whenSaved();
    const next = retryHarness({ dir: h.dir });
    await next.engine.start({ timers: false });
    const after = next.engine.listRuns().find((r) => r.id === run.id);
    expect(after).toMatchObject({ state: 'failed', reason: 'agent_error', detail: 'retry_interrupted' });
    expect(after?.retryAt).toBeUndefined();
    await next.engine.monitorOnce(next.clock.t + 10 * MIN);
    expect(next.continues).toEqual([]);
    expect(next.created).toEqual([]);
  });
});

describe('AutomationEngine — usage reserve', () => {
  it('holds a due scheduled run until the reserve lifts, then starts it for its own occurrence', async () => {
    let until: number | null = null;
    const asked: string[] = [];
    const h = harness({ ports: { reserveHold: (account) => { asked.push(account); return until; } } });
    await h.engine.start({ timers: false });
    const a = await h.engine.create(draft());
    if (!a.ok || a.automation.nextRunAt === null) throw new Error();
    const due = a.automation.nextRunAt;
    h.clock.t = due + 10 * MIN;
    until = h.clock.t + 2 * 60 * MIN;
    h.engine.tick();
    h.engine.tick(h.clock.t + MIN);
    await settle();
    expect(h.engine.listRuns()).toEqual([]);
    expect(asked[0]).toBe('default');
    expect(h.engine.list().automations[0].nextRunAt).toBe(due);
    expect(h.events.filter((e) => e.type === 'reserve-held')).toEqual([
      { type: 'reserve-held', automationId: a.automation.id, automationName: 'Nightly', account: 'default', untilMs: until },
    ]);
    // Past the reset: started for the occurrence it was held at, beyond its grace.
    h.clock.t = until + MIN;
    until = null;
    h.engine.tick();
    await settleLaunch(h);
    expect(h.engine.listRuns()).toMatchObject([{ trigger: 'scheduled', scheduledFor: due, state: 'running' }]);
  });

  it('when a newer occurrence came due while held, that one runs and the held one is recorded missed', async () => {
    let until: number | null = null;
    const h = harness({ ports: { reserveHold: () => until } });
    await h.engine.start({ timers: false });
    const a = await h.engine.create(draft());
    if (!a.ok || a.automation.nextRunAt === null) throw new Error();
    const due = a.automation.nextRunAt;
    h.clock.t = due + 10 * MIN;
    until = h.clock.t + 25 * 60 * MIN;
    h.engine.tick();
    const nextDue = due + 24 * 60 * MIN;
    h.clock.t = nextDue + 10 * MIN;
    until = null;
    h.engine.tick();
    await settleLaunch(h);
    const runs = h.engine.listRuns();
    expect(runs.find((r) => r.state !== 'skipped')).toMatchObject({ scheduledFor: nextDue, state: 'running' });
    expect(runs.find((r) => r.state === 'skipped')).toMatchObject({ scheduledFor: due, reason: 'missed' });
  });

  it('a held occurrence meets a restart as one that came due while the daemon was down', async () => {
    const dir = tempDir('wmux-reserve-');
    let until: number | null = null;
    const first = harness({ dir, ports: { reserveHold: () => until } });
    await first.engine.start({ timers: false });
    const a = await first.engine.create(draft());
    if (!a.ok || a.automation.nextRunAt === null) throw new Error();
    const due = a.automation.nextRunAt;
    first.clock.t = due + 10 * MIN;
    until = first.clock.t + 10 * 60 * MIN;
    first.engine.tick();
    first.engine.stop();
    await first.engine.whenSaved();
    const second = harness({ dir });
    second.clock.t = due + 3 * 60 * MIN; // past its 60 min grace
    await second.engine.start({ timers: false });
    second.engine.tick();
    await settle();
    expect(second.engine.listRuns()).toMatchObject([{ scheduledFor: due, state: 'skipped', reason: 'daemon_down' }]);
  });

  it('never holds a run started by hand', async () => {
    const clock = { t: 0 };
    const h = harness({ ports: { reserveHold: () => clock.t + 60 * MIN } });
    clock.t = h.clock.t;
    const run = await startedRun(h);
    expect(run).toMatchObject({ trigger: 'manual', state: 'running' });
    expect(h.events.some((e) => e.type === 'reserve-held')).toBe(false);
  });

  it('an edit while held drops the held occurrence: the reset starts nothing old', async () => {
    let until: number | null = null;
    const h = harness({ ports: { reserveHold: () => until } });
    await h.engine.start({ timers: false });
    const a = await h.engine.create(draft());
    if (!a.ok || a.automation.nextRunAt === null) throw new Error();
    h.clock.t = a.automation.nextRunAt + 10 * MIN;
    until = h.clock.t + 60 * MIN;
    h.engine.tick();
    await h.engine.setEnabled(a.automation.id, false);
    await h.engine.setEnabled(a.automation.id, true);
    h.clock.t = until + MIN;
    h.engine.tick();
    await settle();
    expect(h.engine.listRuns()).toEqual([]);
  });
});
