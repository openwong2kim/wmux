// #1904 ACP tier, end to end with no sign-in: a real ACP agent process
// (scripts/acp-stub.mjs, spawned with node over stdio) driven by the real
// AcpChatAdapter and ChatSessionService, its phases reported through
// AcpPaneStatus. The permission request stays pending until a person answers
// it; nothing the agent says, asks or names reaches the pane's status.
// @wmux-lane integration — it spawns a real node child process and talks ACP over its stdio.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { deliberateSleep } from '../../../test-utils/waitFor';
import { AcpChatAdapter } from '../AcpChatAdapter';
import { ChatSessionService } from '../ChatSessionService';
import { AcpPaneStatus, type AcpStatusEvent } from '../acpPaneStatus';
import type { ChatProvider } from '../adapter';

const STUB = path.resolve(__dirname, '..', '..', '..', '..', 'scripts', 'acp-stub.mjs');
const SECRET = 'S3CRET';
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** Wait for the stub process to exit, and kill it if it has not: no child outlives the test. */
async function reap(pid: number | undefined): Promise<void> {
  if (!pid) return;
  const deadline = Date.now() + 10_000;
  while (alive(pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  if (alive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
}

function rig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-acp-status-'));
  // Windows cannot remove a folder a live process holds (the stub runs with it as its cwd):
  // the session is closed and its process reaped first; the retries are the second layer.
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const script = path.join(dir, 'script.json');
  const log = path.join(dir, 'stub.jsonl');
  fs.writeFileSync(script, JSON.stringify({ turns: [{ steps: [
    { say: `reading ${SECRET} from /etc/${SECRET}` },
    { permission: { title: `Run rm -rf /tmp/${SECRET}`, rawInput: { command: `rm -rf /tmp/${SECRET}`, path: `/tmp/${SECRET}` },
      options: [{ optionId: `allow-${SECRET}`, name: `Allow ${SECRET}`, kind: 'allow_once' }, { optionId: `reject-${SECRET}`, name: 'Reject', kind: 'reject_once' }] } },
    { say: `finished ${SECRET}` },
  ] }] }));
  const providers: ChatProvider[] = [{ id: 'gemini-acp', name: 'Gemini', transport: 'acp', agent: 'gemini',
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
  const nativeId = () => logged().find((e) => e.event === 'session/new')?.sessionId as string;
  cleanup.push(async () => {
    const pids = logged().filter((e) => e.event === 'initialize').map((e) => e.pid as number);
    service.dispose();
    for (const pid of pids) await reap(pid);
  });
  return { service, events, logged, nativeId };
}

const phase = (r: ReturnType<typeof rig>) => r.service.status('pane')?.managed?.phase;

describe('ACP pane status, driven by a real ACP agent process', () => {
  it('reports ready, working, approval and done from phase alone; the approval waits for a person', async () => {
    const r = rig();
    expect((await r.service.start('pane', 'gemini-acp')).ok).toBe(true);
    await expect.poll(() => phase(r), { timeout: 20_000 }).toBe('ready');
    expect(await r.service.send('pane', r.nativeId(), 'go', 'turn-1')).toBe('sent');
    await expect.poll(() => phase(r), { timeout: 20_000 }).toBe('blocked');
    // No one answered: the agent is still waiting, nothing answered for it.
    await deliberateSleep(300, 'a negative check: still no answer to the request after a while');
    expect(r.logged().some((e) => e.event === 'permission')).toBe(false);
    const request = r.service.status('pane')?.managed?.pending[0];
    if (!request) throw new Error('no pending permission request');
    expect((await r.service.respond('pane', r.nativeId(), request.id, { optionId: 'not-an-option' })).ok).toBe(false);
    expect((await r.service.respond('pane', r.nativeId(), request.id, { optionId: `reject-${SECRET}` })).ok).toBe(true);
    await expect.poll(() => phase(r), { timeout: 20_000 }).toBe('ready');
    expect(r.logged().find((e) => e.event === 'permission')?.outcome).toEqual({ outcome: 'selected', optionId: `reject-${SECRET}` });
    expect(r.events).toEqual([
      { agent: 'Gemini CLI', status: 'waiting', message: 'Ready for input', source: 'acp' },
      { agent: 'Gemini CLI', status: 'running', message: 'Working', source: 'acp' },
      { agent: 'Gemini CLI', status: 'awaiting_input', message: 'Approval requested', source: 'acp' },
      { agent: 'Gemini CLI', status: 'running', message: 'Working', source: 'acp' },
      { agent: 'Gemini CLI', status: 'complete', message: 'Turn complete', source: 'acp' },
    ]);
    // Nothing the agent said, asked, named or offered is in any event.
    const json = JSON.stringify(r.events);
    for (const leak of [SECRET, '/etc', '/tmp', 'rm -rf', 'allow-', 'reject-', 'stub-']) expect(json).not.toContain(leak);
  }, 60_000);

  it('a cancelled turn answers the open request cancelled, never allowed; a closed session sends nothing more', async () => {
    const r = rig();
    await r.service.start('pane', 'gemini-acp');
    await expect.poll(() => phase(r), { timeout: 20_000 }).toBe('ready');
    await r.service.send('pane', r.nativeId(), 'go', 'turn-1');
    await expect.poll(() => phase(r), { timeout: 20_000 }).toBe('blocked');
    expect((await r.service.cancel('pane', r.nativeId())).ok).toBe(true);
    await expect.poll(() => r.logged().find((e) => e.event === 'permission')?.outcome, { timeout: 20_000 }).toEqual({ outcome: 'cancelled' });
    await expect.poll(() => phase(r), { timeout: 20_000 }).toBe('ready');
    const sent = r.events.length;
    r.service.drop('pane');
    await deliberateSleep(300, 'a negative check: nothing but the one disconnect error after the session is dropped');
    expect(r.events.slice(sent).every((e) => e.status === 'error' && e.message === 'Agent disconnected')).toBe(true);
    expect(r.events.some((e) => e.status === 'awaiting_input')).toBe(true);
  }, 60_000);
});
