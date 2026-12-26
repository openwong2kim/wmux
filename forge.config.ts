/* eslint-disable @typescript-eslint/no-var-requires -- Forge hooks lazily load build-time and platform-specific modules. */
import type { ForgeConfig } from '@electron-forge/shared-types';
import { MakerSquirrel } from '@electron-forge/maker-squirrel';
import { MakerZIP } from '@electron-forge/maker-zip';
import { MakerDMG } from '@electron-forge/maker-dmg';
import { MakerDeb } from '@electron-forge/maker-deb';
import { MakerRpm } from '@electron-forge/maker-rpm';
import { MakerAppImage } from '@reforged/maker-appimage';
import { VitePlugin } from '@electron-forge/plugin-vite';
import { AutoUnpackNativesPlugin } from '@electron-forge/plugin-auto-unpack-natives';
import { FusesPlugin } from '@electron-forge/plugin-fuses';
import { FuseV1Options, FuseVersion } from '@electron/fuses';
import * as fs from 'fs';
import * as path from 'path';

// Read version from package.json so MakerSquirrel.setupExe emits a
// deterministic filename that matches chocolateyInstall.ps1's download
// URL and the winget-releaser regex in .github/workflows/release.yml.
// Without this override electron-winstaller defaults to
// `wmux-{version} Setup.exe` (space), which 404s the Choco install and
// fails the `\.Setup\.exe$` regex — silently, because winget-releaser
// runs with continue-on-error.
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf-8')) as { version: string };
// Those are the x64 installer's; an ARM64 one says so in its name.
const SQUIRREL_SETUP_EXE = `wmux-${pkg.version}${process.arch === 'arm64' ? '-arm64' : ''}.Setup.exe`;
// The Rust terminal core is wmux's only terminal engine, so every package
// ships it (the WMUX_PACKAGE_TERMINAL_CORE opt-in is gone; release.yml still
// sets it, harmlessly). It is staged for the target first; postPackage checks
// the copy and loads it with the packaged runtime, PTY included
// (scripts/verify-native-terminal-package.cjs). An unqualified target fails in
// scripts/build-native-terminal.mjs (scripts/lib/native-terminal-targets.mjs).
const shipsTerminalCore = true;
const TERMINAL_CORE_STAGE = './dist/wmux-native';
if (!fs.existsSync(path.join(__dirname, TERMINAL_CORE_STAGE, 'manifest.json'))) {
  throw new Error('Stage the Rust terminal core first: npm run build:terminal-core (wmux has no other terminal engine)');
}
// The release job writes the wmux-server manifest (scripts/build-server-artifact.mjs)
// before packaging; it ships as resources/server-manifest.json so "Add PC over
// SSH" knows each artifact's sha256 without fetching it from the release.
// Local and dev builds have none and ship without it.
const SERVER_MANIFEST_STAGE = './dist/server-manifest.json';
const shipsServerManifest = fs.existsSync(path.join(__dirname, SERVER_MANIFEST_STAGE));
if (shipsServerManifest) {
  const serverVersion = JSON.parse(fs.readFileSync(path.join(__dirname, SERVER_MANIFEST_STAGE), 'utf-8')).version;
  if (serverVersion !== pkg.version) {
    throw new Error(`${SERVER_MANIFEST_STAGE} is for ${serverVersion}, not ${pkg.version}; delete it or rewrite it with scripts/build-server-artifact.mjs manifest`);
  }
}

function copyDirSync(src: string, dest: string, skipFile?: (name: string) => boolean): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (!entry.isDirectory() && skipFile?.(entry.name)) continue;
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDirSync(srcPath, destPath, skipFile);
    else fs.copyFileSync(srcPath, destPath);
  }
}

// node-pty's Windows prebuilds ship ~27 MB of MSVC debug symbols (*.pdb) that
// are never loaded at runtime. Exclude them from BOTH packaged copies (app.asar
// + daemon-bundle); they stay in node_modules for local crash symbolization and
// are archived per release tag.
const isDebugSymbol = (name: string): boolean => name.toLowerCase().endsWith('.pdb');

// node-pty ships prebuilt native binaries for every platform/arch under
// prebuilds/<platform>-<arch>/. The Windows ConPTY prebuilds are ~30 MB EACH
// (win32-x64 + win32-arm64 ≈ 58 MB), so shipping the non-target architectures
// bloats both the app.asar.unpacked AND the daemon-bundle copy for binaries the
// build can never load (a win32-x64 build will never dlopen a win32-arm64 or
// darwin .node). Delete every prebuild dir that doesn't match the build target.
//
// Keyed on the ACTUAL packaged platform/arch (not the host) so cross-arch makes
// keep the right one. Defensive: if the target dir is somehow missing we keep
// everything rather than emit a build with no loadable PTY binary.
function pruneForeignPrebuilds(nodePtyDir: string, platform: string, arch: string): void {
  const prebuildsDir = path.join(nodePtyDir, 'prebuilds');
  if (!fs.existsSync(prebuildsDir)) return;
  const keep = `${platform}-${arch}`;
  const entries = fs.readdirSync(prebuildsDir, { withFileTypes: true });
  if (!entries.some((e) => e.isDirectory() && e.name === keep)) {
    console.warn(`[postPackage] node-pty prebuild '${keep}' not found — keeping all prebuilds.`);
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name !== keep) {
      fs.rmSync(path.join(prebuildsDir, entry.name), { recursive: true, force: true });
      console.log(`[postPackage] Pruned foreign node-pty prebuild: ${entry.name}`);
    }
  }
  // The copies node-pty's own build takes conpty.dll and OpenConsole.exe from;
  // at runtime it loads the ones in prebuilds/.
  const conptyDir = path.join(nodePtyDir, 'third_party', 'conpty');
  for (const version of fs.existsSync(conptyDir) ? fs.readdirSync(conptyDir) : []) {
    for (const name of fs.readdirSync(path.join(conptyDir, version))) {
      if (platform !== 'win32' || name !== `win10-${arch}`) fs.rmSync(path.join(conptyDir, version, name), { recursive: true, force: true });
    }
  }
}

