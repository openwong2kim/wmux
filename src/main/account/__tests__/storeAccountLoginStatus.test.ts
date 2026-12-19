// The login-status reads stay in main: the daemon never reaches the module
// that reads credential files and the keychain, and only the account handler
// calls it, after its read guard.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ACCOUNT_STORE_ENV_KEY, ACCOUNT_STORE_ENV_KEY_LIST } from '../../../shared/accountEnvKeys';
import { ACCOUNT_STORE_VENDORS, agentRow } from '../../../shared/agentIdentity';

const SRC = path.resolve(__dirname, '..', '..', '..');
const rel = (file: string) => path.relative(SRC, file).split(path.sep).join('/');

/** Every source file a module reaches through value imports (static, dynamic, require); type-only imports are left out. */
function valueImportClosure(entry: string): Set<string> {
  const seen = new Set<string>();
  const queue = [entry];
  const specifier = /(?:^|[\n;])\s*(?:import|export)\s+(?!type\b)(?:[^'";]*?\sfrom\s+)?['"](\.[^'"]+)['"]|\bimport\(\s*['"](\.[^'"]+)['"]\s*\)|\brequire\(\s*['"](\.[^'"]+)['"]\s*\)/g;
  while (queue.length) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    const source = fs.readFileSync(file, 'utf8');
    for (const m of source.matchAll(specifier)) {
      const spec = m[1] ?? m[2] ?? m[3];
      const base = path.resolve(path.dirname(file), spec);
      const hit = [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]
        .find((candidate) => /\.tsx?$/.test(candidate) && fs.existsSync(candidate) && fs.statSync(candidate).isFile());
      if (hit) queue.push(hit);
    }
  }
  return new Set([...seen].map(rel));
}

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === '__tests__' || e.name === 'node_modules' ? [] : sourceFiles(full);
    return /\.tsx?$/.test(e.name) ? [full] : [];
  });
}

