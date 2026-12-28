// The native hook bridge's packaging contract, which spans four files that
// cannot import each other: the build script, the Rust binary, the installer
// (src/shared/hooks) and the CI matrix.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NtExecutable, NtExecutableResource, Resource } from 'resedit';
import { parse as parseYaml } from 'yaml';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  NATIVE_HOOKS_MARKER, NATIVE_HOOKS_SHARED_SOURCES, NATIVE_HOOKS_TARGETS, nativeHooksBinary, nativeHooksSourceHash, nativeHooksStageProblem, stampVersionInfo,
} from '../build-native-hooks.mjs';
import { NATIVE_TERMINAL_TARGETS } from '../lib/native-terminal-targets.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
// Line endings normalised: a Windows checkout may have CRLF.
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8').replace(/\r\n/g, '\n');

/**
 * Whether a step's `if` is its gate, or its gate narrowed to one matrix leg:
 * `<gate> && matrix.name == '<name>'`, gate first, with a name the matrix
 * has. Nothing else passes, so no step runs outside the gate.
 */
function gatedIf(stepIf, gate, matrixNames) {
  if (stepIf === gate) return true;
  const leg = typeof stepIf === 'string' && stepIf.startsWith(`${gate} && `)
    ? /^matrix\.name == '([a-z0-9-]+)'$/.exec(stepIf.slice(gate.length + 4))
    : null;
  return !!leg && matrixNames.includes(leg[1]);
}

describe('gatedIf', () => {
  const gate = "needs.changes.outputs.relevant != 'false'";
  const names = ['macos-arm64', 'linux-x64'];

  it('takes the gate, alone or narrowed to one matrix leg', () => {
    expect(gatedIf(gate, gate, names)).toBe(true);
    expect(gatedIf(`${gate} && matrix.name == 'linux-x64'`, gate, names)).toBe(true);
  });

  it('refuses anything else', () => {
    for (const stepIf of [
      undefined,
      "matrix.name == 'linux-x64'",
      `matrix.name == 'linux-x64' && ${gate}`,
      `${gate} || matrix.name == 'linux-x64'`,
      `${gate} && matrix.name == 'windows-x64'`,
      `${gate} && matrix.name == 'linux-x64' || always()`,
      `${gate} && always()`,
      `${gate} && matrix.os == 'ubuntu-22.04'`,
      `\${{ ${gate} }}`,
    ]) {
      expect(gatedIf(stepIf, gate, names), String(stepIf)).toBe(false);
    }
  });
});

