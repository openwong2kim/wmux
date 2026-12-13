// @wmux-lane unit — 'win32' here is a platform value handed to the launch-line builder; nothing runs on Windows.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SEAT_BRIEF_KEEP_MS, seatLaunches } from '../seatLaunch';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-seat-launch-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const req = (over: Record<string, unknown> = {}) => ({
  workspaceId: 'ws-1',
  company: 'checkout',
  mission: 'Ship refunds',
  ceo: 0,
  tellSeats: true,
  seats: [
    { label: 'researcher', owns: 'Research', agent: 'claude' },
    { label: 'reviewer', owns: 'Reviews', agent: 'codex' },
    { label: 'notes', owns: '' },
  ],
  ...over,
});

describe('seatLaunches', () => {
  it('names each seat free of the labels panes carry, and starts each agent with its brief', async () => {
    const res = await seatLaunches(req(), { dir, platform: 'darwin', takenLabels: () => ['Researcher'], env: {} });
    const brief = (n: number) => path.join(dir, 'company-briefs', 'ws-1', `seat-${n}.md`);
    expect(res).toEqual({
      ok: true,
      labels: ['researcher-2', 'reviewer', 'notes'],
      commands: [`claude "$(cat '${brief(1)}')"`, `codex "$(cat '${brief(2)}')"`, null],
      cwds: [null, null, null],
      launchEnvs: [{ CLAUDE_CODE_SANDBOXED: '1', DISABLE_AUTOUPDATER: '1' }, { DISABLE_AUTOUPDATER: '1' }, null],
    });
    // The briefs name the seats as they were made.
    expect(fs.readFileSync(brief(1), 'utf8')).toContain('You are #researcher-2, the CEO of the company "checkout"');
    expect(fs.readFileSync(brief(2), 'utf8')).toContain('Your CEO is #researcher-2.');
  });

  it('starts each Claude seat past the first-run screens as a hired seat is, unless that is turned off', async () => {
    const told = await seatLaunches(req(), { dir, takenLabels: () => [], env: {} });
    expect(told.ok && told.launchEnvs).toEqual([{ CLAUDE_CODE_SANDBOXED: '1', DISABLE_AUTOUPDATER: '1' }, { DISABLE_AUTOUPDATER: '1' }, null]);
    const bare = await seatLaunches(req({ workspaceId: 'ws-2', tellSeats: false }), { dir, takenLabels: () => [], env: {} });
    expect(bare.ok && bare.launchEnvs).toEqual([{ CLAUDE_CODE_SANDBOXED: '1', DISABLE_AUTOUPDATER: '1' }, { DISABLE_AUTOUPDATER: '1' }, null]);
    const off = await seatLaunches(req({ workspaceId: 'ws-3' }), { dir, takenLabels: () => [], env: { WMUX_AGENT_FIRST_RUN: 'off' } });
    // The updater stays off with the first-run handling off; a seat with no agent (a shell) gets nothing.
    expect(off.ok && off.launchEnvs).toEqual([{ DISABLE_AUTOUPDATER: '1' }, { DISABLE_AUTOUPDATER: '1' }, null]);
    // The user's own value is kept: wmux adds nothing over it.
    const own = await seatLaunches(req({ workspaceId: 'ws-4' }), { dir, takenLabels: () => [], env: { DISABLE_AUTOUPDATER: '0' } });
    expect(own.ok && own.launchEnvs).toEqual([{ CLAUDE_CODE_SANDBOXED: '1' }, null, null]);
  });

  it('starts the bare agent when the seats are not told, and writes the PowerShell form on Windows', async () => {
    expect(await seatLaunches(req({ tellSeats: false }), { dir, takenLabels: () => [] })).toMatchObject({ commands: ['claude', 'codex', null] });
    const win = await seatLaunches(req(), { dir, platform: 'win32', takenLabels: () => [] });
    expect(win.ok && win.commands[0]).toMatch(/^claude "\$\(Get-Content -Raw -Encoding UTF8 -LiteralPath '.*seat-1\.md'/);
  });

  it('writes nothing for seats a company cannot have, or a bad request', async () => {
    const none = { dir, takenLabels: () => [] };
    expect((await seatLaunches(req({ seats: [{ label: '../../x', owns: '', agent: 'claude' }, { label: 'a b', owns: '' }] }), none)).ok).toBe(false);
    expect((await seatLaunches(req({ seats: [{ label: 'ok', owns: '', agent: 'rm -rf' }] }), none)).ok).toBe(false);
    expect((await seatLaunches(req({ workspaceId: '../x' }), none)).ok).toBe(false);
    expect((await seatLaunches(req({ workspaceId: '.' }), none)).ok).toBe(false);
    expect((await seatLaunches(req({ workspaceId: '..' }), none)).ok).toBe(false);
    expect((await seatLaunches(req({ ceo: 7 }), none)).ok).toBe(false);
    expect((await seatLaunches(req({ folder: 'relative/path' }), none)).ok).toBe(false);
    expect(fs.existsSync(path.join(dir, 'company-briefs'))).toBe(false);
  });

  it('refuses a seat on a custom agent: a company launches registry agents only', async () => {
    const r = await seatLaunches(req({ seats: [{ label: 'birds', owns: '', agent: 'tern' }] }), { dir, takenLabels: () => [] });
    expect(r).toMatchObject({ ok: false, error: 'unknown agent tern' });
    expect(fs.existsSync(path.join(dir, 'company-briefs'))).toBe(false);
  });

  it('refuses a workspace id that already has briefs, and leaves them as they are', async () => {
    const theirs = path.join(dir, 'company-briefs', 'ws-1');
    fs.mkdirSync(theirs, { recursive: true });
    fs.writeFileSync(path.join(theirs, 'seat-1.md'), 'theirs');
    expect(await seatLaunches(req(), { dir, takenLabels: () => [] })).toMatchObject({ ok: false });
    expect(fs.readFileSync(path.join(theirs, 'seat-1.md'), 'utf8')).toBe('theirs');
  });

  it('removes brief folders older than a week when the next company is made', async () => {
    const old = path.join(dir, 'company-briefs', 'ws-old');
    fs.mkdirSync(old, { recursive: true });
    fs.writeFileSync(path.join(old, 'seat-1.md'), 'x');
    const now = Date.now() + SEAT_BRIEF_KEEP_MS + 60_000;
    expect((await seatLaunches(req(), { dir, platform: 'darwin', takenLabels: () => [], now: () => now })).ok).toBe(true);
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(path.join(dir, 'company-briefs', 'ws-1', 'seat-1.md'))).toBe(true);
  });
});
