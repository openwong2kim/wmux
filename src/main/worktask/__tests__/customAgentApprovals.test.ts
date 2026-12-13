// The custom agent approval gate, against a throwaway wmux folder, a fake
// sealing key and a fake dialog: no native dialog opens and nothing touches
// the real ~/.wmux.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
    expect(ask.mock.calls[0][0]).toEqual({ name: 'Tern', line: 'tern chat', platform: 'darwin' });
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
      [{ ...tern, command: '/opt/bin/tern' }],
      [{ ...tern, modelFlag: '--model' }],
      [{ ...tern, unattendedFlags: '--auto' }],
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

  it('refuses a removed agent by its stem, allowed before or not, and never asks for it', async () => {
    writeFile([tern, { name: 'Gull', command: 'gull' }]);
    const { approvals, ask } = make(true);
    await approvals.requestByStem('tern');
    ask.mockClear();
    writeFile([]);
    expect(customAgentLaunchCheck('tern')).toMatchObject({ ok: false, reason: 'removed' });
    // Gull was listed (and never allowed) when wmux started: still a custom agent's stem.
    expect(customAgentLaunchCheck('gull')).toMatchObject({ ok: false, reason: 'removed' });
    expect(ask).not.toHaveBeenCalled();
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
    expect(customAgentLaunchCheck('tern', dir)).toMatchObject({ ok: false, reason: 'needs-approval' });
    expect(customAgentLaunchCheck('claude', dir)).toEqual({ ok: true });
  });
});

describe('the pane create path', () => {
  it('refuses a line or a unit that starts an agent not allowed, removed or changed, and types nothing', async () => {
    writeFile([tern]);
    const { approvals } = make(true);
    expect(() => customAgentCreateRefusal({ initialCommand: 'tern chat' })).toThrow(/PTY_CREATE: .*not been allowed/);
    expect(() => customAgentCreateRefusal({ exec: 'tern' })).toThrow(/PTY_CREATE/);
    expect(() => customAgentCreateRefusal({ initialCommand: 'FOO=1 /opt/bin/tern chat' })).toThrow(/PTY_CREATE/);
    await approvals.requestByStem('tern');
    expect(() => customAgentCreateRefusal({ initialCommand: 'tern chat --model x' })).not.toThrow();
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