// node-pty의 spawn-helper(macOS에서 셸을 fork/exec하는 바이너리)는 npm prebuild가
// 실행권한 없이(rw-r--r--) 풀려서, +x를 직접 부여하지 않으면 posix_spawnp가
// 셸을 띄우지 못한다("posix_spawnp failed"). 반드시 코드 서명 "전"에 호출해야
// 한다(서명 후 권한을 바꾸면 서명이 깨진다). root 하위를 재귀 탐색한다.
function chmodSpawnHelpers(root: string): void {
  if (!fs.existsSync(root)) return;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) chmodSpawnHelpers(full);
    else if (entry.name === 'spawn-helper') fs.chmodSync(full, 0o755);
  }
}

// The macOS computer-use helper, staged by `npm run build:computer-use-macos`
// (native/computer-use-macos/build.sh) and shipped as
// Resources/computer-use-macos/wmux Computer Use.app. It is signed by its own
// build script — hardened runtime, no entitlements, its permanent identifier —
// because TCC grants are bound to that identity, so signMacAppIfConfigured
// must not re-sign it: osxSign's optionsForFile would hand it the Electron
// entitlements (allow-dyld-environment-variables, disable-library-validation).
const COMPUTER_USE_MAC_STAGE = path.join(__dirname, 'dist', 'computer-use-macos');
const COMPUTER_USE_MAC_RESOURCE = `${path.sep}Contents${path.sep}Resources${path.sep}computer-use-macos${path.sep}`;
const shipsComputerUseMac = process.platform === 'darwin' && fs.existsSync(COMPUTER_USE_MAC_STAGE);

// The Windows computer-use helper, staged by `npm run build:computer-use-windows`
// (native/computer-use-windows/build.mjs) and shipped as
// resources/computer-use-windows/wmux-computer-use.exe. release.yml signs it
// before staging, and vite.main.config.ts pins the staged bytes' SHA-256 into
// the main bundle, so nothing here may touch the exe after staging.
const COMPUTER_USE_WIN_STAGE = path.join(__dirname, 'dist', 'computer-use-windows');
const shipsComputerUseWin = process.platform === 'win32' && fs.existsSync(COMPUTER_USE_WIN_STAGE);

// The native hook bridge (core/wmux-native), staged by
// scripts/build-native-hooks.mjs and shipped as resources/native-hooks/. The
// hook installers run it when present and fall back to `node <bridge>`
// without it. On macOS signAsync signs it with the app, hardened runtime and
// no entitlements: it is a plain CLI that needs none of Electron's.
const NATIVE_HOOKS_STAGE = './dist/native-hooks';
const NATIVE_HOOKS_RESOURCE = `${path.sep}Contents${path.sep}Resources${path.sep}native-hooks${path.sep}`;
const shipsNativeHooks = fs.existsSync(path.join(__dirname, NATIVE_HOOKS_STAGE, 'manifest.json'));

// Resolve the signing identity by its SHA-1 fingerprint, not by name.
// `find-identity` searches every keychain in the default list — in CI that is
// the temporary build keychain AND login.keychain-db (release.yml) — so a
// name match can pick up a stale or foreign-team certificate, and two
// renewals sharing one common name make `codesign --sign <name>` ambiguous.
// Require exactly one identity carrying this build's team suffix.
function resolveDeveloperIdIdentity(hook: string): { sha1: string; name: string } {
  const { APPLE_TEAM_ID } = process.env;
  const identities: string = require('child_process').execFileSync('security', ['find-identity', '-v', '-p', 'codesigning'], {
    encoding: 'utf8',
  });
  const matches = [...identities.matchAll(/\b([0-9A-F]{40})\s+"(Developer ID Application: [^"]+)"/gi)]
    .filter(([, , name]) => name.includes(`(${APPLE_TEAM_ID})`));
  const fingerprints = new Set(matches.map(([, sha1]) => sha1));
  if (fingerprints.size !== 1) {
    throw new Error(
      `[${hook}] Expected exactly one "Developer ID Application" identity for team ${APPLE_TEAM_ID}, found ${fingerprints.size}.`,
    );
  }
  const [sha1] = fingerprints;
  return { sha1, name: matches[0][2] };
}

