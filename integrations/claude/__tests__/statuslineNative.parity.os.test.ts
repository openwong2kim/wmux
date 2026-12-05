// Parity: `wmux-native <…/wmux-statusline.mjs>` against `node <…/wmux-statusline.mjs>`.
//
// Each case runs both with the same stdin and the same environment in one
// throwaway home (a short /tmp path; the real ~/.claude is never read), and
// compares stdout byte for byte and the exit code. TZ is a half-hour zone, so
// the 5h reset time proves the local-time conversion. Reset times sit well
// away from hour boundaries: the two processes read the clock separately.
//
// The binary is WMUX_NATIVE_HOOKS_BIN, else the newest cargo build or staged
// copy. Without one the suite skips, unless WMUX_REQUIRE_NATIVE_HOOKS=1.
// Windows hands every run to node (statusline.rs), so the suite is POSIX only.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const SCRIPT = path.join(REPO_ROOT, 'integrations', 'claude', 'bin', 'wmux-statusline.mjs');
const isWin = process.platform === 'win32';

function findNative(): string | null {
  if (process.env.WMUX_NATIVE_HOOKS_BIN) return process.env.WMUX_NATIVE_HOOKS_BIN;
  const builds = [
    path.join(REPO_ROOT, 'dist', 'native-hooks', 'wmux-native'),
    path.join(REPO_ROOT, 'core', 'wmux-native', 'target', 'release', 'wmux-native'),
    path.join(REPO_ROOT, 'core', 'wmux-native', 'target', 'debug', 'wmux-native'),
  ].filter((p) => fs.existsSync(p));
  builds.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  return builds[0] ?? null;
}

const NATIVE = isWin ? null : findNative();
const REQUIRED = process.env.WMUX_REQUIRE_NATIVE_HOOKS === '1' && !isWin;

let home: string;
const now = Math.floor(Date.now() / 1000);

beforeAll(() => {
  home = fs.mkdtempSync('/tmp/slp-');
  // A registered account (looked up through a trailing-slash, `..` path) and
  // the default profile's login identity.
  fs.mkdirSync(path.join(home, '.wmux'), { recursive: true });
  fs.writeFileSync(path.join(home, '.wmux', 'accounts.json'), JSON.stringify({
    accounts: [
      { vendor: 'codex', configDir: path.join(home, 'work'), name: 'not-claude' },
      { vendor: 'claude', configDir: path.join(home, 'work'), name: 'Work' },
      { vendor: 'claude', configDir: path.join(home, 'empty-name'), name: '' },
    ],
  }));
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'dev@example.com' } }));
  fs.mkdirSync(path.join(home, 'empty-name'), { recursive: true });
  fs.writeFileSync(path.join(home, 'empty-name', '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: '@odd' } }));
});

afterAll(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

function run(cmd: string, args: string[], stdin: string, env: Record<string, string> = {}): { stdout: string; status: number | null } {
  const r = spawnSync(cmd, args, {
    input: stdin,
    encoding: 'utf8',
    timeout: 10_000,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: home,
      TZ: 'Asia/Kolkata',
      WMUX_DATA_SUFFIX: '-sl-parity',
      ...env,
    },
  });
  return { stdout: r.stdout, status: r.status };
}

function both(stdin: string, env: Record<string, string> = {}, script = SCRIPT) {
  const node = run('node', [script], stdin, env);
  const native = run(NATIVE!, [script], stdin, env);
  return { node, native };
}

const full = JSON.stringify({
  model: { display_name: 'Opus 4.8 (1M context)' },
  effort: { level: 'xhigh' },
  context_window: { used_percentage: 42.5 },
  rate_limits: {
    five_hour: { used_percentage: 12.5, resets_at: now + 5400 },
    seven_day: { used_percentage: 67.49, resets_at: now + 200_000 },
  },
});

