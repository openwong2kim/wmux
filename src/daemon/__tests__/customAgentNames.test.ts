import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CustomAgentNames } from '../customAgentNames';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-custom-agent-names-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

// The loader validates for the machine it runs on, and Windows refuses a path
// starting with '/' ('command-posix-path'). A drive path is accepted on every
// platform and names the same process, so the test reads the same everywhere.
const TERN_COMMAND = 'C:\\tern\\bin\\tern.exe';

const write = (agents: unknown) => fs.writeFileSync(path.join(dir, 'custom-agents.json'), JSON.stringify({ agents }), 'utf8');

describe('CustomAgentNames', () => {
  it('maps each process name to its agent, re-reads a changed file, and keeps nothing it refuses', () => {
    let now = 0;
    const names = new CustomAgentNames(dir, () => now);
    const later = () => { now += 2_000; };
    expect(names.names().size).toBe(0);
    // Made-up CLIs. The second entry names a registry agent and is refused.
    write([{ name: 'Tern', command: TERN_COMMAND }, { name: 'Mine', command: 'claude' }]);
    // One read answers for a moment: a labelled pane asks on every event.
    expect(names.names().size).toBe(0);
    later();
    expect([...names.names()]).toEqual([['tern', 'Tern']]);
    write([{ name: 'Gull', command: 'gull', processNames: ['gull', 'Gull-Daemon.exe'] }]);
    later();
    expect([...names.names()]).toEqual([['gull', 'Gull'], ['gull-daemon', 'Gull']]);
    // Named like a registry agent: kept by the loader, never a label.
    write([{ name: 'Amp', command: 'amp-work' }, { name: 'Gull', command: 'gull' }]);
    later();
    expect([...names.names()]).toEqual([['gull', 'Gull']]);
    // An oversized file is unreadable, not parsed.
    fs.writeFileSync(path.join(dir, 'custom-agents.json'), JSON.stringify({ agents: [{ name: 'Gull', command: 'gull' }], pad: 'x'.repeat(300 * 1024) }), 'utf8');
    later();
    expect(names.names().size).toBe(0);
    fs.writeFileSync(path.join(dir, 'custom-agents.json'), '{ nope', 'utf8');
    later();
    expect(names.names().size).toBe(0);
  });

  it('carries the title spinner flag from the file\'s extensions, by stem', () => {
    let now = 0;
    const names = new CustomAgentNames(dir, () => now);
    fs.writeFileSync(path.join(dir, 'custom-agents.json'), JSON.stringify({
      agents: [{ name: 'Tern', command: TERN_COMMAND, processNames: ['tern', 'tern-core'] }, { name: 'Gull', command: 'gull' }],
      extensions: { tern: { titleSpinner: true }, gull: { showInPickers: true }, ghost: { titleSpinner: true } },
    }), 'utf8');
    expect([...names.specs()]).toEqual([
      ['tern', { name: 'Tern', titleSpinner: true, stem: 'tern' }],
      ['tern-core', { name: 'Tern', titleSpinner: true, stem: 'tern' }],
      ['gull', { name: 'Gull', titleSpinner: false, stem: 'gull' }],
    ]);
    // An older file with no extensions: no spinner, the labels as before.
    write([{ name: 'Tern', command: TERN_COMMAND }]);
    now += 2_000;
    expect([...names.specs()]).toEqual([['tern', { name: 'Tern', titleSpinner: false, stem: 'tern' }]]);
    expect([...names.names()]).toEqual([['tern', 'Tern']]);
  });
});