// macOS Developer ID signing + notarization은 packagerConfig가 아니라 아래
// postPackage hook의 "맨 끝"에서 직접 수행한다(signMacAppIfConfigured).
//
// 이유(중요): packager의 osxSign/osxNotarize는 postPackage hook보다 "먼저"
// 실행된다. 그런데 postPackage hook은 node-pty를 app.asar과 daemon-bundle로
// 복사해 넣는다 — 즉 packagerConfig에서 서명하면, 그 직후 postPackage가
// 봉인된 리소스를 변경해 서명이 깨진다(`a sealed resource is missing or
// invalid`). 그래서 모든 파일 조작이 끝난 마지막에 서명→노타라이즈→스테이플
// 순서로 처리해야 한다.
//
// Apple 자격증명(APPLE_TEAM_ID/APPLE_ID/APPLE_APP_SPECIFIC_PASSWORD) 3개가
// 모두 있을 때만 동작하고, 없으면 UNSIGNED 빌드를 그대로 만든다(로컬 dev나
// secrets 미설정 CI). The Developer ID Application identity is resolved by
// team (resolveDeveloperIdIdentity). entitlements는 hardened-runtime 예외(RunAsNode + node-pty)를
// 부여한다(build/entitlements.mac.plist).
async function signMacAppIfConfigured(appPath: string, terminalCoreDir?: string): Promise<void> {
  const { APPLE_TEAM_ID, APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD } = process.env;
  if (process.platform !== 'darwin') return;
  if (!APPLE_TEAM_ID || !APPLE_ID || !APPLE_APP_SPECIFIC_PASSWORD) {
    console.log('[postPackage] Apple 자격증명 없음 — UNSIGNED 빌드로 진행.');
    return;
  }

  const { signAsync } = require('@electron/osx-sign');
  const { notarize } = require('@electron/notarize');

  const identity = resolveDeveloperIdIdentity('postPackage');
  const entitlements = path.join(__dirname, 'build', 'entitlements.mac.plist');

  // Signing rewrites the terminal module's Mach-O, and its manifest.json is
  // sealed with the app, so it cannot be corrected after signAsync. Sign the
  // module first with the options signAsync would use, record that digest,
  // and have signAsync skip the module: the shipped manifest then describes
  // the shipped file.
  let signedTerminalCore: string | undefined;
  if (terminalCoreDir) {
    const { binary } = JSON.parse(fs.readFileSync(path.join(terminalCoreDir, 'manifest.json'), 'utf8'));
    signedTerminalCore = path.resolve(terminalCoreDir, binary);
    require('child_process').execFileSync('codesign', [
      '--sign', identity.sha1, '--force', '--timestamp', '--options', 'runtime',
      '--entitlements', entitlements, signedTerminalCore,
    ], { stdio: 'inherit' });
    require('./scripts/verify-native-terminal-package.cjs').recordShippedDigest(terminalCoreDir);
  }

  // 1) inside-out 서명: 모든 헬퍼 .app과 .node 네이티브 바이너리까지 서명한다.
  //    Except the terminal module, signed above and skipped here.
  console.log('[postPackage] 코드 서명 (Developer ID, hardened runtime)...');
  await signAsync({
    app: appPath,
    // The same identity that signed the terminal module above.
    identity: identity.sha1,
    // The computer-use helper keeps the signature build.sh gave it.
    ignore: (filePath: string) => filePath.includes(COMPUTER_USE_MAC_RESOURCE) || path.resolve(filePath) === signedTerminalCore,
    optionsForFile: (filePath: string) => ({
      hardenedRuntime: true,
      // An empty list is an empty entitlements plist, not osx-sign's defaults.
      entitlements: filePath.includes(NATIVE_HOOKS_RESOURCE) ? [] : entitlements,
    }),
  });
  if (terminalCoreDir) {
    // Fail before notarization if signAsync touched the module after all.
    const { platform, arch } = JSON.parse(fs.readFileSync(path.join(terminalCoreDir, 'manifest.json'), 'utf8'));
    require('./scripts/verify-native-terminal-package.cjs').verifyIntegrity(terminalCoreDir, platform, arch);
  }

  // 2) 노타라이즈: notarytool로 제출 후 완료까지 대기(수 분 소요).
  console.log('[postPackage] 노타라이즈 (notarytool, 수 분 소요)...');
  await notarize({
    appPath,
    appleId: APPLE_ID,
    appleIdPassword: APPLE_APP_SPECIFIC_PASSWORD,
    teamId: APPLE_TEAM_ID,
  });

  // 3) 스테이플: 노타라이즈 티켓을 .app에 부착(오프라인 Gatekeeper 통과용).
  console.log('[postPackage] 스테이플 (xcrun stapler)...');
  require('child_process').execFileSync('xcrun', ['stapler', 'staple', appPath], { stdio: 'inherit' });

  console.log('[postPackage] macOS 서명 + 노타라이즈 + 스테이플 완료.');
}

