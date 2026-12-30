import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// recoverSessions has no seam to run it from a test, so this pins that each of
// its cleanups asks keptShellPids (paneHandover.os.test.ts) before it stops a shell.
const daemon = readFileSync(join(__dirname, '..', 'index.ts'), 'utf8').replace(/\r\n/g, '\n');
const recovery = daemon.slice(daemon.indexOf('async function recoverSessions('));
const between = (from: string, to: string): string => {
  const at = recovery.indexOf(from);
  expect(at, from).toBeGreaterThan(-1);
  return recovery.slice(at, recovery.indexOf(to, at));
};

describe('the shell of a pane taken from the last daemon', () => {
  it('is known before anything is stopped, without the panes that are not taken', () => {
    const at = recovery.indexOf('const keptPids = keptShellPids(left, state.sessions);');
    expect(at).toBeGreaterThan(recovery.indexOf('return lost ? undefined : taken.of(s);'));
    expect(at).toBeLessThan(recovery.indexOf('reapIfIdentityConfirmed('));
  });
  it.each([
    ['leftover shells', 'startLeftoverShellReaps(', 'limit: 6', '!keptPids.has(s.pid)'],
    ['WSL', 'const reapWslSurvivor = async', 'await reapIfIdentityConfirmed', 'if (keptPids.has(session.pid)) return;'],
    ['tombstones', "if (session.state === 'dead') {", 'await reapIfIdentityConfirmed', '!keptPids.has(session.pid)'],
    ['scheduled runs', 'if (automationRunPtyIds.has(session.id)) {', 'await reapIfIdentityConfirmed', '!keptPids.has(session.pid)'],
  ])('is not stopped by the cleanup of %s', (_what, from, to, guard) => {
    expect(between(from, to)).toContain(guard);
  });
});

// The daemon's start has no such seam either (ProcessMonitor.reuse.test.ts has the rest).
it('no liveness sweep tells the death of a shell whose pane is left', () => {
  expect(daemon).toContain('processMonitor.holdBack((id) => (sessionManager.getSession(id)?.ptyProcess as TerminalPty | undefined)?.handover?.isLeft() ?? false);');
});