describe('build-native-hooks', () => {
  // The installer recognises its copy of the binary by this text in its bytes.
  it('uses the marker the binary carries and the installer looks for', () => {
    expect(read('core', 'wmux-native', 'src', 'main.rs')).toContain(`pub const MARKER: &str = "${NATIVE_HOOKS_MARKER}";`);
    expect(read('src', 'shared', 'hooks', 'hookFlavours.ts')).toContain(`export const NATIVE_HOOKS_MARKER = '${NATIVE_HOOKS_MARKER}';`);
    expect(read('integrations', 'codex', 'bin', 'wmux-codex-thread.mjs')).toContain(`const NATIVE_HOOKS_MARKER = '${NATIVE_HOOKS_MARKER}';`);
  });

  // Same architectures; Linux swaps glibc for a static musl build, so the
  // binary runs on any distribution the app does.
  it('builds for every platform the terminal core ships on', () => {
    for (const key of Object.keys(NATIVE_TERMINAL_TARGETS)) {
      expect(NATIVE_HOOKS_TARGETS[key], key).toBe(NATIVE_TERMINAL_TARGETS[key].target.replace(/-linux-gnu$/, '-linux-musl'));
    }
  });

  it('names the binary as the installer and the parity suite do', () => {
    expect(nativeHooksBinary('win32')).toBe('wmux-native.exe');
    expect(nativeHooksBinary('darwin')).toBe('wmux-native');
    expect(nativeHooksBinary('linux')).toBe('wmux-native');
    expect(read('src', 'shared', 'hooks', 'hookFlavours.ts')).toContain("platform === 'win32' ? 'wmux-native.exe' : 'wmux-native'");
  });

  // A required check must report on every pull request, so the workflow
  // always runs and its own first job decides whether anything relevant
  // changed; the steps then run or no-op.
  it('always runs, and treats every path the native bridge depends on as relevant', () => {
    const workflow = read('.github', 'workflows', 'native-hooks.yml');
    expect(workflow).not.toMatch(/^\s+paths:/m);
    // Every step runs unless `changes` said no, and one says why when it did.
    const { jobs } = parseYaml(workflow);
    expect(jobs['native-hooks'].needs).toBe('changes');
    // A no-op does not wait for a macOS or Windows runner; no answer is not a no-op.
    expect(jobs['native-hooks']['runs-on']).toBe("${{ needs.changes.outputs.relevant == 'false' && 'ubuntu-latest' || matrix.os }}");
    const notDraft = "github.event_name != 'pull_request' || github.event.pull_request.draft == false";
    expect(jobs.changes.if).toBe(notDraft);
    expect(jobs['native-hooks'].if).toBe(`\${{ !cancelled() && (${notDraft}) }}`);
    expect(parseYaml(workflow).on.pull_request.types).toContain('ready_for_review');
    const matrixNames = jobs['native-hooks'].strategy.matrix.include.map((leg) => leg.name);
    for (const step of jobs['native-hooks'].steps) {
      const gate = step.name === 'Nothing the native bridge depends on changed'
        ? "needs.changes.outputs.relevant == 'false'"
        : "needs.changes.outputs.relevant != 'false'";
      expect(gatedIf(step.if, gate, matrixNames), `${step.name ?? step.uses ?? step.run}: ${step.if}`).toBe(true);
    }
    // A file moved away from the bridge counts by its old name.
    expect(workflow).toContain('.previous_filename');
    const pattern = new RegExp(workflow.match(/RELEVANT: '([^']+)'/)[1]);
    for (const file of [
      'core/wmux-native/src/rpc.rs', 'core/wmux-native/.cargo/config.toml', 'integrations/shared/bin/wmux-hooks-bridge.mjs',
      'src/shared/hooks/compatHookInstall.ts', 'src/shared/lifecycleIntegrations.ts', 'src/cli/commands/setupHooks.ts',
      'src/daemon/DaemonPipeServer.ts', 'src/main/pipe/PipeServer.ts', 'src/main/pipe/handlers/hooks.rpc.ts',
      'src/shared/rpc.ts', 'src/main/mcp/hookBridge.ts', 'src/main/mcp/__tests__/hookBridge.lockstep.test.ts',
      'scripts/build-native-hooks.mjs', 'scripts/__tests__/buildNativeHooks.os.test.mjs',
      'scripts/__tests__/nativeHooksRelease.test.mjs', 'forge.config.ts', 'package.json', 'package-lock.json',
      '.github/workflows/native-hooks.yml', '.github/workflows/release.yml',
      'integrations/claude/bin/wmux-bridge.mjs', 'integrations/claude/__tests__/fixtures/claude-hook/cases/gate-reset.json',
      'src/mcp/nativePipe.ts', 'core/wmux-term/src/native_pipe_listener/token.rs',
      'core/wmux-term/src/pane_reaper_win.rs', 'core/wmux-term/src/pane_reaper_protocol.rs', 'core/wmux-term/src/pane_stop_plan.rs', 'core/wmux-term/vendor/portable-pty/src/win/psuedocon.rs', 'src/daemon/nativePaneStop.ts', 'src/daemon/__tests__/crashKeep.os.test.ts', 'src/test-utils/fakePaneDaemon.cjs',
    ]) {
      expect(pattern.test(file), file).toBe(true);
    }
    for (const file of ['src/renderer/App.tsx', 'docs/x.md', 'src/main/pipeline.ts', 'core/wmux-term/src/lib.rs', 'integrations/claude/bin/wmux-bridge.mjs.bak']) {
      expect(pattern.test(file), file).toBe(false);
    }
  });

  it('is built and tested in CI on mac arm64, win x64, linux x64 and linux arm64', () => {
    const workflow = read('.github', 'workflows', 'native-hooks.yml');
    for (const os of ['macos-15', 'windows-2022', 'ubuntu-22.04', 'ubuntu-22.04-arm']) {
      expect(workflow).toContain(`os: ${os},`);
    }
    expect(workflow).toContain("WMUX_REQUIRE_NATIVE_HOOKS: '1'");
    expect(workflow).toContain('node scripts/build-native-hooks.mjs');
  });
});