// Sign + notarize + staple the .dmg container itself, from the postMake hook.
//
// The .app inside is already signed and stapled by signMacAppIfConfigured, which
// is what Gatekeeper checks on launch — so an unsigned .dmg still installs fine.
// Signing the container additionally makes the disk image itself verifiable at
// mount time (`spctl -a -t open --context context:primary-signature`) instead of
// reporting "no usable signature".
//
// Must run in postMake, not postPackage: MakerDMG builds the image after the
// package step, so there is no .dmg to sign yet when the app is signed.
async function signMacDmgIfConfigured(dmgPath: string): Promise<void> {
  const { APPLE_TEAM_ID, APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD } = process.env;
  if (process.platform !== 'darwin') return;
  if (!APPLE_TEAM_ID || !APPLE_ID || !APPLE_APP_SPECIFIC_PASSWORD) {
    console.log('[postMake] No Apple credentials — leaving the DMG unsigned.');
    return;
  }

  const { execFileSync } = require('child_process');
  const { notarize } = require('@electron/notarize');
  const { sha1, name: identityName } = resolveDeveloperIdIdentity('postMake');

  // 1) Sign the disk image. --timestamp is required for notarization; --force
  //    lets a re-run re-sign an image left behind by a previous attempt.
  console.log(`[postMake] Signing DMG (${identityName})...`);
  execFileSync('codesign', ['--sign', sha1, '--timestamp', '--force', dmgPath], { stdio: 'inherit' });

  // 2) Notarize the image (a few minutes). This is a separate submission from
  //    the .app's — the ticket is issued per artifact. notarize() staples on
  //    success itself (with retries), so no explicit `xcrun stapler` call.
  console.log('[postMake] Notarizing DMG (notarytool, takes a few minutes)...');
  await notarize({
    appPath: dmgPath,
    appleId: APPLE_ID,
    appleIdPassword: APPLE_APP_SPECIFIC_PASSWORD,
    teamId: APPLE_TEAM_ID,
  });

  console.log('[postMake] DMG sign + notarize + staple done.');
}

