// Build wmux-native (core/wmux-native) for the host and stage it as
// dist/native-hooks/, which forge.config.ts ships as resources/native-hooks/
// when present. Without a staged binary the package ships the Node bridge only
// and the hook installers keep writing `node <bridge>` entries.
//
//   node scripts/build-native-hooks.mjs
//
// The crate has no dependencies, so the stage holds the binary and a manifest
// naming the platform it was built for and a hash of the sources it was built
// from. forge refuses a stage for another platform, or from other sources than
// the checkout's.
//
// On Windows the staged exe also carries a version resource (stampVersionInfo)
// with package.json's version, so there the version is an input of the binary:
// the manifest records it, and forge refuses a stage stamped for another one.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

/** The Rust target for each platform wmux packages. Linux links musl
 *  statically: a glibc build needs the build host's glibc or newer, and the
 *  app itself runs on older distributions than the CI image. */
export const NATIVE_HOOKS_TARGETS = {
  'darwin-arm64': 'aarch64-apple-darwin',
  'darwin-x64': 'x86_64-apple-darwin',
  'linux-x64': 'x86_64-unknown-linux-musl',
  'linux-arm64': 'aarch64-unknown-linux-musl',
  'win32-x64': 'x86_64-pc-windows-msvc',
  'win32-arm64': 'aarch64-pc-windows-msvc',
};

export function nativeHooksBinary(platform) {
  return platform === 'win32' ? 'wmux-native.exe' : 'wmux-native';
}

/** The marker main.rs prints with --version; the installer matches it in the bytes. */
export const NATIVE_HOOKS_MARKER = 'wmux-managed: native-hooks';

/**
 * A hash of everything the binary is built from: the crate's src/ tree, the
 * files it compiles in (the flavour table and the Claude hook's, the Codex
 * bridges' and the statusline's pinned script hashes), Cargo.toml, Cargo.lock and .cargo/ (build flags such as the static
 * CRT). Paths are hashed with the bytes, so a moved or added file
 * changes it too.
 */
/**
 * Sources outside core/wmux-native that its main.rs includes by `#[path]`,
 * relative to the crate (the pane reaper's protocol and stop, shared with the
 * terminal core).
 */
export const NATIVE_HOOKS_SHARED_SOURCES = ['../wmux-term/src/pane_reaper_protocol.rs', '../wmux-term/src/pane_stop_plan.rs', '../wmux-term/src/pane_stop_win.rs'];

export function nativeHooksSourceHash(root) {
  const crate = path.join(root, 'core', 'wmux-native');
  const files = ['flavours.json', 'claude-hook.ported-from.sha256', 'statusline.ported-from.sha256', 'Cargo.toml', 'Cargo.lock'];
  for (const rel of ['build.rs', 'codex.ported-from.sha256', ...NATIVE_HOOKS_SHARED_SOURCES]) {
    if (fs.existsSync(path.join(crate, ...rel.split('/')))) files.push(rel);
  }
  const walk = (rel) => {
    for (const entry of fs.readdirSync(path.join(crate, rel), { withFileTypes: true })) {
      const child = path.posix.join(rel, entry.name);
      if (entry.isDirectory()) walk(child);
      else files.push(child);
    }
  };
  walk('src');
  if (fs.existsSync(path.join(crate, '.cargo'))) walk('.cargo');
  const hash = createHash('sha256');
  for (const rel of files.sort()) {
    hash.update(`${rel}\0`).update(fs.readFileSync(path.join(crate, ...rel.split('/')))).update('\0');
  }
  return hash.digest('hex');
}

const readPackage = (root) => JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

/** Why `stageDir` must not be packaged from this checkout, or null when it may. */
export function nativeHooksStageProblem(root, stageDir) {
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(stageDir, 'manifest.json'), 'utf8'));
  } catch (error) {
    return `${stageDir} has no readable manifest (${error}); rerun node scripts/build-native-hooks.mjs`;
  }
  if (manifest.sourceHash !== nativeHooksSourceHash(root)) {
    return `${stageDir} was built from other sources than core/wmux-native in this checkout; rerun node scripts/build-native-hooks.mjs`;
  }
  if (manifest.platform === 'win32') {
    const { version } = readPackage(root);
    if (manifest.version !== version) {
      return `${stageDir} is stamped for version ${manifest.version}, not ${version}; rerun node scripts/build-native-hooks.mjs`;
    }
  }
  return null;
}

