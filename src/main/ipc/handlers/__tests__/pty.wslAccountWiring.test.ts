/**
 * #3418 — how both create paths mark a WSL pane's account variables and refuse
 * a re-sign-in tab they cannot honour, pinned structurally (house pattern:
 * daemon/__tests__/heldUserShellWiring.test.ts). The handler registers inside
 * registerPtyHandlers with the whole main process behind it; the decisions it
 * calls are behaviour-tested in account/__tests__/wslAccountSpawn.test.ts and
 * shared/__tests__/wslAccountMark.test.ts.
 */
import { describe, it, expect } from 'vitest';
import * as path from 'node:path';
import { readSourceText } from '../../../../test-utils/sourceText';

const handler = readSourceText(path.join(__dirname, '..', 'pty.handler.ts'));
const manager = readSourceText(path.join(__dirname, '..', '..', '..', 'pty', 'PTYManager.ts'));
const after = (source: string, from: string, start = 0): number => {
  const at = source.indexOf(from, start);
  expect(at, `${from} not found`).toBeGreaterThanOrEqual(0);
  return at;
};

describe('daemon-mode create', () => {
  const overrideAt = after(handler, 'const accountOverride = closingLeases(() => createAccountOverride(');
  const refuseAt = after(handler, 'const accountRefusal = wslAccountTabRefusal(shell, options);', overrideAt);
  const recordAt = after(handler, 'recordFanoutTaskPane(options, sessionId);', overrideAt);
  const markAt = after(handler, 'setWslAccountKeys(resolvedEnv, [...accountSourcedKeys(resolvedEnv, accountEnv), ...paneKeys]);', overrideAt);
  const mark = handler.slice(after(handler, 'if (isWslShell(shell)) {', recordAt), markAt);

  it('refuses an unhonoured re-sign-in tab before anything about the session is recorded', () => {
    expect(refuseAt).toBeLessThan(recordAt);
    expect(handler.slice(refuseAt, refuseAt + 200)).toContain('if (accountRefusal) throw failCreate(accountRefusal);');
  });

  it('marks, for a WSL shell only, the binding\'s keys plus the named or rotated account and the tab\'s', () => {
    expect(markAt).toBeGreaterThan(recordAt);
    expect(mark).toMatch(/paneAccountKeys\(resolvedEnv, \{\s+override: accountOverride, requested: options\?\.wslAccountHomeKey, supplied: options\?\.env,/);
    expect(mark).toContain('accounts: () => getAccountStore().listAccounts(),');
    // The backstop: the env the pane actually gets must still name the tab's account.
    expect(mark).toMatch(/requestedAccountRefusal\(options\?\.wslAccountHomeKey, paneKeys\);\s+\/\/[^\n]*\n?\s*if \(refusal\) throw failCreate\(refusal\);|if \(refusal\) throw failCreate\(refusal\);/);
  });
});

describe('local-mode create', () => {
  const localAt = after(handler, 'const { initialCommand, cols, rows, workspaceId, surfaceId, env, spawnKind, wslAccountLoginEnvKey, wslAccountHomeKey, ignoreAccountBinding, accountId } = options ?? {};');

  it('refuses the same tabs, and hands a quota switch\'s account to PTYManager', () => {
    expect(after(handler, 'const accountRefusal = wslAccountTabRefusal(shell, options);', after(handler, 'ipcMain.handle(IPC.PTY_CREATE'))).toBeLessThan(localAt);
    expect(handler.slice(localAt)).toMatch(/ptyManager\.createAsync\(\{[^\n]*\.\.\.\(typeof accountId === 'string' \? \{ accountId \} : \{\}\)/);
  });

  it('PTYManager marks that account and refuses an unhonoured tab', () => {
    expect(manager).toContain("const override = options?.accountId ? getAccountStore().getAccount(options.accountId) : undefined;");
    expect(manager).toMatch(/paneAccountKeys\(env, \{\s+override, requested: options\?\.wslAccountHomeKey, supplied: options\?\.env,/);
    expect(manager).toContain('if (refusal) throw new Error(refusal);');
    expect(manager).toContain('setWslAccountKeys(env, [...accountSourcedKeys(env, accountEnv), ...paneKeys]);');
  });
});

// #3549: a WSL re-sign-in tab that names a Linux user runs as that user. The
// decision is behaviour-tested in account/__tests__/wslAccountSpawn.test.ts.
describe('a WSL re-sign-in tab as the reported Linux user', () => {
  it('checks the user against the homes and the live WSL panes, and refuses before anything is recorded', () => {
    const decideAt = after(handler, 'const signIn = signInUser');
    expect(handler.slice(decideAt, decideAt + 600)).toMatch(/wslSignInTarget\(\{ user: options\?\.wslUser, distro: options\?\.wslDistro, homeKey: options\?\.wslAccountHomeKey \}/);
    expect(handler.slice(decideAt, decideAt + 600)).toContain('getWslAccountState().statuses()');
    expect(handler).toMatch(/recoverySessions = \(recoveryId \|\| wslFromId \|\| signInUser\) && isWslShell\(shell\)/);
    const refuseAt = after(handler, "if (signIn && 'refusal' in signIn) throw failCreate(signIn.refusal);", decideAt);
    expect(refuseAt).toBeLessThan(after(handler, 'recordFanoutTaskPane(options, sessionId);'));
  });

  it('spawns the daemon session as that target and never records it as a plain pane\'s start place', () => {
    expect(handler).toContain('const knownTarget = wslFromTarget ?? signInTarget ?? ');
    expect(handler).toContain('wslTarget: wslFromTarget ?? signInTarget ?? trustedRecovery?.wslTarget ?? poolTarget ?? switchTarget,');
    expect(handler).toContain('if (isWslShell(shell) && !wslFromTarget && !signInTarget && !trustedRecovery && !poolTarget && !switchTarget && validWslTarget(createdTarget)) {');
  });

  it('is refused in local mode, which cannot run a WSL pane as a named user', () => {
    const localAt = after(handler, 'if (options?.wslFrom !== undefined) throw new Error(WSL_FROM_NO_DAEMON);');
    expect(handler.slice(localAt, localAt + 300)).toContain('if (isWslShell(shell) && options?.wslUser !== undefined) throw new Error(WSL_USER_NO_DAEMON);');
  });
});

// #3550: Settings › Accounts reads the live WSL homes itself after an app-only restart.
describe('Settings › Accounts WSL status', () => {
  const index = readSourceText(path.join(__dirname, '..', '..', '..', 'index.ts'));
  it('learns the live homes once per run before it lists them', () => {
    expect(index).toMatch(/ipcMain\.handle\(IPC\.ACCOUNT_WSL_STATUS, async \(\) => \{\s+await learnLiveWslHomes\(\);\s+return getWslAccountState\(\)\.statuses\(\);/);
  });
});