const config: ForgeConfig = {
  // node-pty is copied from its shipped prebuilds in postPackage; rebuilding it
  // here only adds a local Visual Studio toolchain dependency.
  rebuildConfig: {
    ignoreModules: ['node-pty'],
  },
  packagerConfig: {
    asar: {
      unpack: '**/node_modules/node-pty/**',
    },
    icon: './assets/icon',
    // macOS asks for the microphone with this text the first time the owner
    // dictates (main/dictation/dictation.handler.ts micAccess).
    extendInfo: {
      NSMicrophoneUsageDescription: 'wmux uses the microphone only while you dictate. The audio is turned into text on this computer and never stored.',
    },
    ignore: (file) => {
      if (!file) return false;
      if (file === '/mcps' || file.startsWith('/mcps/')) return true;
      return !file.startsWith('/.vite');
    },
    // LICENSE + THIRD_PARTY_NOTICES ship to <exe>/resources/ so the MIT
    // "include this notice in all copies" obligation is satisfied for
    // wmux itself and every bundled npm dep. Electron's own LICENSE
    // (covering Chromium / V8 / Node) is emitted automatically by
    // electron-packager next to wmux.exe, so we don't duplicate it here.
    // claude-agent-sdk: the Command Deck brain (main process) loads it from
    // resources/claude-agent-sdk at runtime — the packaged app ships no
    // node_modules, and the SDK must stay unbundled because it locates its
    // sibling files by its own path. 3.8 MB of pure JS, zero runtime deps; the
    // ~240 MB platform binary package is deliberately NOT shipped (the deck
    // targets the user's own claude install via pathToClaudeCodeExecutable).
    // ./dist/daemon-web ships as a sibling of daemon-bundle so the detached
    // daemon resolves terminal.html at `__dirname/../daemon-web` (wmux web).
    // onnxruntime-web's .wasm is voice dictation's engine; main hands its
    // bytes to the renderer (main/dictation/dictation.handler.ts). wongtty's
    // two are the Labs terminal switch's, handed over the same way, and only
    // once the switch is on (main/ipc/handlers/labs.handler.ts).
    extraResource: [...(shipsTerminalCore ? [TERMINAL_CORE_STAGE] : []), ...(shipsNativeHooks ? [NATIVE_HOOKS_STAGE] : []), './node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm', './node_modules/wongtty/dist/wongtty.wasm', './node_modules/wongtty/dist/xterm_web_bg.wasm', './dist/mcp-bundle', './dist/daemon-bundle', './dist/daemon-web', './dist/cli-bundle', './node_modules/@anthropic-ai/claude-agent-sdk', './examples/plugins/agent-state-page', './examples/plugins/office', './examples/plugins/commander', './assets/icon.ico', './assets/icon.icns', './assets/icon.png', './assets/trayTemplate.png', './assets/trayTemplate@2x.png', './LICENSE', './THIRD_PARTY_NOTICES', './src/main/pty/shell-hooks', ...(shipsComputerUseMac ? [COMPUTER_USE_MAC_STAGE] : []), ...(shipsComputerUseWin ? [COMPUTER_USE_WIN_STAGE] : []), ...(shipsServerManifest ? [SERVER_MANIFEST_STAGE] : [])],
    // macOS 서명/노타라이즈는 packagerConfig가 아니라 postPackage hook 끝에서
    // 수행한다(signMacAppIfConfigured 주석 참고). 여기서 서명하면 postPackage의
    // node-pty 복사가 서명을 깨뜨리기 때문이다.
  },
  hooks: {
    // A stage left from other sources would ship a bridge no parity test ran
    // against. Checked when packaging starts, not when the config loads.
    prePackage: async () => {
      if (!shipsNativeHooks) {
        // Without the stage this build ships no wmux-native, so a dogfood run
        // of it would exercise only the node launchers. Say so loudly.
        console.warn([
          '',
          '[forge] WARNING: dist/native-hooks is not staged, so this build ships no wmux-native.',
          '[forge]          MCP registration and agent hooks will use their node launchers.',
          '[forge]          Run `node scripts/build-native-hooks.mjs` first to include it.',
          '',
        ].join('\n'));
        return;
      }
      const problem = require('./scripts/build-native-hooks.mjs').nativeHooksStageProblem(__dirname, path.join(__dirname, NATIVE_HOOKS_STAGE));
      if (problem) throw new Error(problem);
    },
    postPackage: async (_config, packageResult) => {
      const asar = require('@electron/asar');
      const outputPath = packageResult.outputPaths[0];
      // Build target — prune node-pty prebuilds to this platform/arch only.
      // Use forge's packageResult triple (the actual build target, correct even
      // under cross-compilation). If forge doesn't surface it, skip pruning
      // entirely rather than fall back to the host triple — pruning against the
      // wrong target could delete the only loadable prebuild. A larger build
      // beats a broken one.
      const targetPlatform = (packageResult as { platform?: string }).platform;
      const targetArch = (packageResult as { arch?: string }).arch;
      const canPrune = Boolean(targetPlatform && targetArch);
      if (!canPrune) {
        console.warn('[postPackage] packageResult platform/arch unavailable — skipping node-pty prebuild pruning.');
      }

      // koffi (in-process FFI): a JS package plus a prebuilt Node-API binary
      // in a sibling @koromix/koffi-<platform>-<arch> package. Its loader
      // resolves the binary relative to the koffi package location, so both
      // packages must land in the SAME node_modules root wherever koffi is
      // required from (app.asar for main, daemon-bundle for the daemon,
      // cli-bundle for the CLI, mcp-bundle for the MCP broker).
      // Windows: the port watcher (issue #1051) and the CLI console.
      // macOS and Linux: the peer pid of a local socket (src/shared/peerPid.ts),
      // read in main; the daemon and the MCP broker run its startup self-check.
      const koffiPlatform = targetPlatform ?? process.platform;
      const koffiArch = targetArch ?? process.arch;
      const wantKoffi = koffiPlatform === 'win32' || koffiPlatform === 'darwin' || koffiPlatform === 'linux';
      const koffiSrc = path.join(__dirname, 'node_modules', 'koffi');
      const koromixName = `koffi-${koffiPlatform}-${koffiArch}`;
      const koromixSrc = path.join(__dirname, 'node_modules', '@koromix', koromixName);
      const koffiPresent = fs.existsSync(koffiSrc) && fs.existsSync(koromixSrc);
      if (wantKoffi && !koffiPresent && koffiPlatform !== 'win32') {
        // Without koffi, main refuses every pid claim (wmux doctor says why)
        // and the daemon only loses its peer pid logs, so for them this is a
        // warning; the MCP broker cannot host sessions at all, and step 5b
        // below fails the package without koffi.
        console.warn(`[postPackage] koffi prebuilt missing (${koffiSrc} / ${koromixSrc}) — peer pids will be unavailable in this ${koffiPlatform}-${koffiArch} package.`);
      }
      if (wantKoffi && !koffiPresent && koffiPlatform === 'win32') {
        // Without the native snapshot the port watcher has no Windows source
        // at all (the PowerShell path was removed on purpose — issue #1051),
        // so a package silently missing koffi would ship a dead feature.
        throw new Error(
          `[postPackage] koffi prebuilt missing (${koffiSrc} / ${koromixSrc}) — cannot package a Windows build ` +
          `without the native snapshot. npm installs only the BUILD HOST's koffi sidecar, so packaging ` +
          `win32-${koffiArch} requires a win32-${koffiArch} host (or an explicit @koromix/${koromixName} install).`,
        );
      }
      const copyKoffiInto = (nodeModulesDir: string): void => {
        if (!wantKoffi || !koffiPresent) return;
        copyDirSync(koffiSrc, path.join(nodeModulesDir, 'koffi'));
        copyDirSync(koromixSrc, path.join(nodeModulesDir, '@koromix', koromixName));
        console.log(`[postPackage] Copied koffi + @koromix/${koromixName} → ${nodeModulesDir}`);
      };
      // macOS는 .app 번들이라 리소스가 <app>.app/Contents/Resources에,
      // Windows/Linux는 <output>/resources에 위치한다. .app 이름은
      // productName에 따라 달라지므로 디렉토리에서 직접 찾는다.
      const appBundle = process.platform === 'darwin'
        ? fs.readdirSync(outputPath).find((f) => f.endsWith('.app'))
        : undefined;
      const resourcesDir = appBundle
        ? path.join(outputPath, appBundle, 'Contents', 'Resources')
        : path.join(outputPath, 'resources');
      if (shipsNativeHooks) {
        // A binary staged on another machine or arch would be copied into every
        // user's ~/.wmux/hooks/ and fail on each hook event.
        const staged = JSON.parse(fs.readFileSync(path.join(resourcesDir, 'native-hooks', 'manifest.json'), 'utf8'));
        const wanted = `${targetPlatform ?? process.platform}-${targetArch ?? process.arch}`;
        if (`${staged.platform}-${staged.arch}` !== wanted) {
          throw new Error(`[postPackage] dist/native-hooks is for ${staged.platform}-${staged.arch}, not ${wanted}; rerun scripts/build-native-hooks.mjs on the target`);
        }
      }
      if (shipsTerminalCore) {
        // Check the actual copied resource before signing changes Mach-O bytes.
        require('./scripts/verify-native-terminal-package.cjs').verifyIntegrity(
          path.join(resourcesDir, 'wmux-native'), targetPlatform, targetArch,
        );
      }
      const asarPath = path.join(resourcesDir, 'app.asar');
      const tempDir = path.join(resourcesDir, '_app_tmp');
      const unpackedDir = asarPath + '.unpacked';

      // 1. Extract existing asar
      console.log('[postPackage] Extracting asar...');
      asar.extractAll(asarPath, tempDir);

      // 2. Copy node-pty into extracted app
      const destNodePty = path.join(tempDir, 'node_modules', 'node-pty');
      console.log(`[postPackage] Copying node-pty...`);
      copyDirSync(path.join(__dirname, 'node_modules', 'node-pty'), destNodePty, isDebugSymbol);
      if (canPrune) pruneForeignPrebuilds(destNodePty, targetPlatform!, targetArch!);
      const srcAddonApi = path.join(__dirname, 'node_modules', 'node-addon-api');
      if (fs.existsSync(srcAddonApi)) {
        copyDirSync(srcAddonApi, path.join(tempDir, 'node_modules', 'node-addon-api'));
      }
      copyKoffiInto(path.join(tempDir, 'node_modules'));
      // Main keeps ws external to preserve its optional native-accelerator
      // requires. Forge omits node_modules, so ship its dependency-free JS
      // implementation explicitly, just like the other main externals.
      copyDirSync(path.join(__dirname, 'node_modules', 'ws'), path.join(tempDir, 'node_modules', 'ws'));

      // 3. Repack asar with native files unpacked
      console.log('[postPackage] Repacking asar...');
      fs.unlinkSync(asarPath);
      if (fs.existsSync(unpackedDir)) fs.rmSync(unpackedDir, { recursive: true });
      // node-pty의 네이티브 자산(prebuilds/ 안의 *.node + spawn-helper)만 asar
      // 밖으로 빼낸다. spawn-helper는 macOS에서 셸을 fork/exec하는 바이너리라
      // asar에 갇히면 실행 불가("posix_spawnp failed")다.
      //
      // 주의: lib/ 같은 JS는 unpack하지 말고 asar "안"에 둬야 한다. node-pty가
      // helperPath를 __dirname 기준으로 만든 뒤 `.replace('app.asar',
      // 'app.asar.unpacked')`로 unpacked 경로를 유도하는데, lib까지 unpack하면
      // __dirname에 이미 'app.asar.unpacked'가 들어가
      // 'app.asar.unpacked.unpacked'(ENOENT)로 망가진다. prebuilds만 unpack하면
      // lib는 가상 app.asar에 남아 replace가 정확히 'app.asar.unpacked'로 변환된다.
      // koffi's @koromix prebuild (.node) must also live outside the asar for
      // dlopen. Unpacking the whole (tiny) @koromix scope keeps the koffi
      // loader's __dirname-relative candidate valid through Electron's
      // asar → asar.unpacked dlopen redirect, same as node-pty's prebuilds.
      await asar.createPackageWithOptions(tempDir, asarPath, {
        unpack: '**/node_modules/{node-pty/prebuilds,@koromix}/**',
      });

      // 3a. Invalidate @electron/asar's in-memory header cache for this archive.
      //
      // @electron/asar memoizes parsed archive headers in a module-level
      // `filesystemCache` keyed by archive path. Step 1's `extractAll(asarPath)`
      // populated that cache with the ORIGINAL (pre-repack) header. The in-place
      // repack above overwrites app.asar on disk but does NOT refresh the cache,
      // so the cached entry now carries stale file offsets.
      //
      // `electron-forge make` runs packaging and the makers in ONE process, and
      // every `require('@electron/asar')` resolves to the same hoisted instance.
      // So the Linux maker-deb / maker-rpm chain (electron-installer-common's
      // readMetadata) later calls `asar.extractFile(asarPath, 'package.json')`
      // against this same stale cache — reading at the old offset, which now
      // lands inside the new archive's data section (bundled JS), and feeding
      // non-JSON bytes to JSON.parse:
      //   "Unexpected token ... is not valid JSON".
      // Windows (Squirrel) and macOS (DMG/ZIP) makers never read app.asar this
      // way, which is why the breakage was Linux-only (issue #159). Dropping the
      // cache entry forces the next reader to re-parse the freshly written header.
      asar.uncache(asarPath);

      // 4. Cleanup temp
      fs.rmSync(tempDir, { recursive: true });
      console.log('[postPackage] Done — node-pty bundled in asar.');

      // 5. Copy node-pty into daemon-bundle/node_modules so the detached daemon process can find it
      const daemonBundleDir = path.join(resourcesDir, 'daemon-bundle');
      if (fs.existsSync(daemonBundleDir)) {
        const daemonNodePty = path.join(daemonBundleDir, 'node_modules', 'node-pty');
        console.log('[postPackage] Copying node-pty for daemon-bundle...');
        copyDirSync(path.join(__dirname, 'node_modules', 'node-pty'), daemonNodePty, isDebugSymbol);
        if (canPrune) pruneForeignPrebuilds(daemonNodePty, targetPlatform!, targetArch!);
        copyKoffiInto(path.join(daemonBundleDir, 'node_modules'));
        console.log('[postPackage] Done — node-pty available for daemon.');
      }

      // 5a. The CLI requires koffi to put its output on the console (src/cli/consoleStdio.ts).
      // Without it the CLI quietly keeps garbled or lost output, so its absence fails the package.
      if (koffiPlatform === 'win32') {
        const cliBundleDir = path.join(resourcesDir, 'cli-bundle');
        if (!fs.existsSync(cliBundleDir)) {
          throw new Error(`[postPackage] ${cliBundleDir} missing — run \`npm run build:cli\` before packaging.`);
        }
        copyKoffiInto(path.join(cliBundleDir, 'node_modules'));
      }

      // 5b. The MCP broker hosts a session only for a peer the OS names
      // (src/mcp/brokerPeer.ts), read through koffi; without it the broker
      // refuses every session. Windows named pipes give no peer pid yet.
      // On Windows, browser_repl puts its runner in a kill-on-close job through
      // koffi (src/daemon/paneJob.ts), so koffi is copied there too when
      // present; without it that job is off and the runner's tree kill remains.
      const mcpBundleDir = path.join(resourcesDir, 'mcp-bundle');
      if (koffiPlatform === 'win32' && koffiPresent && fs.existsSync(mcpBundleDir)) {
        copyKoffiInto(path.join(mcpBundleDir, 'node_modules'));
      }
      if (koffiPlatform !== 'win32') {
        if (!fs.existsSync(mcpBundleDir)) {
          throw new Error(`[postPackage] ${mcpBundleDir} missing — run \`npm run build:mcp\` before packaging.`);
        }
        if (!koffiPresent) {
          throw new Error(`[postPackage] koffi prebuilt missing (${koffiSrc} / ${koromixSrc}) — the MCP broker would refuse every session in this ${koffiPlatform}-${koffiArch} package.`);
        }
        copyKoffiInto(path.join(mcpBundleDir, 'node_modules'));
      }

      // 6. Remove .ps1 files from resources — NuGet 2.8 treats PowerShell files
      //    outside the 'tools' folder as errors, breaking Squirrel nupkg creation.
      //    Squirrel.Windows is the only maker that builds nupkgs, so this cleanup
      //    is meaningless on macOS / Linux and skipped there.
      if (process.platform === 'win32') {
        const removePsFiles = (dir: string) => {
          if (!fs.existsSync(dir)) return;
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            // Preserve .ps1 files in shell-hooks — they are runtime hook scripts, not NuGet tools
            if (entry.isDirectory()) {
              if (entry.name === 'shell-hooks') continue;
              removePsFiles(full);
            }
            else if (entry.name.endsWith('.ps1')) {
              fs.unlinkSync(full);
              console.log(`[postPackage] Removed ${path.relative(outputPath, full)}`);
            }
          }
        };
        removePsFiles(resourcesDir);
      }

      // 7. node-pty spawn-helper에 실행권한 부여 — app.asar.unpacked와
      //    daemon-bundle 양쪽 모두. 반드시 서명 "전"에 해야 한다.
      if (process.platform === 'darwin') {
        chmodSpawnHelpers(resourcesDir);
      }

      // 8. macOS 서명 + 노타라이즈 + 스테이플 — 반드시 위의 모든 파일 조작
      //    (asar 재패킹 + daemon-bundle node-pty 복사 + chmod)이 끝난 "뒤"에
      //    수행해야 서명이 깨지지 않는다. darwin이 아니거나 자격증명 없으면 no-op.
      if (appBundle) {
        await signMacAppIfConfigured(
          path.join(outputPath, appBundle),
          shipsTerminalCore ? path.join(resourcesDir, 'wmux-native') : undefined,
        );
      }
      if (shipsTerminalCore) {
        // The shipped manifest must describe the shipped binary, after signing.
        require('./scripts/verify-native-terminal-package.cjs').verifyIntegrity(
          path.join(resourcesDir, 'wmux-native'), targetPlatform, targetArch,
        );
        // Use the same Electron-as-Node runtime as the detached daemon, after
        // signing, and only the module/DLLs from this package. No running app or
        // user settings are touched. A broken native option must fail the build.
        const executable = appBundle
          ? path.join(outputPath, appBundle, 'Contents', 'MacOS', 'wmux')
          : path.join(outputPath, targetPlatform === 'win32' ? 'wmux.exe' : 'wmux');
        require('node:child_process').execFileSync(executable, [
          path.join(__dirname, 'scripts/verify-native-terminal-package.cjs'), resourcesDir,
        ], {
          cwd: outputPath, stdio: 'inherit', timeout: 30000,
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        });
      }
    },

    // Sign the DMG containers once the makers have produced them. ZIP artifacts
    // are skipped: they are not signable, and the .app they carry is already
    // signed and stapled from postPackage.
    //
    // Never throw. Forge builds every artifact before awaiting this hook, but a
    // rejected `make` fails the release job's build step, so the upload step
    // never runs and the ephemeral runner is discarded with the .dmg AND the
    // perfectly good .zip still on it. A transient Apple outage must not cost
    // the whole macOS release. Downgrade to a loud warning instead: the result
    // is an unsigned container, which is exactly what shipped before this hook
    // existed, and the .app inside is still signed, notarized, and stapled.
    postMake: async (_config, makeResults) => {
      for (const result of makeResults) {
        for (const artifact of result.artifacts) {
          if (!artifact.endsWith('.dmg')) continue;
          try {
            await signMacDmgIfConfigured(artifact);
          } catch (err) {
            console.warn(`[postMake] WARNING: DMG signing failed for ${path.basename(artifact)} — shipping it unsigned.`);
            console.warn(`[postMake] ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
      return makeResults;
    },
  },
  // Makers are filtered by host OS — electron-forge only invokes makers whose
  // platform matches the runtime, but keeping each one inside an explicit
  // `process.platform` guard makes the intent obvious and keeps Windows builds
  // strictly identical to the pre-port behavior. Linux deb/rpm makers and
  // macOS DMG/notarization land in Phases 2–3.
  makers: [
    ...(process.platform === 'win32'
      ? [
          new MakerSquirrel({
            name: 'wmux',
            setupExe: SQUIRREL_SETUP_EXE,
            setupIcon: './assets/icon.ico',
            iconUrl: 'https://raw.githubusercontent.com/openwong2kim/wmux/main/assets/icon.ico',
          }),
        ]
      : []),
    ...(process.platform === 'darwin'
      // MakerZIP backs the update.electronjs.org/darwin/ discovery feed and the
      // in-app ZIP self-update (Phase E); MakerDMG is the first-install download
      // UX (drag to /Applications). Keep BOTH.
      ? [new MakerZIP({}, ['darwin']), new MakerDMG({}, ['darwin'])]
      : []),
    ...(process.platform === 'linux'
      ? [
          new MakerDeb({
            options: {
              name: 'wmux',
              productName: 'wmux',
              categories: ['Utility', 'Development'],
              // Without this the installer ships its bundled Electron logo as
              // /usr/share/pixmaps/wmux.png, which GNOME shows in the dock.
              icon: './assets/icon.png',
              // The default lists ALSA only under Recommends, which --no-install-recommends and minimal images skip.
              depends: ['libasound2t64 | libasound2'],
            },
          }),
          new MakerRpm({
            options: {
              name: 'wmux',
              productName: 'wmux',
              categories: ['Utility', 'Development'],
              // Without this the installer ships its bundled Electron logo as
              // /usr/share/pixmaps/wmux.png, which GNOME shows in the dock.
              icon: './assets/icon.png',
              // The default requires no ALSA at all, so minimal installs lack libasound.so.2.
              requires: ['(alsa-lib or libasound2)'],
            },
          }),
          // AppImage: distro-independent single-file portable binary (like the
          // Windows .exe). @reforged/maker-appimage is a third-party maker
          // (no official Forge AppImage maker). Linux-guarded, so Windows/macOS
          // builds never instantiate it.
          new MakerAppImage({
            options: {
              name: 'wmux',
              productName: 'wmux',
              categories: ['Utility', 'Development'],
              icon: './assets/icon.png',
            },
          }),
        ]
      : []),
  ],
  plugins: [
    new AutoUnpackNativesPlugin({}),
    new VitePlugin({
      build: [
        {
          entry: 'src/main/index.ts',
          config: 'vite.main.config.ts',
          target: 'main',
        },
        {
          // package.json "main": turns on the compile cache, then loads the
          // bundle above. Built apart from it, or the cache would cover nothing.
          entry: 'src/main/start.ts',
          config: 'vite.main.config.ts',
          target: 'main',
        },
        {
          entry: 'src/preload/preload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          // The quick-launch composer's own, minimal preload (sandboxed window).
          entry: 'src/preload/quickLaunchPreload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
      ],
      renderer: [
        {
          name: 'main_window',
          config: 'vite.renderer.config.ts',
        },
      ],
    }),
    new FusesPlugin({
      version: FuseVersion.V1,
      // Required: daemon process uses ELECTRON_RUN_AS_NODE=1 to spawn
      // a detached Node.js process from wmux.exe. Acceptable for a terminal
      // multiplexer that already executes arbitrary shell commands.
      // Documented in README §6 + docs/SECURITY.md §1.4 — keep in sync.
      [FuseV1Options.RunAsNode]: true,
      // 서명된 빌드에서만 쿠키 암호화를 켠다. macOS os_crypt는 keychain에서 암호화
      // 키를 읽는데, 미서명(로컬 dev/UNSIGNED) 바이너리는 hardened runtime 자격이
      // 없어 keychain 접근이 거부된다(errSecAuthFailed -25293, 매 실행 콘솔 에러).
      // Apple 자격증명 3개가 모두 있는 정식 빌드에서만 활성화한다.
      [FuseV1Options.EnableCookieEncryption]: Boolean(
        process.env.APPLE_TEAM_ID && process.env.APPLE_ID && process.env.APPLE_APP_SPECIFIC_PASSWORD,
      ),
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
      // Disabled: postPackage hook repacks asar (for node-pty), which changes the hash.
      // Enabling this causes FATAL integrity check failure at runtime.
      // Documented in docs/SECURITY.md §1.4 — keep in sync.
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: false,
      [FuseV1Options.OnlyLoadAppFromAsar]: true,
    }),
  ],
};

export default config;