// A stage built from other sources than the checkout's must not be packaged:
// it would ship a bridge that no parity test ran against.
describe('native hooks stage freshness', () => {
  let root;
  const crate = (...p) => path.join(root, 'core', 'wmux-native', ...p);
  const stage = () => path.join(root, 'dist', 'native-hooks');
  const writeStage = (manifest) => {
    fs.mkdirSync(stage(), { recursive: true });
    fs.writeFileSync(path.join(stage(), 'manifest.json'), JSON.stringify(manifest));
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-native-hooks-stage-'));
    fs.mkdirSync(crate('src', 'nested'), { recursive: true });
    fs.mkdirSync(crate('target', 'release'), { recursive: true });
    fs.writeFileSync(crate('src', 'main.rs'), 'fn main() {}');
    fs.writeFileSync(crate('src', 'nested', 'mod.rs'), '');
    fs.writeFileSync(crate('flavours.json'), '{}');
    fs.writeFileSync(crate('claude-hook.ported-from.sha256'), 'pin');
    fs.writeFileSync(crate('statusline.ported-from.sha256'), 'pin');
    fs.writeFileSync(crate('Cargo.lock'), 'lock');
    fs.writeFileSync(crate('Cargo.toml'), '[package]');
    fs.mkdirSync(crate('.cargo'), { recursive: true });
    fs.writeFileSync(crate('.cargo', 'config.toml'), '[target]');
    fs.writeFileSync(crate('build.rs'), 'fn main() {}');
    fs.mkdirSync(path.join(root, 'core', 'wmux-term', 'src'), { recursive: true });
    for (const rel of NATIVE_HOOKS_SHARED_SOURCES) fs.writeFileSync(crate(...rel.split('/')), '');
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('hashes the crate sources, the embedded files, the lockfile and the cargo config', () => {
    const before = nativeHooksSourceHash(root);
    expect(before).toMatch(/^[0-9a-f]{64}$/);
    // Build output is not a source.
    fs.writeFileSync(crate('target', 'release', 'wmux-native'), 'binary');
    expect(nativeHooksSourceHash(root)).toBe(before);
    // flavours.json and the pinned script hashes are compiled in.
    // build.rs and the sources main.rs includes from the terminal core are built in too.
    const shared = NATIVE_HOOKS_SHARED_SOURCES.map((rel) => rel.split('/'));
    for (const file of [['src', 'nested', 'mod.rs'], ['flavours.json'], ['claude-hook.ported-from.sha256'], ['statusline.ported-from.sha256'], ['Cargo.lock'], ['Cargo.toml'], ['.cargo', 'config.toml'], ['build.rs'], ...shared]) {
      const original = fs.readFileSync(crate(...file));
      fs.writeFileSync(crate(...file), 'changed');
      expect(nativeHooksSourceHash(root), file.join('/')).not.toBe(before);
      fs.writeFileSync(crate(...file), original);
    }
    // A new source file counts too.
    fs.writeFileSync(crate('src', 'extra.rs'), '');
    expect(nativeHooksSourceHash(root)).not.toBe(before);
  });

  it('hashes every file main.rs includes by #[path]', () => {
    const main = fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'core', 'wmux-native', 'src', 'main.rs'), 'utf8');
    // Relative to src/, where main.rs sits; the list is relative to the crate.
    const included = [...main.matchAll(/#\[path = "([^"]+)"\]/g)].map((m) => path.posix.normalize(path.posix.join('src', m[1])));
    expect(included.sort()).toEqual([...NATIVE_HOOKS_SHARED_SOURCES].sort());
  });

  it('accepts a stage built from these sources and refuses any other', () => {
    writeStage({ sourceHash: nativeHooksSourceHash(root) });
    expect(nativeHooksStageProblem(root, stage())).toBeNull();
    fs.writeFileSync(crate('src', 'main.rs'), 'fn main() { /* edited after the build */ }');
    expect(nativeHooksStageProblem(root, stage())).toMatch(/build-native-hooks/);
    writeStage({ platform: 'darwin' });
    expect(nativeHooksStageProblem(root, stage())).toMatch(/build-native-hooks/);
  });

  // The version is stamped into the Windows exe, so it is an input there.
  it('refuses a Windows stage stamped for another version, or for none', () => {
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: '4.21.0-beta.1' }));
    const sourceHash = nativeHooksSourceHash(root);
    writeStage({ platform: 'win32', sourceHash, version: '4.21.0-beta.1' });
    expect(nativeHooksStageProblem(root, stage())).toBeNull();
    for (const version of ['4.21.0', undefined]) {
      writeStage({ platform: 'win32', sourceHash, version });
      expect(nativeHooksStageProblem(root, stage())).toMatch(/stamped for version .*build-native-hooks/);
    }
    // Elsewhere nothing is stamped.
    writeStage({ platform: 'linux', sourceHash });
    expect(nativeHooksStageProblem(root, stage())).toBeNull();
  });

  // In a package hook, not at config load: loading the config (to run any
  // forge command, or a test) must not depend on the stage.
  // A build with no stage ships no wmux-native: it warns and packages on. A
  // stage that is there but stale or foreign still stops the package.
  it('is checked by the forge config before packaging', () => {
    const forge = read('forge.config.ts');
    const hook = forge.match(
      /prePackage: async \(\) => \{\n\s*if \(!shipsNativeHooks\) \{\n([\s\S]*?)\n\s*return;\n\s*\}\n\s*const problem = require\('\.\/scripts\/build-native-hooks\.mjs'\)\.nativeHooksStageProblem\(__dirname, [^\n]+\);\n\s*if \(problem\) throw new Error\(problem\);\n\s*\},/,
    );
    expect(hook).not.toBeNull();
    const notStaged = hook[1];
    expect(notStaged).toMatch(/console\.warn\(/);
    expect(notStaged).not.toMatch(/\bthrow\b/);
    expect(forge).not.toMatch(/^if \(shipsNativeHooks\)/m);
  });
});

