// Hermes's readiness answer as the bot profile reads it, and the one fix the
// profile offers for each reason.
import { describe, expect, it } from 'vitest';
import { HERMES_MCP_FIX_COMMAND } from '../../../../shared/hermesEngine';
import { hermesReadinessView, myHermesReadinessView, readHermesReadiness } from '../botsHermes';

describe('readHermesReadiness', () => {
  it('reads anything unreadable as unknown, and an unknown reason as unknown', () => {
    expect(readHermesReadiness(null)).toEqual({ ready: false, reason: 'unknown' });
    expect(readHermesReadiness('ready')).toEqual({ ready: false, reason: 'unknown' });
    expect(readHermesReadiness({ ready: 'yes' })).toEqual({ ready: false, reason: 'unknown' });
    expect(readHermesReadiness({ ready: false, reason: 'on-fire' })).toEqual({ ready: false, reason: 'unknown' });
  });

  it('says when the optional packages are still being added or failed', () => {
    expect(readHermesReadiness({ ready: true, version: '1.0.8', optional: 'failed' })).toEqual({ ready: true, version: '1.0.8', optional: 'failed' });
    expect(readHermesReadiness({ ready: false, reason: 'not-set-up', optional: 'building' })).toEqual({ ready: false, reason: 'not-set-up', optional: 'building' });
    expect(readHermesReadiness({ ready: true, optional: 'x' })).toEqual({ ready: true });
  });

  it('keeps a known reason, and trims and caps the version and message', () => {
    expect(readHermesReadiness({ ready: true, version: ' 0.22.5 \n', message: 'ignored' })).toEqual({ ready: true, version: '0.22.5' });
    const r = readHermesReadiness({ ready: false, reason: 'unknown', version: `  ${'9'.repeat(80)}`, message: `  ${'x'.repeat(400)}  ` });
    expect(r.version).toHaveLength(40);
    expect(r.message).toHaveLength(300);
    expect(readHermesReadiness({ ready: false, reason: 'outdated', version: '0.21.0', message: '   ' })).toEqual({ ready: false, reason: 'outdated', version: '0.21.0' });
  });
});

describe('hermesReadinessView', () => {
  it('maps each reason to its line and its one fix', () => {
    const fixes = (['not-installed', 'outdated', 'unsupported', 'not-set-up', 'mcp-missing', 'config-mismatch', 'unknown'] as const)
      .map((reason) => [reason, hermesReadinessView({ ready: false, reason }).fix]);
    expect(Object.fromEntries(fixes)).toEqual({
      'not-installed': 'install', outdated: 'recheck', unsupported: 'recheck', 'not-set-up': 'setup',
      'mcp-missing': 'recheck', 'config-mismatch': 'recheck', unknown: 'recheck',
    });
    expect(hermesReadinessView({ ready: false, reason: 'mcp-missing' }).command).toBe(HERMES_MCP_FIX_COMMAND);
    expect(hermesReadinessView({ ready: false, reason: 'unsupported', version: '1.1.0' }).vars).toEqual({ version: '1.1.0', tested: '0.22.x, 1.0.x' });
    expect(hermesReadinessView({ ready: false, reason: 'outdated', version: '0.23.1' }).vars).toEqual({ version: '0.23.1', min: '1.0.6' });
    expect(hermesReadinessView({ ready: false, reason: 'outdated', version: '0.21.0' }).vars).toEqual({ version: '0.21.0', min: '0.22.5' });
    // Only an unknown answer carries its raw detail.
    expect(hermesReadinessView({ ready: false, reason: 'unknown', message: 'spawn EACCES' }).detail).toBe('spawn EACCES');
    expect(hermesReadinessView({ ready: false, reason: 'config-mismatch', message: 'x' }).detail).toBeUndefined();
  });

  it('a ready answer names the version when known and keeps the setup, where the sign-in changes', () => {
    expect(hermesReadinessView({ ready: true, version: '0.22.6' })).toEqual({ key: 'botsPage.hermes.ready', vars: { version: '0.22.6' }, fix: 'setup' });
    expect(hermesReadinessView({ ready: true })).toEqual({ key: 'botsPage.hermes.readyNoVersion', vars: {}, fix: 'setup' });
  });

  it('an install wmux cannot use shows main\'s command; preparing says where and offers nothing to press', () => {
    const read = (raw: unknown) => hermesReadinessView(readHermesReadiness(raw));
    expect(read({ ready: false, reason: 'main-branch', command: 'hermes update --set-channel stable' })).toEqual({ key: 'botsPage.hermes.mainBranch', vars: {}, fix: 'recheck', command: 'hermes update --set-channel stable' });
    expect(read({ ready: false, reason: 'mcp-missing', command: "HERMES_HOME='/r' hermes pm install --extra mcp" }).command).toContain('/r');
    const long = `HERMES_HOME='/${'d'.repeat(900)}' hermes pm install --extra mcp`;
    expect(read({ ready: false, reason: 'mcp-missing', command: long }).command).toBe(long);
    expect(read({ ready: false, reason: 'preparing', place: '/data/hermes' })).toEqual({ key: 'botsPage.hermes.preparing', vars: { place: '/data/hermes' } });
  });
});

describe('myHermesReadinessView', () => {
  it('names the config file of the profile that has the wmux MCP server', () => {
    expect(myHermesReadinessView({ ready: false, reason: 'wmux-mcp', notices: [] })).toEqual({ key: 'botsPage.myHermes.wmuxMcp', vars: { file: '~/.hermes/config.yaml' } });
    expect(myHermesReadinessView({ ready: false, reason: 'wmux-mcp', notices: [] }, 'coder').vars).toEqual({ file: '~/.hermes/profiles/coder/config.yaml' });
  });

  it('says what to run for an install without a release, and whose gateway connects to a messenger', () => {
    expect(myHermesReadinessView({ ready: false, reason: 'no-release', notices: [] })).toEqual({ key: 'botsPage.hermes.noRelease', vars: {}, command: 'hermes update' });
    expect(myHermesReadinessView({ ready: false, reason: 'shared-messengers', platforms: ['telegram'], notices: [] }, 'coder')).toEqual({ key: 'botsPage.myHermes.sharedMessengers', vars: { platforms: 'telegram' } });
  });
});