describe('storeAccountLoginStatus stays in main', () => {
  it('the daemon bundle\'s entry never reaches it, nor the keychain and credential-file reader', () => {
    const daemon = valueImportClosure(path.join(SRC, 'daemon', 'index.ts'));
    // The walk does reach the account store and its pure provider facts.
    expect(daemon.has('main/account/accountStore.ts')).toBe(true);
    expect(daemon.has('main/account/storeAccountProviders.ts')).toBe(true);
    expect(daemon.has('main/account/storeAccountLoginStatus.ts')).toBe(false);
    expect(daemon.has('main/claude/claudeCredential.ts')).toBe(false);
  });

  it('the launch-accounts seam stays in main: the daemon entry reaches neither its table nor agy\'s row', () => {
    const daemon = valueImportClosure(path.join(SRC, 'daemon', 'index.ts'));
    expect(daemon.has('main/account/launchAccounts.ts')).toBe(false);
    expect(daemon.has('main/account/agyLaunchAccounts.ts')).toBe(false);
    // The pure provider facts the daemon bundles never import the seam either.
    const providers = valueImportClosure(path.join(SRC, 'main', 'account', 'storeAccountProviders.ts'));
    expect([...providers].filter((f) => /launchAccounts|agyLaunchAccounts/.test(f))).toEqual([]);
  });

  it('storeAccountProviders stays pure: it imports no file, keychain or credential reader', () => {
    const providers = valueImportClosure(path.join(SRC, 'main', 'account', 'storeAccountProviders.ts'));
    expect([...providers].filter((f) => /claudeCredential|storeAccountLoginStatus/.test(f))).toEqual([]);
  });

  it('only the account handler calls a vendor\'s credentialStatus, and its IPC read checks the vendor and the dir first', () => {
    // The renderer's `api.credentialStatus(...)` is the IPC request, not a vendor read.
    const callers = sourceFiles(SRC).filter((f) => /STORE_ACCOUNT_LOGIN_STATUS\b[^;]*\.credentialStatus\(/.test(fs.readFileSync(f, 'utf8')));
    expect(callers.map(rel)).toEqual(['main/ipc/handlers/account.handler.ts']);
    const importers = sourceFiles(SRC).filter((f) => fs.readFileSync(f, 'utf8').includes('/storeAccountLoginStatus\''));
    expect(importers.map(rel)).toEqual(['main/ipc/handlers/account.handler.ts']);
    const handler = fs.readFileSync(path.join(SRC, 'main', 'ipc', 'handlers', 'account.handler.ts'), 'utf8');
    const ipc = handler.slice(handler.indexOf('ipcMain.handle(IPC.ACCOUNT_CREDENTIAL_STATUS'));
    const body = ipc.slice(0, ipc.indexOf('}));'));
    const vendor = body.indexOf('isVendor(args?.vendor)');
    const dir = body.indexOf('assertReadableAccountDir(');
    const read = body.indexOf('.credentialStatus(dir)');
    expect(vendor).toBeGreaterThan(-1);
    expect(dir).toBeGreaterThan(vendor);
    expect(read).toBeGreaterThan(dir);
  });
});

describe('storeAccountQuota stays in main', () => {
  it('the daemon bundle\'s entry never reaches it, nor the usage request or the Codex session reader', () => {
    const daemon = valueImportClosure(path.join(SRC, 'daemon', 'index.ts'));
    for (const file of [
      'main/account/storeAccountQuota.ts', 'main/account/AccountRotationService.ts', 'main/account/AccountUsageService.ts',
      'main/claude/UsageApi.ts', 'main/quota/codexRollout.ts',
    ]) expect(daemon.has(file), file).toBe(false);
  });

  it('storeAccountProviders stays pure: it reaches no quota reader', () => {
    const providers = valueImportClosure(path.join(SRC, 'main', 'account', 'storeAccountProviders.ts'));
    expect([...providers].filter((f) => /storeAccountQuota|UsageApi|codexRollout|AccountUsageService/.test(f))).toEqual([]);
  });

  it('only AccountRotationService imports it, and it takes only types back from there', () => {
    const importers = sourceFiles(SRC).filter((f) => fs.readFileSync(f, 'utf8').includes('/storeAccountQuota\''));
    expect(importers.map(rel)).toEqual(['main/account/AccountRotationService.ts']);
    const quota = valueImportClosure(path.join(SRC, 'main', 'account', 'storeAccountQuota.ts'));
    expect(quota.has('main/account/AccountRotationService.ts')).toBe(false);
  });
});

describe('accountEnvKeys: the one source of the config-dir variables', () => {
  it('has no value imports, so the renderer and the daemon can read it', () => {
    expect([...valueImportClosure(path.join(SRC, 'shared', 'accountEnvKeys.ts'))]).toEqual(['shared/accountEnvKeys.ts']);
    expect(valueImportClosure(path.join(SRC, 'daemon', 'index.ts')).has('shared/accountEnvKeys.ts')).toBe(true);
  });

  it('is frozen, and the agent registry (which imports nothing) names the same variable for every account-store vendor', () => {
    expect(Object.isFrozen(ACCOUNT_STORE_ENV_KEY)).toBe(true);
    expect(Object.isFrozen(ACCOUNT_STORE_ENV_KEY_LIST)).toBe(true);
    expect(ACCOUNT_STORE_ENV_KEY_LIST).toEqual(ACCOUNT_STORE_VENDORS.map((v) => ACCOUNT_STORE_ENV_KEY[v]));
    for (const vendor of ACCOUNT_STORE_VENDORS) {
      const status = agentRow(vendor)?.setup?.loginStatus;
      expect(status && status.read !== 'none' ? status.accountEnv : undefined, vendor).toBe(ACCOUNT_STORE_ENV_KEY[vendor]);
    }
  });
});

describe('storeAccountSelection stays in main and only delegates', () => {
  it('the daemon bundle never reaches it, and it has no value imports (the store it is given does the work)', () => {
    expect(valueImportClosure(path.join(SRC, 'daemon', 'index.ts')).has('main/account/storeAccountSelection.ts')).toBe(false);
    expect([...valueImportClosure(path.join(SRC, 'main', 'account', 'storeAccountSelection.ts'))]).toEqual(['main/account/storeAccountSelection.ts']);
  });
});
