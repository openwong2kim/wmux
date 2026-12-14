// #1904 ACP tier: Qwen Code (0.30.0 `--acp`) as a managed ACP agent, through
// the existing path with no product change. A stand-in ACP process
// (scripts/acp-stub.mjs) declares loadSession like Qwen's ACP agent does and
// asks with Qwen's own permission options (ids and kinds as its acpAgent
// sends them). The request is shown as sent and answered by a person; a
// reconnect restores the same session through session/load.
// @wmux-lane integration — it spawns real node child processes and talks ACP over their stdio.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AcpChatAdapter } from '../AcpChatAdapter';
import { ChatSessionService } from '../ChatSessionService';
import { AcpPaneStatus, type AcpStatusEvent } from '../acpPaneStatus';
import type { ChatProvider } from '../adapter';

const STUB = path.resolve(__dirname, '..', '..', '..', '..', 'scripts', 'acp-stub.mjs');
/** Qwen Code 0.30.0's options for an edit, as its acpAgent sends them. */
const QWEN_OPTIONS = [
  { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
  { optionId: 'proceed_always_project', name: 'Always Allow in project: edit', kind: 'allow_always' },
  { optionId: 'proceed_always_user', name: 'Always Allow for user: edit', kind: 'allow_always' },
  { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
];

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** Wait for a stub process to exit, and kill it if it has not: no child outlives the test. */
async function reap(pid: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (alive(pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  if (alive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
}

function rig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-acp-qwen-'));
  // Windows cannot remove a folder a live process runs in: the stubs are reaped first; retries are the second layer.
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const script = path.join(dir, 'script.json');
  const log = path.join(dir, 'stub.jsonl');
  fs.writeFileSync(script, JSON.stringify({ turns: [{ steps: [
    { permission: { title: 'Edit notes.txt', rawInput: { path: 'notes.txt' }, options: QWEN_OPTIONS } },
    { say: 'edited' },
  ] }] }));
  const providers: ChatProvider[] = [{ id: 'qwen-acp', name: 'Qwen Code', transport: 'acp', agent: 'qwen',
    create: () => new AcpChatAdapter(process.execPath, [STUB, '--script', script, '--log', log]) }];
  const events: AcpStatusEvent[] = [];
  const status = new AcpPaneStatus({ hookOwns: () => false, broadcast: (_id, e) => events.push(e) });
  const service: ChatSessionService = new ChatSessionService({
    directory: path.join(dir, 'sessions'), providers,
    pane: () => ({ cwd: dir, env: { ...process.env, HOME: dir } }),
    changed: (id) => {
      const managed = service.status(id)?.managed;
      if (managed) status.note(id, providers.find((p) => p.id === managed.provider.id)?.agent, managed.provider.transport, managed.phase);
      else status.forget(id);
    },
  });
  const logged = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  cleanup.push(async () => {
    const pids = logged().filter((e) => e.event === 'initialize').map((e) => e.pid as number);
    service.dispose();
    for (const pid of pids) await reap(pid);
  });
  const nativeId = () => logged().find((e) => e.event === 'session/new')?.sessionId as string;
  return { service, events, logged, nativeId };
}

const phase = (r: ReturnType<typeof rig>) => r.service.status('pane')?.managed?.phase;

describe('Qwen Code over ACP, through the existing managed path', () => {
  it('shows Qwen\'s permission options as sent, and the agent gets the one a person picked', async () => {
    const r = rig();
    expect((await r.service.start('pane', 'qwen-acp')).ok).toBe(true);
    await expect.poll(() => phase(r), { timeout: 20_000 }).toBe('ready');
    await r.service.send('pane', r.nativeId(), 'edit it', 'turn-1');
    await expect.poll(() => phase(r), { timeout: 20_000 }).toBe('blocked');
    const request = r.service.status('pane')?.managed?.pending[0];
    if (!request || request.kind !== 'permission') throw new Error('no pending permission request');
    expect(request.options).toEqual(QWEN_OPTIONS.map((o) => ({ id: o.optionId, label: o.name })));
    expect((await r.service.respond('pane', r.nativeId(), request.id, { optionId: 'proceed_once' })).ok).toBe(true);
    await expect.poll(() => phase(r), { timeout: 20_000 }).toBe('ready');
    expect(r.logged().find((e) => e.event === 'permission')?.outcome).toEqual({ outcome: 'selected', optionId: 'proceed_once' });
    expect(r.events.map((e) => [e.agent, e.status])).toEqual([
      ['Qwen Code', 'waiting'], ['Qwen Code', 'running'], ['Qwen Code', 'awaiting_input'], ['Qwen Code', 'running'], ['Qwen Code', 'complete'],
    ]);
  }, 60_000);

  it('a reconnect restores the same session through session/load', async () => {
    const r = rig();
    await r.service.start('pane', 'qwen-acp');
    await expect.poll(() => phase(r), { timeout: 20_000 }).toBe('ready');
    const id = r.nativeId();
    expect((await r.service.reconnect('pane', id)).ok).toBe(true);
    await expect.poll(() => phase(r), { timeout: 20_000 }).toBe('ready');
    const loads = r.logged().filter((e) => e.event === 'session/load');
    expect(loads).toEqual([expect.objectContaining({ sessionId: id, refused: false })]);
    expect(r.logged().filter((e) => e.event === 'session/new')).toHaveLength(1);
  }, 60_000);
});
