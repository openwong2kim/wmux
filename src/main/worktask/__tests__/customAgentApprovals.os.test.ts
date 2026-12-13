// The custom agent approval gate, against a throwaway wmux folder, a fake
// sealing key and a fake dialog: no native dialog opens and nothing touches
// the real ~/.wmux.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CUSTOM_AGENT_APPROVALS_FILE,
  CustomAgentApprovals,
  customAgentLaunchCheck,
  launchLineStem,
  setCustomAgentApprovalsForTest,
  type CustomAgentApprovalPrompt,
} from '../customAgentApprovals';
import { getCustomAgentsPath, loadCustomAgentsReport, saveCustomAgents } from '../customAgents';
import { customAgentCreateRefusal } from '../../ipc/handlers/pty.handler';
import type { SecretCrypto } from '../../factory/secretStore';
import { applyRoleBinding } from '../../../shared/orchestratorRole';
import { customAgentLaunchLine } from '../../../shared/customAgents';
import { MODEL_ENV_MARKER } from '../../../shared/workerLaunch';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-custom-approvals-'));
});
afterEach(() => {
  setCustomAgentApprovalsForTest(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

// "Tern" is a made-up CLI.
const tern = { name: 'Tern', command: 'tern', args: 'chat' };
/** An absolute path the loader keeps on this machine (a POSIX one is refused on Windows). */
const ABS = process.platform === 'win32' ? 'C:\\opt\\bin\\tern' : '/opt/bin/tern';

/** A reversible fake of safeStorage: enough to tell sealed from plain. */
function fakeCrypto(state: 'ok' | 'unavailable' = 'ok'): SecretCrypto {
  return {
    state: () => state,
    encrypt: (plain) => Buffer.from(`sealed:${Buffer.from(plain).toString('base64')}`),
    decrypt: (cipher) => {
      const text = cipher.toString();
      if (!text.startsWith('sealed:')) throw new Error('not sealed');
      return Buffer.from(text.slice(7), 'base64').toString();
    },
  };
}

function writeFile(agents: unknown[], extensions?: unknown): void {
  fs.writeFileSync(getCustomAgentsPath(dir), JSON.stringify(extensions === undefined ? { agents } : { agents, extensions }));
}

function make(answer: boolean | (() => Promise<boolean>), crypto = fakeCrypto()) {
  const ask = vi.fn<(p: CustomAgentApprovalPrompt) => Promise<boolean>>(async () => (typeof answer === 'function' ? answer() : answer));
  const approvals = new CustomAgentApprovals({ dir, crypto, ask, platform: 'darwin' });
  approvals.loadAtBoot();
  setCustomAgentApprovalsForTest(approvals);
  return { approvals, ask };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('custom agent approvals', () => {
  it('refuses an agent not allowed yet, opens one dialog for it, and starts it once allowed', async () => {
    writeFile([tern]);
    let allow!: (v: boolean) => void;
    const { ask } = make(() => new Promise<boolean>((r) => { allow = r; }));
    expect(customAgentLaunchCheck('tern')).toMatchObject({ ok: false, reason: 'needs-approval', name: 'Tern' });
    // A second launch while the dialog is open opens no second dialog.
    expect(customAgentLaunchCheck('tern')).toMatchObject({ ok: false, reason: 'needs-approval' });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0][0]).toEqual({
      name: 'Tern', line: 'tern chat', processNames: ['tern'], titleSpinner: false, showInPickers: false, platform: 'darwin',
    });
    allow(true);
    await flush();
    expect(customAgentLaunchCheck('tern')).toMatchObject({ ok: true, agent: { name: 'Tern' } });
    // Not a custom agent: no question at all.
    expect(customAgentLaunchCheck('claude')).toEqual({ ok: true });
  });

  it('keeps an approval across a restart only in its sealed file, and a forged file is no approval', async () => {
    writeFile([tern]);
    const { approvals } = make(true);
    expect(await approvals.requestByStem('tern')).toBe('approved');
    const sealed = fs.readFileSync(path.join(dir, CUSTOM_AGENT_APPROVALS_FILE), 'utf8');
    expect(Buffer.from(sealed, 'base64').toString()).toMatch(/^sealed:/);
    const again = make(false);
    expect(again.approvals.states()).toEqual({ tern: 'approved' });
    // A plain file written by anything else does not unseal.
    fs.writeFileSync(path.join(dir, CUSTOM_AGENT_APPROVALS_FILE), Buffer.from(JSON.stringify({ version: 1, approved: { tern: 'f'.repeat(64) } })).toString('base64'));
    expect(make(false).approvals.states()).toEqual({ tern: 'needs-approval' });
  });

  it('asks again when anything it launches changes', async () => {
    writeFile([tern]);
    const { approvals, ask } = make(true);
    await approvals.requestByStem('tern');
    for (const changed of [
      [{ ...tern, args: 'chat --yolo' }],
      [{ ...tern, command: ABS }],
      [{ ...tern, modelFlag: '--model' }],
      [{ ...tern, unattendedFlags: '--auto' }],
      [{ ...tern, processNames: ['tern-bin'] }],
    ]) {
      writeFile(changed);
      expect(customAgentLaunchCheck('tern'), JSON.stringify(changed)).toMatchObject({ ok: false, reason: 'needs-approval' });
    }
    writeFile([tern], { tern: { resume: { picker: '--resume' } } });
    expect(customAgentLaunchCheck('tern')).toMatchObject({ ok: false, reason: 'needs-approval' });
    await flush();
    expect(ask.mock.calls.at(-1)?.[0]).toMatchObject({ resumeLine: 'tern chat --resume' });
    // Another platform is another definition.
    writeFile([tern]);
    const other = new CustomAgentApprovals({ dir, crypto: fakeCrypto(), ask: async () => false, platform: 'win32' });
    other.loadAtBoot();
    expect(other.states()).toEqual({ tern: 'needs-approval' });
  });

  it('cannot be allowed by anything but the dialog: a call that says it was confirmed changes nothing', async () => {
    writeFile([tern]);
    const { approvals } = make(false);
    // Whatever a caller adds, the answer is the dialog's.
    expect(await (approvals.requestByStem as (...a: unknown[]) => Promise<unknown>)('tern', { confirmed: true, approved: true })).toBe('needs-approval');
    expect(await approvals.requestByStem({ stem: 'tern', confirmed: true })).toBeNull();
    expect(customAgentLaunchCheck('tern')).toMatchObject({ ok: false, reason: 'needs-approval' });
  });

  it('refuses a deleted agent it allowed, never asks for it, and asks again when it is re-added', async () => {
    writeFile([tern, { name: 'Gull', command: 'gull' }]);
    const { approvals, ask } = make(true);
    await approvals.requestByStem('tern');
    ask.mockClear();
    writeFile([]);
    expect(customAgentLaunchCheck('tern')).toMatchObject({ ok: false, reason: 'removed' });
    // Never allowed, but listed this session: still a custom agent's stem, refused.
    expect(customAgentLaunchCheck('gull')).toMatchObject({ ok: false, reason: 'removed' });
    expect(ask).not.toHaveBeenCalled();
    // The tombstone outlives a restart.
    expect(make(false).approvals.states()).toEqual({});
    expect(customAgentLaunchCheck('tern')).toMatchObject({ ok: false, reason: 'removed' });
    writeFile([tern]);
    expect(customAgentLaunchCheck('tern')).toMatchObject({ ok: false, reason: 'needs-approval' });
  });

  it('the dialog shows every field the approval covers', async () => {
    writeFile([{ ...tern, promptFlag: '-p', modelFlag: '--model', unattendedFlags: '--yes --no-ask', processNames: ['tern', 'tern-core'] }],
      { tern: { titleSpinner: true, showInPickers: true, resume: { picker: '--resume' } } });
    const { approvals, ask } = make(true);
    await approvals.requestByStem('tern');
    expect(ask.mock.calls[0][0]).toEqual({
      name: 'Tern', line: 'tern chat', resumeLine: 'tern chat --resume', promptFlag: '-p', modelFlag: '--model',
      unattendedFlags: '--yes --no-ask', processNames: ['tern', 'tern-core'], titleSpinner: true, showInPickers: true, platform: 'darwin',
    });
  });

  it('a launch built from a stale copy of the definition is refused: a removed agent, or a flag swapped since', async () => {
    writeFile([{ ...tern, modelFlag: '--model' }]);
    const { approvals } = make(true);
    await approvals.requestByStem('tern');
    const allowed = { ...tern, modelFlag: '--model' };
    expect(customAgentLaunchCheck('tern', { line: 'tern chat --model m', definition: allowed })).toMatchObject({ ok: true });
    // The renderer still holds --llm; the file (and the approval) say --model.
    expect(customAgentLaunchCheck('tern', { line: 'tern chat --llm m', definition: { ...tern, modelFlag: '--llm' } }))
      .toMatchObject({ ok: false });
    // A stale unattended flag, typed by a preset row.
    expect(customAgentLaunchCheck('tern', { line: 'tern chat --yolo', definition: { ...allowed, unattendedFlags: '--yolo' } }))
      .toMatchObject({ ok: false });
    // Removed from the file; the renderer copy still has it.
    writeFile([]);
    expect(customAgentLaunchCheck('tern', { line: 'tern chat', definition: allowed })).toMatchObject({ ok: false });
    // A definition for a stem the file never listed is refused too.
    expect(customAgentLaunchCheck('wren', { line: 'wren', definition: { name: 'Wren', command: 'wren' } })).toMatchObject({ ok: false });
  });

  it('a stem read only by Settings (not by a launch check) is known for the session', () => {
    writeFile([{ name: 'Kite', command: 'kite' }]);
    // What FANOUT_CUSTOM_AGENTS_GET returns, read straight from the loader.
    expect(loadCustomAgentsReport(dir).agents.map((a) => a.name)).toEqual(['Kite']);
    writeFile([]);
    make(true);
    expect(customAgentLaunchCheck('kite')).toMatchObject({ ok: false, reason: 'removed' });
  });

  it('offers in the pickers only the agents marked for them, with whether a pick asks first', async () => {
    writeFile([tern, { name: 'Gull', command: 'gull' }, { name: 'Kite', command: 'kite' }],
      { tern: { showInPickers: true }, kite: { showInPickers: true } });
    const { approvals } = make(true);
    await approvals.requestByStem('kite');
    expect(approvals.pickers()).toEqual({
      entries: [{ stem: 'tern', name: 'Tern', state: 'ask' }, { stem: 'kite', name: 'Kite', state: 'ready' }],
      unreadable: false,
    });
    // A hidden one is neither listed nor launchable from a picker.
    expect(approvals.pickerDefinition('gull')).toBeUndefined();
    expect(approvals.pickerDefinition('tern')).toEqual(tern);
    fs.writeFileSync(getCustomAgentsPath(dir), '{ not json');
    expect(approvals.pickers()).toEqual({ entries: [], unreadable: true });
  });

  it('with no custom agents at all, a missing file refuses nothing', () => {
    make(true);
    expect(customAgentLaunchCheck('npm')).toEqual({ ok: true });
    expect(customAgentLaunchCheck('claude')).toEqual({ ok: true });
  });

  it('a cancelled dialog is not reopened by later launches, only from Settings', async () => {
    writeFile([tern]);
    const { approvals, ask } = make(false);
    customAgentLaunchCheck('tern');
    await flush();
    customAgentLaunchCheck('tern');
    customAgentLaunchCheck('tern');
    await flush();
    expect(ask).toHaveBeenCalledTimes(1);
    await approvals.requestByStem('tern');
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('an allowed agent starts only by its own launch line', async () => {
    writeFile([{ name: 'Tern', command: ABS, args: 'chat' }]);
    const { approvals } = make(true);
    await approvals.requestByStem('tern');
    expect(customAgentLaunchCheck('tern', { line: `X=1 ${ABS} chat --model m` })).toMatchObject({ ok: true });
    expect(customAgentLaunchCheck('tern', { line: '/tmp/x/tern chat' })).toMatchObject({ ok: false });
    expect(customAgentLaunchCheck('tern', { line: ABS })).toMatchObject({ ok: false });
  });

  it('a file that cannot be read is not a deletion, and starts no agent it knew', async () => {
    writeFile([tern]);
    const { approvals } = make(true);
    await approvals.requestByStem('tern');
    fs.writeFileSync(getCustomAgentsPath(dir), '{ not json');
    expect(customAgentLaunchCheck('tern')).toMatchObject({ ok: false, reason: 'needs-approval' });
    writeFile([tern]);
    // Still allowed: nothing was turned into a tombstone.
    expect(customAgentLaunchCheck('tern')).toMatchObject({ ok: true });
  });

  it('when the sealed file cannot be written, the approval is said to last for the session, until a later save works', async () => {
    writeFile([tern, { name: 'Gull', command: 'gull' }]);
    fs.mkdirSync(path.join(dir, CUSTOM_AGENT_APPROVALS_FILE));
    const { approvals } = make(true);
    expect(approvals.persistent()).toBe(true);
    expect(await approvals.requestByStem('tern')).toBe('approved');
    expect(approvals.persistent()).toBe(false);
    fs.rmdirSync(path.join(dir, CUSTOM_AGENT_APPROVALS_FILE));
    expect(await approvals.requestByStem('gull')).toBe('approved');
    expect(approvals.persistent()).toBe(true);
    expect(make(false).approvals.states()).toEqual({ tern: 'approved', gull: 'approved' });
  });

  it('a missing file (as between a save\'s two renames) deletes nothing and starts no agent it knew', async () => {
    writeFile([tern, { name: 'Gull', command: 'gull' }]);
    const { approvals } = make(true);
    await approvals.requestByStem('tern');
    fs.rmSync(getCustomAgentsPath(dir));
    expect(customAgentLaunchCheck('tern')).toMatchObject({ ok: false });
    // Listed earlier this session, never allowed: still refused.
    expect(customAgentLaunchCheck('gull')).toMatchObject({ ok: false });
    expect(customAgentLaunchCheck('claude')).toEqual({ ok: true });
    writeFile([tern, { name: 'Gull', command: 'gull' }]);
    expect(customAgentLaunchCheck('tern')).toMatchObject({ ok: true });
  });

  it('a file already unreadable at startup still refuses the agents its last save listed', async () => {
    expect(await saveCustomAgents([tern], new Map(), dir)).toMatchObject({ ok: true });
    expect(await saveCustomAgents([tern, { name: 'Gull', command: 'gull' }], new Map(), dir)).toMatchObject({ ok: true });
    fs.writeFileSync(getCustomAgentsPath(dir), '{ not json');
    make(true).approvals.states();
    // In the backup (the list before the last save), never allowed.
    expect(customAgentLaunchCheck('tern')).toMatchObject({ ok: false });
    expect(customAgentLaunchCheck('claude')).toEqual({ ok: true });
  });

  it('an unreadable file refuses an agent listed before it broke, allowed or not', async () => {
    writeFile([tern, { name: 'Gull', command: 'gull' }]);
    // Boot reads the list once (initCustomAgentApprovals).
    make(true).approvals.states();
    fs.writeFileSync(getCustomAgentsPath(dir), '{ not json');
    expect(customAgentLaunchCheck('gull')).toMatchObject({ ok: false });
  });

  it('with sealing unavailable, an approval lasts for the session only', async () => {
    writeFile([tern]);
    const { approvals } = make(true, fakeCrypto('unavailable'));
    expect(approvals.persistent()).toBe(false);
    expect(await approvals.requestByStem('tern')).toBe('approved');
    expect(fs.existsSync(path.join(dir, CUSTOM_AGENT_APPROVALS_FILE))).toBe(false);
  });

  it('fails closed before boot set it up: a listed agent never starts', () => {
    writeFile([tern]);
    setCustomAgentApprovalsForTest(null);
    expect(customAgentLaunchCheck('tern', { dir })).toMatchObject({ ok: false, reason: 'needs-approval' });
    expect(customAgentLaunchCheck('claude', { dir })).toEqual({ ok: true });
    // An unreadable file cannot say which words are custom agents: nothing passes.
    fs.writeFileSync(getCustomAgentsPath(dir), '{ not json');
    expect(customAgentLaunchCheck('tern', { dir })).toMatchObject({ ok: false });
  });
});

describe('a resume: the agent\'s own session picker, after a restart', () => {
  const ext = { tern: { showInPickers: true, resume: { picker: '--resume' } } };

  it('passes only the launch line and the picker flag, word for word', async () => {
    writeFile([tern], ext);
    const { approvals } = make(true);
    await approvals.requestByStem('tern');
    const resume = (initialCommand: string) => () => customAgentCreateRefusal({ initialCommand, customAgent: tern, customAgentResume: true });
    expect(resume('tern chat --resume')).not.toThrow();
    expect(resume('  tern   chat --resume ')).not.toThrow();
    // Anything after it, before it, or in place of it is refused.
    expect(resume('tern chat --resume --yolo')).toThrow(/session picker line/);
    expect(resume('tern chat --resume; rm x')).toThrow(/session picker line/);
    expect(resume('X=1 tern chat --resume')).toThrow(/session picker line/);
    expect(resume(`${MODEL_ENV_MARKER}m tern chat --resume`)).toThrow(/PTY_CREATE/);
    expect(resume('tern chat')).toThrow(/session picker line/);
    expect(resume('tern chat --continue')).toThrow(/session picker line/);
    // A line break would run a second command.
    expect(resume('tern\nchat --resume')).toThrow(/session picker line/);
    expect(resume('tern chat\r--resume')).toThrow(/session picker line/);
    // A resume never comes without the definition it was built from.
    expect(() => customAgentCreateRefusal({ initialCommand: 'tern chat --resume', customAgentResume: true })).toThrow(/without its definition/);
    // An ordinary launch keeps its own rule (flags and a prompt after the line).
    expect(() => customAgentCreateRefusal({ initialCommand: 'tern chat --resume --yolo', customAgent: tern })).not.toThrow();
  });

  it('refuses one hidden from the pickers, one with no picker, a changed picker, and a removed agent', async () => {
    writeFile([tern], ext);
    const { approvals } = make(true);
    await approvals.requestByStem('tern');
    const resume = () => customAgentCreateRefusal({ initialCommand: 'tern chat --resume', customAgent: tern, customAgentResume: true });
    writeFile([tern], { tern: { resume: { picker: '--resume' } } });
    expect(resume).toThrow(/PTY_CREATE/);
    writeFile([tern], { tern: { showInPickers: true } });
    expect(resume).toThrow(/PTY_CREATE/);
    // Its picker changed since it was allowed: not allowed until asked again.
    writeFile([tern], { tern: { showInPickers: true, resume: { picker: '--sessions' } } });
    expect(() => customAgentCreateRefusal({ initialCommand: 'tern chat --sessions', customAgent: tern, customAgentResume: true })).toThrow(/not been allowed/);
    writeFile([]);
    expect(resume).toThrow(/removed/);
  });

  it('an approval made before resumes existed still holds for an agent with no picker', () => {
    writeFile([tern]);
    // The record an earlier version sealed, from the approval text written out
    // here by hand: an agent with no picker must keep exactly this text.
    const before = '["custom-agent-approval/1","darwin","tern","chat","","","",["tern"],false,"",false]';
    const fingerprint = createHash('sha256').update(before).digest('hex');
    const crypto = fakeCrypto();
    fs.writeFileSync(
      path.join(dir, CUSTOM_AGENT_APPROVALS_FILE),
      crypto.encrypt(JSON.stringify({ version: 1, approved: { tern: fingerprint } })).toString('base64'),
    );
    const { approvals, ask } = make(true, crypto);
    expect(approvals.states()).toEqual({ tern: 'approved' });
    expect(customAgentLaunchCheck('tern', { line: 'tern chat' })).toMatchObject({ ok: true });
    expect(ask).not.toHaveBeenCalled();
  });
});

describe('the pane create path', () => {
  it('refuses a line or a unit that starts an agent not allowed, removed or changed, and types nothing', async () => {
    writeFile([tern]);
    const { approvals } = make(true);
    expect(() => customAgentCreateRefusal({ initialCommand: 'tern chat' })).toThrow(/PTY_CREATE: .*not been allowed/);
    expect(() => customAgentCreateRefusal({ exec: 'tern' })).toThrow(/PTY_CREATE/);
    expect(() => customAgentCreateRefusal({ initialCommand: 'FOO=1 tern chat' })).toThrow(/PTY_CREATE/);
    await approvals.requestByStem('tern');
    expect(() => customAgentCreateRefusal({ initialCommand: 'tern chat --model x' })).not.toThrow();
    // Never as a supervised unit, which the daemon restarts on its own.
    expect(() => customAgentCreateRefusal({ exec: 'tern chat' })).toThrow(/supervised unit/);
    // A relaunch or a restore after the definition changed.
    writeFile([{ ...tern, args: 'chat --yolo' }]);
    expect(() => customAgentCreateRefusal({ initialCommand: 'tern chat --yolo' })).toThrow(/PTY_CREATE/);
    // After it was deleted.
    writeFile([]);
    expect(() => customAgentCreateRefusal({ initialCommand: 'tern chat' })).toThrow(/removed/);
    // Registry agents and plain shells are untouched.
    expect(() => customAgentCreateRefusal({ initialCommand: 'claude --model opus' })).not.toThrow();
    expect(() => customAgentCreateRefusal(undefined)).not.toThrow();
  });

  it('passes the exact line a role binding builds for an allowed agent, on every platform', async () => {
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      // The loader validates for this machine: a Windows host keeps a drive path only.
      const agent = { name: 'Tern', command: platform === 'win32' || process.platform === 'win32' ? 'C:\\Tools\\tern.cmd' : '/opt/bin/tern', args: 'chat', modelFlag: '--model' };
      writeFile([agent]);
      const approvals = new CustomAgentApprovals({ dir, crypto: fakeCrypto(), ask: async () => true, platform });
      setCustomAgentApprovalsForTest(approvals);
      const line = applyRoleBinding(customAgentLaunchLine(agent), { agent: 'tern', model: 'm1' }, { spawnedProcess: true, customAgents: [agent] }).command;
      expect(line.startsWith(`${customAgentLaunchLine(agent)} `), `${platform}: ${line}`).toBe(true);
      expect(() => customAgentCreateRefusal({ initialCommand: line }), platform).toThrow(/PTY_CREATE/);
      await approvals.requestByStem('tern');
      expect(() => customAgentCreateRefusal({ initialCommand: line }), platform).not.toThrow();
    }
  });

  it('sees the agent behind a fan-out worker line\'s model-env marker', async () => {
    writeFile([tern]);
    const { approvals } = make(true);
    const line = `${MODEL_ENV_MARKER}tern chat "$(cat /tmp/p)"`;
    expect(launchLineStem(line)).toBe('tern');
    expect(() => customAgentCreateRefusal({ initialCommand: line })).toThrow(/PTY_CREATE/);
    await approvals.requestByStem('tern');
    expect(() => customAgentCreateRefusal({ initialCommand: line })).not.toThrow();
  });

  it('reads the launcher off the line the way a pane runs it', () => {
    expect(launchLineStem('tern chat')).toBe('tern');
    expect(launchLineStem('A=1 B=2 C:\\Tools\\Tern.CMD chat')).toBe('tern');
    expect(launchLineStem('"/opt/bin/tern"')).toBe('tern');
    expect(launchLineStem('   ')).toBeNull();
  });
});

describe('the file', () => {
  it('keeps extensions beside the list, where an older reader does not look, and a save keeps them', async () => {
    writeFile([tern], { tern: { titleSpinner: true, resume: { picker: '--resume' }, showInPickers: true }, ghost: { titleSpinner: true } });
    const report = loadCustomAgentsReport(dir);
    expect(report.agents.map((a) => a.name)).toEqual(['Tern']);
    expect(report.extensions).toEqual({ tern: { titleSpinner: true, resume: { picker: '--resume' }, showInPickers: true } });
    expect(await saveCustomAgents([{ ...tern, args: 'chat2' }], new Map(), dir)).toMatchObject({ ok: true });
    const saved = JSON.parse(fs.readFileSync(getCustomAgentsPath(dir), 'utf8'));
    expect(saved.extensions).toEqual({ tern: { titleSpinner: true, resume: { picker: '--resume' }, showInPickers: true } });
    // Each agent object carries only the fields every earlier reader knows.
    expect(Object.keys(saved.agents[0]).sort()).toEqual(['args', 'command', 'name']);
  });
});