describe('stampVersionInfo', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-native-stamp-')); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  // cargo's exe has no version resource; a second stamp replaces the first.
  it('writes package.json\'s version verbatim, a prerelease too, over nothing or an earlier stamp', async () => {
    const exe = path.join(dir, 'wmux-native.exe');
    fs.writeFileSync(exe, Buffer.from(NtExecutable.createEmpty(false, false).generate()));
    for (const [version, revision] of [['4.20.0', 0], ['4.21.0-beta.1', 1]]) {
      await stampVersionInfo(exe, { version, company: 'openwong2kim', copyright: 'Copyright (c) 2025 openwong2kim' });
      const infos = Resource.VersionInfo.fromEntries(NtExecutableResource.from(NtExecutable.from(fs.readFileSync(exe))).entries);
      expect(infos).toHaveLength(1);
      expect(infos[0].getStringValues({ lang: 1033, codepage: 1200 })).toEqual({
        CompanyName: 'openwong2kim',
        FileDescription: 'wmux native helper',
        FileVersion: version,
        InternalName: 'wmux-native',
        LegalCopyright: 'Copyright (c) 2025 openwong2kim',
        OriginalFilename: 'wmux-native.exe',
        ProductName: 'wmux',
        ProductVersion: version,
      });
      expect(infos[0].fixedInfo.productVersionLS).toBe(revision);
    }
  });
});
