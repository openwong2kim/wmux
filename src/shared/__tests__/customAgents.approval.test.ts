// @wmux-lane unit
// "win32" here is only a platform argument to pure validators: no file, process or shell is touched.
// What a custom agent may be made of, now that its launch is gated by an
// approval: nothing in it can carry a control byte into the pane, its line
// is the same bytes on every pane shell, the fields added later live outside
// the agent object, and custom agents never become registry slugs.
import { describe, expect, it } from 'vitest';
import {
  customAgentApprovalText,
  customAgentLaunchLine,
  customAgentStem,
  normalizeCustomAgent,
  normalizeCustomAgentExtension,
  normalizeCustomAgentExtensions,
  normalizeCustomAgentsReport,
  mergeCustomAgentPickers,
} from '../customAgents';
import { AGENT_IDENTITIES, AGENT_SLUG_SET, agentRow, isAgentSlug } from '../agentIdentity';

const CONTROLS = ['\x15', '\x03', '\x1b', '\x1b[201~', '\r', '\n', '\x00', '\x7f'];

describe('a custom agent carries no control bytes', () => {
  it('refuses each control byte in the command, the arguments and every flag', () => {
    for (const c of CONTROLS) {
      for (const field of ['command', 'args', 'promptFlag', 'modelFlag', 'unattendedFlags'] as const) {
        const base: Record<string, string> = { name: 'Tern', command: 'tern' };
        base[field] = field === 'command' ? `tern${c}x` : field === 'args' ? `chat${c}x` : `--x${c}y`;
        expect(normalizeCustomAgent(base).ok, `${JSON.stringify(c)} in ${field}`).toBe(false);
      }
      expect(normalizeCustomAgentExtension({ resume: { picker: `--resume${c}` } }, 'Tern').ok, JSON.stringify(c)).toBe(false);
    }
  });

  it('types the same bytes on every pane shell: the words as given, one space apart', () => {
    for (const platform of ['darwin', 'linux', 'win32']) {
      const r = normalizeCustomAgent({ name: 'Tern', command: platform === 'win32' ? 'C:\\Tools\\tern.cmd' : '/opt/bin/tern', args: 'chat  --fast' }, { platform });
      expect(r.ok, platform).toBe(true);
      if (!r.ok) continue;
      const line = customAgentLaunchLine(r.agent);
      expect(line).toBe(platform === 'win32' ? 'C:\\Tools\\tern.cmd chat --fast' : '/opt/bin/tern chat --fast');
      // Printable ASCII only: nothing a shell reads as more than the words.
      expect(/^[\x21-\x7e ]+$/.test(line)).toBe(true);
    }
  });
});

describe('paths', () => {
  it('refuses a Windows path with a space', () => {
    expect(normalizeCustomAgent({ name: 'Tern', command: 'C:\\Program Files\\Tern\\tern.exe' }, { platform: 'win32' })).toMatchObject({ ok: false, code: 'command-invalid' });
  });

  it('a .cmd shim is known by its stem', () => {
    const r = normalizeCustomAgent({ name: 'Tern', command: 'C:\\Users\\me\\AppData\\Roaming\\npm\\tern.cmd' }, { platform: 'win32' });
    expect(r.ok && customAgentStem(r.agent)).toBe('tern');
  });

  it('on Windows, a POSIX path is refused and its drive asked for (WSL panes are not covered here)', () => {
    expect(normalizeCustomAgent({ name: 'Tern', command: '/usr/local/bin/tern' }, { platform: 'win32' })).toMatchObject({ ok: false, code: 'command-posix-path' });
  });
});

describe('extensions', () => {
  it('takes titleSpinner, a session picker and showInPickers, and nothing else', () => {
    expect(normalizeCustomAgentExtension({ titleSpinner: true, resume: { picker: '--resume' }, showInPickers: true }, 'Tern'))
      .toEqual({ ok: true, extension: { titleSpinner: true, resume: { picker: '--resume' }, showInPickers: true } });
    expect(normalizeCustomAgentExtension({ resume: { picker: '--resume', exact: '--session {id}' } }, 'Tern').ok).toBe(false);
    expect(normalizeCustomAgentExtension({ hooks: 'copilot' }, 'Tern')).toMatchObject({ ok: false, code: 'unknown-field' });
    expect(normalizeCustomAgentExtension({ titleSpinner: 'yes' }, 'Tern').ok).toBe(false);
    expect(normalizeCustomAgentExtension({ resume: { picker: '--resume; rm -rf x' } }, 'Tern').ok).toBe(false);
  });

  it('a field inside the agent object is still refused, as every earlier reader refuses it', () => {
    expect(normalizeCustomAgent({ name: 'Tern', command: 'tern', titleSpinner: true })).toMatchObject({ ok: false, code: 'unknown-field' });
    // The list loads the same with or without extensions beside it.
    expect(normalizeCustomAgentsReport([{ name: 'Tern', command: 'tern' }]).agents).toHaveLength(1);
  });

  it('keeps only the extensions of listed agents, by their stem', () => {
    const agents = [{ name: 'Tern', command: '/opt/bin/Tern' }];
    expect(normalizeCustomAgentExtensions({ tern: { titleSpinner: true }, gull: { titleSpinner: true }, Tern: { showInPickers: true } }, agents))
      .toEqual({ tern: { titleSpinner: true } });
  });

  it('an approval covers every field that decides the launch, and the platform', () => {
    const base = { name: 'Tern', command: 'tern' };
    const text = customAgentApprovalText(base, undefined, 'darwin');
    expect(customAgentApprovalText({ ...base, name: 'Renamed' }, undefined, 'darwin')).toBe(text);
    for (const [agent, ext, platform] of [
      [{ ...base, args: 'x' }, undefined, 'darwin'],
      [{ ...base, promptFlag: '-p' }, undefined, 'darwin'],
      [base, { titleSpinner: true as const }, 'darwin'],
      [base, { resume: { picker: '--resume' } }, 'darwin'],
      [base, { showInPickers: true as const }, 'darwin'],
      [base, undefined, 'linux'],
    ] as const) {
      expect(customAgentApprovalText(agent, ext, platform)).not.toBe(text);
    }
  });
});

describe('custom agents never become registry slugs', () => {
  it('the slug set is the registry', () => {
    expect(AGENT_SLUG_SET.size).toBe(AGENT_IDENTITIES.length);
    expect(isAgentSlug('tern')).toBe(false);
    // What remote spawn, the phone's spawn and a restore record look an agent
    // up by: a custom agent's stem finds no row, so each refuses it.
    expect(agentRow('tern')).toBeUndefined();
  });
});

describe('picker entries', () => {
  it('keeps an entry shown before and gone now, as removed (or unreadable)', () => {
    const before = [{ stem: 'tern', name: 'Tern', state: 'ready' as const }, { stem: 'kite', name: 'Kite', state: 'ask' as const }];
    expect(mergeCustomAgentPickers(before, [{ stem: 'tern', name: 'Tern', state: 'ask' }])).toEqual([
      { stem: 'tern', name: 'Tern', state: 'ask' },
      { stem: 'kite', name: 'Kite', state: 'removed' },
    ]);
    expect(mergeCustomAgentPickers(before, [], true).map((e) => e.state)).toEqual(['unreadable', 'unreadable']);
  });
});