/**
 * Give a Windows exe the version resource wmux.exe has: @electron/packager
 * stamps that one with package.json's version, verbatim, as ProductVersion and
 * FileVersion (a prerelease too: `4.21.0-beta.1`), and with the author as
 * CompanyName. LegalCopyright is LICENSE's line: wmux.exe still carries
 * Electron's own, which is not this binary's. SignPath checks ProductName and
 * ProductVersion before it signs. Run it before signing: any later change
 * breaks the signature.
 */
export async function stampVersionInfo(exe, { version, company, copyright }) {
  // A dev dependency only this step needs: forge.config.ts and the Linux
  // server build load this module without it.
  const { NtExecutable, NtExecutableResource, Resource } = await import('resedit');
  const image = NtExecutable.from(fs.readFileSync(exe));
  const resources = NtExecutableResource.from(image);
  const language = { lang: 1033, codepage: 1200 };
  const info = Resource.VersionInfo.create({
    lang: language.lang,
    // VS_FFI_FILEFLAGSMASK, VOS_NT_WINDOWS32, VFT_APP
    fixedInfo: { fileFlagsMask: 0x3f, fileOS: 0x40004, fileType: 1 },
    strings: [],
  });
  // The numeric fields, parsed as packager does. The setters also write the
  // strings as a.b.c.d, so the exact strings go in after them.
  const [major, minor, patch, revision = 0] = version.split('.').map((part) => parseInt(part, 10));
  info.setFileVersion(major, minor, patch, revision, language.lang);
  info.setProductVersion(major, minor, patch, revision, language.lang);
  info.setStringValues(language, {
    CompanyName: company,
    FileDescription: 'wmux native helper',
    FileVersion: version,
    InternalName: 'wmux-native',
    LegalCopyright: copyright,
    OriginalFilename: nativeHooksBinary('win32'),
    ProductName: 'wmux',
    ProductVersion: version,
  });
  info.outputToResourceEntries(resources.entries);
  resources.outputResource(image);
  fs.writeFileSync(exe, Buffer.from(image.generate()));
}

/** What the staged binary must answer: the ownership marker, and the first
 *  words of each self-test the installers probe for. */
const SELF_TESTS = [
  [['--version'], NATIVE_HOOKS_MARKER],
  [['--self-test'], 'wmux-claude-hook protocol '],
  [['codex', '--self-test'], 'wmux-codex protocol '],
  [['statusline', '--self-test'], 'wmux-statusline protocol '],
  [['mcp-shim', '--self-test'], 'wmux-mcp-shim protocol '],
];

async function main() {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const crate = path.join(root, 'core', 'wmux-native');
  const target = NATIVE_HOOKS_TARGETS[`${process.platform}-${process.arch}`];
  if (!target) throw new Error(`No native hooks target for ${process.platform}-${process.arch}`);
  const binary = nativeHooksBinary(process.platform);

  // Not installed with a minimal toolchain; a no-op once it is.
  if (target.endsWith('-musl')) execFileSync('rustup', ['target', 'add', target], { stdio: 'inherit' });
  // Run from the crate so its .cargo/config.toml applies (static CRT on Windows).
  execFileSync('cargo', ['build', '--release', '--locked', '--target', target], { cwd: crate, stdio: 'inherit' });
  const built = path.join(crate, 'target', target, 'release', binary);

  const stage = path.join(root, 'dist', 'native-hooks');
  fs.mkdirSync(stage, { recursive: true });
  for (const name of fs.readdirSync(stage)) fs.unlinkSync(path.join(stage, name));
  const staged = path.join(stage, binary);
  fs.copyFileSync(built, staged);
  fs.chmodSync(staged, 0o755);
  const manifest = { platform: process.platform, arch: process.arch, target, binary, sourceHash: nativeHooksSourceHash(root) };
  if (process.platform === 'win32') {
    const { version, author } = readPackage(root);
    const copyright = fs.readFileSync(path.join(root, 'LICENSE'), 'utf8').match(/^Copyright .+$/m)[0].trim();
    await stampVersionInfo(staged, { version, company: author.name, copyright });
    manifest.version = version;
  }
  // On the staged file, the one that ships, not on cargo's output. The
  // manifest comes last: without it forge does not take the stage.
  for (const [args, expected] of SELF_TESTS) {
    const printed = execFileSync(staged, args, { encoding: 'utf8', timeout: 30_000 });
    if (!printed.includes(expected)) throw new Error(`${staged} ${args.join(' ')} lacks "${expected}": ${printed}`);
  }
  fs.writeFileSync(path.join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log(`[build-native-hooks] staged ${path.relative(root, staged)} (${target})`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) void main(); // no top-level await: forge require()s this module