// The environment as a function of the home: `home` exists only once beforeAll runs.
type Env = (h: string) => Record<string, string>;
const none: Env = () => ({});
const CASES: Array<[string, string, Env, string]> = [
  ['every field, the default profile (login name)', full, none, ' · dev · '],
  ['a registered account through a trailing-slash, .. path', full, (h) => ({ CLAUDE_CONFIG_DIR: `${h}/x/../work/` }), ' · Work · '],
  ['an account with an empty name falls to its login, an odd email kept whole', full, (h) => ({ CLAUDE_CONFIG_DIR: `${h}/empty-name` }), ' · @odd · '],
  ['an unknown config dir falls to its basename', full, (h) => ({ CLAUDE_CONFIG_DIR: `${h}/elsewhere/acct/` }), ' · acct · '],
  ['odd fields: string percentages, effort with no model, negative context', JSON.stringify({
    effort: { level: 'high' },
    context_window: { used_percentage: -0.4 },
    rate_limits: { five_hour: { used_percentage: '50', resets_at: now + 5400 }, seven_day: { used_percentage: 2.5 } },
  }), none, 'ctx 0% · 7d 3%'],
  ['7d under 48h, 5h already reset, a model with no effort', JSON.stringify({
    model: { display_name: 'Haiku 4.5' },
    rate_limits: {
      five_hour: { used_percentage: 99.5, resets_at: now - 60 },
      seven_day: { used_percentage: 0.5, resets_at: now + 10 * 3600 + 1800 },
    },
  }), none, '7d 1% ↺ 11h'],
  ['an empty input', '', none, 'dev · usage —'],
  ['input that is not JSON', 'not json', none, 'dev · usage —'],
  ['input behind a byte order mark', `\uFEFF${full}`, none, 'dev · usage —'],
  ['a JSON array', '[1,2]', none, 'dev · usage —'],
];

describe.skipIf(!NATIVE && !REQUIRED)('wmux-statusline: native and node print the same line', () => {
  it('has a native build to compare', () => {
    expect(NATIVE, 'no wmux-native build (set WMUX_NATIVE_HOOKS_BIN)').not.toBeNull();
  });

  it.each(CASES)('%s', (_label, stdin, env, expected) => {
    const { node, native } = both(stdin, env(home));
    expect(native.status).toBe(0);
    expect(node.status).toBe(0);
    // The case reaches the rule it is named for, not a fallback both share.
    expect(node.stdout).toContain(expected);
    expect(native.stdout).toBe(node.stdout);
  });

  it('the push claim lands in the same per-pane state file the script uses', () => {
    fs.writeFileSync(path.join(home, '.wmux-sl-parity-auth-token'), 'token\n');
    const stateDir = path.join(home, '.wmux-sl-parity', 'statusline-push');
    fs.rmSync(stateDir, { recursive: true, force: true });
    const env = { WMUX_PTY_ID: 'pty-parity', CLAUDE_CONFIG_DIR: `${home}/work` };
    run(NATIVE!, [SCRIPT], full, env);
    const afterNative = fs.readdirSync(stateDir).filter((f) => f.endsWith('.json'));
    expect(afterNative).toHaveLength(1);
    const claim = JSON.parse(fs.readFileSync(path.join(stateDir, afterNative[0]), 'utf8'));
    expect(claim).toMatchObject({ ok: false, sig: JSON.stringify({
      configDir: `${home}/work`,
      rateLimits: {
        five_hour: { pct: 12.5, resets_at: now + 5400 },
        seven_day: { pct: 67.49, resets_at: now + 200_000 },
      },
    }) });
    run('node', [SCRIPT], full, env);
    expect(fs.readdirSync(stateDir).filter((f) => f.endsWith('.json'))).toEqual(afterNative);
  });

  it('a script this binary was not ported from, or the kill switch, runs on node', () => {
    const changed = path.join(home, 'wmux-statusline.mjs');
    fs.writeFileSync(changed, fs.readFileSync(SCRIPT, 'utf8').replace("parts.join(' · ')", "parts.join(' | ')"));
    const handed = both(full, {}, changed);
    expect(handed.native.stdout).toBe(handed.node.stdout);
    expect(handed.native.stdout).toContain(' | ');
    const killed = both(full, { WMUX_HOOK_RUNTIME: 'node' });
    expect(killed.native.stdout).toBe(killed.node.stdout);
  });
});
