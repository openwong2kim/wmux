import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { nativeTerminalTarget } from './lib/native-terminal-targets.mjs';
import { fingerprint, isFresh, writeStamp } from './lib/build-stamp.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(import.meta.url);
const cli = path.join(path.dirname(require.resolve('@napi-rs/cli/package.json')), require('@napi-rs/cli/package.json').bin.napi);
const { target, binary } = nativeTerminalTarget(process.platform, process.arch);

// `release` (the default) is what ships. `dev-fast` (Cargo.toml) is for local
// `npm start`: no fat LTO, incremental. Pick it with --profile dev-fast or
// WMUX_TERMINAL_CORE_PROFILE; --force rebuilds even when nothing changed.
const argv = process.argv.slice(2);
const flagAt = argv.indexOf('--profile');
const profile = (flagAt >= 0 ? argv[flagAt + 1] : process.env.WMUX_TERMINAL_CORE_PROFILE) || 'release';
if (!['release', 'dev-fast'].includes(profile)) throw new Error(`Unknown terminal-core profile: ${profile}`);
const force = argv.includes('--force');
// package/make: a release core staged with no stamp (the CI artifact, or one
// built before the stamps) is packaged as it is, as before.
const reuseStaged = argv.includes('--reuse-staged');

// Nothing to do when the crate, its toolchain and the profile are unchanged:
// skips cargo, the license scan and the hash, not just the compile.
const stageDir = path.join(root, 'dist/wmux-native');
// Outside dist/wmux-native: that whole directory is packaged.
const stampFile = path.join(root, 'dist/.build-stamps/native-terminal');
if (!force && reuseStaged && profile === 'release' && !fs.existsSync(stampFile) && stagedReleaseCore()) {
  console.log('build-native-terminal: packaging the staged release core (no build stamp); --force to rebuild');
  process.exit(0);
}

/** A complete release core for this target in the stage, its binary matching the manifest. */
function stagedReleaseCore() {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(stageDir, 'manifest.json'), 'utf8'));
    if (manifest.profile !== undefined || manifest.target !== target || manifest.binary !== binary) return false;
    if (!['index.cjs', 'THIRD_PARTY_NOTICES'].every((f) => fs.existsSync(path.join(stageDir, f)))) return false;
    return crypto.createHash('sha256').update(fs.readFileSync(path.join(stageDir, binary))).digest('hex') === manifest.sha256;
  } catch {
    return false;
  }
}

const rustc = execFileSync('rustc', ['--version', '--verbose'], { encoding: 'utf8' });
const stampKey = fingerprint(root, [
  'core/wmux-term/src', 'core/wmux-term/vendor', 'core/wmux-term/Cargo.toml', 'core/wmux-term/Cargo.lock',
  'core/wmux-term/build.rs', 'scripts/build-native-terminal.mjs', 'scripts/generate-rust-unicode11.mjs',
  'scripts/lib/native-terminal-targets.mjs', 'node_modules/@napi-rs/cli/package.json',
  'node_modules/@xterm/addon-unicode11/src/UnicodeV11.ts',
], [target, profile, rustc, process.env.RUSTFLAGS ?? '', process.env.CARGO_ENCODED_RUSTFLAGS ?? '']);
// Everything packaging checks for in the stage, and the build output tests
// load through WMUX_TERMINAL_CORE_MODULE.
const staged = [
  ...['manifest.json', binary, 'index.cjs', 'THIRD_PARTY_NOTICES'].map((file) => path.join(stageDir, file)),
  ...['index.cjs', binary].map((file) => path.join(root, 'core/wmux-term/dist/native-core', file)),
];
if (!force && isFresh(stampFile, stampKey, staged)) {
  console.log(`build-native-terminal: up to date (${profile}); --force to rebuild`);
  process.exit(0);
}

// A build that dies half-way must not leave a stamp that vouches for it.
fs.rmSync(stampFile, { force: true });
execFileSync(process.execPath, ['scripts/generate-rust-unicode11.mjs', '--check'], { cwd: root, stdio: 'inherit' });
execFileSync(process.execPath, [cli, 'build', '--manifest-path', './Cargo.toml', '--features', 'native-core',
  '--target', target, '--output-dir', './dist/native-core', '--platform',
  ...(profile === 'release' ? ['--release'] : ['--profile', profile]), '--js', 'index.cjs', '--dts', 'index.d.ts'],
{ cwd: path.join(root, 'core/wmux-term'), stdio: 'inherit' });

const output = path.join(root, 'core/wmux-term/dist/native-core');
const stage = stageDir;
fs.mkdirSync(stage, { recursive: true });
fs.copyFileSync(path.join(output, binary), path.join(stage, binary));
// The packaged loader only loads its adjacent, explicitly selected binary.
fs.writeFileSync(path.join(stage, 'index.cjs'), `if(process.platform!==${JSON.stringify(process.platform)}||process.arch!==${JSON.stringify(process.arch)})throw Error('Native terminal target mismatch');\nmodule.exports=require('./${binary}');\n`);
const metadata = JSON.parse(execFileSync('cargo', ['metadata', '--manifest-path', 'core/wmux-term/Cargo.toml', '--format-version', '1', '--features', 'native-core', '--filter-platform', target], { cwd: root, encoding: 'utf8' }));
const notices = [];
for (const pkg of metadata.packages) {
  const directory = path.dirname(pkg.manifest_path);
  const files = fs.readdirSync(directory).filter(name => /^(LICENSE|LICENCE|COPYING|NOTICE)([.-]|$)/i.test(name));
  notices.push(`${pkg.name} ${pkg.version}\nSPDX: ${pkg.license ?? 'See license file'}\n${pkg.repository ?? ''}\n`);
  for (const file of files) if (fs.statSync(path.join(directory, file)).isFile()) notices.push(fs.readFileSync(path.join(directory, file), 'utf8'));
}
fs.writeFileSync(path.join(stage, 'THIRD_PARTY_NOTICES'), notices.join('\n\n--------------------\n\n'));
// A non-release build says so, and packaging refuses it (verify-native-terminal-package.cjs).
fs.writeFileSync(path.join(stage, 'manifest.json'), JSON.stringify({ abi: 1, platform: process.platform, arch: process.arch, target, binary,
  ...(profile === 'release' ? {} : { profile }),
  sha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(stage, binary))).digest('hex') }, null, 2) + '\n');
writeStamp(stampFile, stampKey, staged);
