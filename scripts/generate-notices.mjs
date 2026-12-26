#!/usr/bin/env node
/**
 * Regenerate THIRD_PARTY_NOTICES from production dependencies.
 *
 * Resolves the production closure from package-lock.json (see
 * scripts/lib/prod-dependency-closure.mjs for why the lockfile rather than
 * `npm ls`), then reads each package's manifest + LICENSE +
 * NOTICE/ThirdPartyNotices files from node_modules. NOTICE preservation is
 * required by Apache 2.0 §4(d) for any package whose distribution includes
 * one (e.g. playwright-core carries a Puppeteer-derivation NOTICE that we
 * must propagate).
 *
 * Usage:
 *   node scripts/generate-notices.mjs                  # rewrite THIRD_PARTY_NOTICES
 *   node scripts/generate-notices.mjs --check          # exit 1 if the file is stale
 *   node scripts/generate-notices.mjs --stdout-digest  # sha256 of what it would write
 *
 * The output is a pure function of package-lock.json plus the LICENSE/NOTICE
 * files on disk — no wall-clock timestamp, no platform-dependent package set
 * — so --check is a usable CI gate. scripts/__tests__/generateNotices.os.test.mjs
 * runs it with the rest of the suite.
 *
 * Run via `npm run notices` after dependency changes.
 *
 * Intentionally zero external deps — package-lock.json + node:fs only — so
 * this script is self-contained and works in CI without extra installs.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readProdClosure } from './lib/prod-dependency-closure.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const NOTICES_PATH = join(ROOT, 'THIRD_PARTY_NOTICES');
const CHECK_ONLY = process.argv.slice(2).includes('--check');
// Lets the drift-guard test assert that two runs produce the same bytes without
// writing the file twice. Determinism is the load-bearing property here: if it
// regresses, --check flaps and a flaky guard gets deleted rather than fixed.
const DIGEST_ONLY = process.argv.slice(2).includes('--stdout-digest');

// Vendored LICENSE/NOTICE files ship with mixed line endings (several are CRLF).
// Emitting them verbatim would bake CRLF into an otherwise-LF file and break the
// --check compare, which has to normalize the checkout side (core.autocrlf=true
// on Windows). Normalize on the way in so the generated file is pure LF.
const lf = (text) => text.replace(/\r\n/g, '\n');

// --- Step 1: enumerate every production package (direct + transitive). ----------

// Electron Forge convention puts `electron` in devDependencies even though
// the Electron runtime binary itself ships with the application, so it is
// forced into the closure and gets its LICENSE into the notices file.
const { packages: closure, unresolved } = readProdClosure({ root: ROOT, alwaysInclude: ['electron'] });

console.error(`[notices] ${closure.length} unique production packages in the lockfile closure.`);
if (unresolved.length) {
  console.error(`[notices] WARN: ${unresolved.length} dependency edges did not resolve in the lockfile:`);
  for (const u of unresolved) console.error(`  - ${u}`);
}

// --- Step 2: read each package's manifest + LICENSE from its lockfile path. -----

function readLicenseText(pkgDir) {
  const candidates = readdirSync(pkgDir).filter((f) => {
    const lower = f.toLowerCase();
    return (
      lower === 'license' ||
      lower === 'license.md' ||
      lower === 'license.txt' ||
      lower === 'license-mit' ||
      lower === 'license-apache' ||
      lower === 'license-mit.txt' ||
      lower === 'copying' ||
      lower === 'copying.txt' ||
      lower === 'unlicense' ||
      lower.startsWith('license.')
    );
  });
  if (candidates.length === 0) return null;
  // Prefer plain LICENSE / LICENSE.md / LICENSE.txt in that order. The name
  // tiebreak matters: readdirSync order is filesystem-dependent, so without it
  // a package shipping both COPYING and LICENSE-MIT could pick a different file
  // per machine and make the --check drift guard flap.
  const priority = ['license', 'license.md', 'license.txt'];
  candidates.sort((a, b) => {
    const ai = priority.indexOf(a.toLowerCase());
    const bi = priority.indexOf(b.toLowerCase());
    return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi) || a.localeCompare(b);
  });
  try {
    return lf(readFileSync(join(pkgDir, candidates[0]), 'utf8')).trim();
  } catch {
    return null;
  }
}

// Apache 2.0 4(d) requires that NOTICE files shipped with a package be
// preserved in derivative-work distributions. We pull both:
//   - NOTICE / NOTICE.txt / NOTICE.md — the canonical Apache attribution file
//   - ThirdPartyNotices.txt / THIRD_PARTY_NOTICES (case-insensitive) — common
//     in Microsoft-authored packages (e.g. playwright-core) where vendored
//     sub-dependencies are not separate npm packages and therefore would not
//     appear in our own lockfile walk
//   - lib/*.LICENSE — per-bundle sidecars, for the same vendored code
// All are returned concatenated when present; either may be null.
function readNoticeText(pkgDir) {
  let files;
  try {
    files = readdirSync(pkgDir);
  } catch {
    return null;
  }
  const noticeCandidates = files.filter((f) => {
    const lower = f.toLowerCase();
    return (
      lower === 'notice' ||
      lower === 'notice.txt' ||
      lower === 'notice.md' ||
      lower === 'thirdpartynotices.txt' ||
      lower === 'thirdpartynotices.md' ||
      lower === 'third_party_notices' ||
      lower === 'third_party_notices.txt' ||
      lower === 'third_party_notices.md'
    );
  });
  // A package that bundles its dependencies into files under lib/ can keep
  // their notices beside each bundle as a `<bundle>.LICENSE` sidecar
  // (playwright-core since 1.65); those are what ship in our MCP chunk.
  let sidecars = [];
  try {
    sidecars = readdirSync(join(pkgDir, 'lib'))
      .filter((f) => f.endsWith('.LICENSE'))
      .sort()
      .map((f) => `lib/${f}`);
  } catch {
    // no lib/ folder
  }
  if (noticeCandidates.length === 0 && sidecars.length === 0) return null;
  // Stable ordering: NOTICE first, ThirdPartyNotices second.
  noticeCandidates.sort((a, b) => {
    const aIsNotice = a.toLowerCase().startsWith('notice');
    const bIsNotice = b.toLowerCase().startsWith('notice');
    if (aIsNotice && !bIsNotice) return -1;
    if (!aIsNotice && bIsNotice) return 1;
    return a.localeCompare(b);
  });
  const parts = [];
  for (const f of [...noticeCandidates, ...sidecars]) {
    try {
      const body = lf(readFileSync(join(pkgDir, f), 'utf8')).trim();
      if (!body) continue;
      parts.push(`--- ${f} ---\n${body}`);
    } catch {
      // best-effort — skip unreadable
    }
  }
  return parts.length ? parts.join('\n\n') : null;
}

function normalizeAuthor(author) {
  if (!author) return null;
  if (typeof author === 'string') return author;
  if (typeof author === 'object') {
    const parts = [author.name, author.email && `<${author.email}>`, author.url && `(${author.url})`].filter(Boolean);
    return parts.join(' ') || null;
  }
  return null;
}

function normalizeRepository(repo) {
  if (!repo) return null;
  if (typeof repo === 'string') return repo;
  if (typeof repo === 'object' && repo.url) return repo.url.replace(/^git\+/, '').replace(/\.git$/, '');
  return null;
}

// A package whose lockfile entry carries `os`/`cpu` constraints exists on disk
// on exactly one platform, so reading anything from its installed copy would
// make this file differ between a macOS dev machine and the Windows CI runner.
// These entries are therefore rendered from lockfile metadata only, on every
// platform. Nothing is lost in practice: npm platform-binary siblings carry the
// same license as the parent package that declares them as optionalDependencies,
// and the parent IS installed everywhere, so its full text is emitted above.
const PLATFORM_VARIANT_NOTE =
  '(Platform-specific binary package. It is installed only on its target OS/CPU, so its\n' +
  'license text is not read from this checkout; the license identifier above is taken from\n' +
  'package-lock.json. The full terms are those of the parent package that declares this\n' +
  'package as an optional dependency — see that entry in this file.)';

const packages = [];
const missing = [];
for (const entry of closure) {
  const { name, version, dir, declaredLicense, platformConstrained } = entry;

  if (platformConstrained) {
    packages.push({
      name,
      version,
      license: declaredLicense || 'UNKNOWN',
      author: null,
      repository: null,
      homepage: null,
      licenseText: PLATFORM_VARIANT_NOTE,
      noticeText: null,
    });
    continue;
  }

  if (!dir) {
    missing.push(`${name}@${version} (expected at ${entry.lockPath})`);
    continue;
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  } catch {
    missing.push(`${name}@${version} (manifest unreadable)`);
    continue;
  }
  packages.push({
    name,
    version,
    license:
      manifest.license ||
      (Array.isArray(manifest.licenses) ? manifest.licenses.map((l) => l.type || l).join(', ') : null) ||
      declaredLicense ||
      'UNKNOWN',
    author: normalizeAuthor(manifest.author),
    repository: normalizeRepository(manifest.repository),
    homepage: manifest.homepage || null,
    licenseText: readLicenseText(dir),
    noticeText: readNoticeText(dir),
  });
}

if (missing.length) {
  console.error(`[notices] WARN: ${missing.length} packages could not be located on disk:`);
  for (const m of missing) console.error(`  - ${m}`);
}

// --- Step 3: emit THIRD_PARTY_NOTICES ---------------------------------------------

const SEP = '='.repeat(80);
const lines = [];
lines.push('This file contains third-party notices for software bundled with wmux.');
lines.push('');
lines.push('wmux itself is distributed under the MIT License (see LICENSE).');
lines.push('The packages listed below are bundled with the wmux application or');
lines.push('its MCP server and retain their own license terms.');
lines.push('');
lines.push(`Generated from the package-lock.json production closure (transitive included,`);
lines.push(`every platform variant of platform-specific packages included).`);
// Deliberately no "last regenerated" date: this file is byte-compared against a
// fresh run by scripts/__tests__/generateNotices.os.test.mjs, and a wall-clock
// stamp would make that guard fail every day. Git history records when it moved.
lines.push(`Total packages: ${packages.length}`);
lines.push('');
lines.push('Regenerate with: `npm run notices`');
lines.push('');
lines.push(SEP);
lines.push('');

for (const p of packages) {
  lines.push(`${p.name}@${p.version}`);
  lines.push(`License: ${p.license}`);
  if (p.author) lines.push(`Author: ${p.author}`);
  if (p.repository) lines.push(`Repository: ${p.repository}`);
  else if (p.homepage) lines.push(`Homepage: ${p.homepage}`);
  lines.push('');
  if (p.licenseText) {
    lines.push(p.licenseText);
  } else {
    lines.push(`(No LICENSE file shipped with this package. See ${p.repository || p.homepage || 'package source'} for full terms.)`);
  }
  // Apache 2.0 §4(d): NOTICE files (and Microsoft-style ThirdPartyNotices)
  // must be preserved in derivative-work distributions. Emitted after the
  // LICENSE text so a single grep-able section per package stays intact.
  if (p.noticeText) {
    lines.push('');
    lines.push('--- ATTRIBUTION NOTICES (preserved per Apache 2.0 §4(d) or equivalent) ---');
    lines.push(p.noticeText);
  }
  lines.push('');
  lines.push(SEP);
  lines.push('');
}

// Adapted connector UI utilities (MIT), bundled outside npm.
lines.push('LibreChat connector utilities and catalog behavior');
lines.push('Source: https://github.com/LibreChat-AI/LibreChat/tree/e081b566a42d3a83b8102157bd7806cf4ff63b17');
lines.push('Copied function: normalizeUrl from client/src/components/SidePanel/MCPBuilder/MCPServerDialog/utils/urlUtils.ts');
lines.push('Local file: src/shared/connectorUrl.ts (function behavior unchanged; attribution added).');
lines.push('Behavior reference: client/src/components/SidePanel/MCPBuilder/MCPBuilderPanel.tsx');
lines.push('Local adaptation: src/renderer/components/Connectors/ConnectorsPage.tsx (wmux navigation, state, IPC and i18n).');
lines.push('No LibreChat OAuth or token-storage implementation is included in this adaptation.');
lines.push(lf(readFileSync(join(ROOT, 'src/renderer/components/Connectors/LICENSE.LibreChat'), 'utf8')).trim());
lines.push(SEP);

// --- Step 4: emit bundled fonts ---------------------------------------------
// Fonts are shipped in the renderer via @font-face (see styles/globals.css),
// not as npm dependencies, so they are enumerated here from their committed
// LICENSE-*.txt files. This keeps the SIL Open Font License attribution in the
// notices across every regeneration. Keep in sync with the @font-face block.
const FONTS_DIR = join(ROOT, 'src/renderer/assets/fonts');
const BUNDLED_FONTS = [
  { name: 'Inter', file: 'LICENSE-Inter.txt', repo: 'https://github.com/rsms/inter' },
  { name: 'Cascadia Code', file: 'LICENSE-CascadiaCode.txt', repo: 'https://github.com/microsoft/cascadia-code' },
  { name: 'JetBrains Mono', file: 'LICENSE-JetBrainsMono.txt', repo: 'https://github.com/JetBrains/JetBrainsMono' },
  { name: 'Fira Code', file: 'LICENSE-FiraCode.txt', repo: 'https://github.com/tonsky/FiraCode' },
  { name: 'JetBrainsMonoHangul', file: 'LICENSE-JetBrainsMonoHangul.txt', repo: 'https://github.com/Jhyub/JetBrainsMonoHangul' },
  { name: 'Geist', file: 'LICENSE-Geist.txt', repo: 'https://github.com/vercel/geist-font' },
  { name: 'Figtree', file: 'LICENSE-Figtree.txt', repo: 'https://github.com/erikdkennedy/figtree' },
  { name: 'IBM Plex Sans', file: 'LICENSE-IBMPlexSans.txt', repo: 'https://github.com/IBM/plex' },
  { name: 'Pretendard (Hangul subset, renamed "wmux Hangul")', file: 'LICENSE-Pretendard.txt', repo: 'https://github.com/orioncactus/pretendard' },
];
lines.push('BUNDLED FONTS');
lines.push('');
lines.push('The fonts below are bundled in the renderer via @font-face and are not');
lines.push('npm packages. Each is distributed under the SIL Open Font License 1.1;');
lines.push('the full license text (including the original copyright line) follows.');
lines.push('');
lines.push(SEP);
lines.push('');
let fontCount = 0;
for (const f of BUNDLED_FONTS) {
  lines.push(f.name);
  lines.push('License: SIL Open Font License 1.1');
  lines.push(`Repository: ${f.repo}`);
  lines.push('');
  const licPath = join(FONTS_DIR, f.file);
  if (existsSync(licPath)) {
    lines.push(lf(readFileSync(licPath, 'utf8')).trimEnd());
    fontCount++;
  } else {
    lines.push(`(LICENSE file ${f.file} not found — run after the font is committed.)`);
  }
  lines.push('');
  lines.push(SEP);
  lines.push('');
}

// --- Step 4b: emit native components compiled into the bundled helpers -------
// The Windows computer-use helper (native/computer-use-windows) is published
// with .NET NativeAOT, so the .NET runtime libraries are compiled into the exe,
// and so is the Win32 interop code CsWin32 generates from the Win32 metadata.
// None of them is an npm package, so their upstream license files are committed
// in native/computer-use-windows/licenses and reproduced verbatim. A missing
// file throws rather than leaving a hollow entry. When release.yml's `dotnet-version: 10.0.x` or
// the CsWin32 version in the helper's csproj moves, refetch these files at the
// new tag. v71.0.14-preview is the Win32 metadata CsWin32 0.3.335 depends on.
//
// The repo-root global.json pins the .NET SDK to HELPER_DOTNET_SDK with
// rollForward disabled, and release.yml and ci.yml install it from that file,
// so the runtime compiled into the helper is exactly the v10.0.14 runtime
// these files come from (generateNotices.os.test.mjs fails when they differ).
// Bump global.json, this version, the tag and the files together.
//
// License basis: NativeAOT compiles the helper from the runtime packs
// Microsoft.NETCore.App.Runtime.win-x64 and runtime.win-x64.Microsoft.DotNet.
// ILCompiler (with Microsoft.DotNet.ILCompiler), win-arm64 in place of win-x64
// in an ARM64 build, whose NuGet license expression
// is MIT at 10.0.14. Microsoft's Windows license page (dotnet/core
// license-information-windows.md) puts coreclr.dll and runtimes inside
// single-file publishes under the .NET Library License, for the Windows Error
// Reporting telemetry in src/coreclr/vm/dwreport.cpp. That file belongs to the
// CoreCLR VM, which NativeAOT does not use; the helper ships no coreclr.dll.
const HELPER_DOTNET_SDK = '10.0.403';
const HELPER_LICENSES_DIR = join(ROOT, 'native/computer-use-windows/licenses');
const HELPER_COMPONENTS = [
  {
    name: '.NET Runtime',
    license: 'MIT License',
    source: 'https://github.com/dotnet/runtime/tree/v10.0.14 (LICENSE.TXT, THIRD-PARTY-NOTICES.TXT)',
    what:
      `The .NET runtime libraries, compiled into the helper by NativeAOT (.NET SDK\n` +
      `${HELPER_DOTNET_SDK}, runtime 10.0.14) from the MIT-licensed runtime packs\n` +
      'Microsoft.NETCore.App.Runtime.win-x64 and\n' +
      'runtime.win-x64.Microsoft.DotNet.ILCompiler (win-arm64 in an ARM64 build).',
    licenseFile: 'LICENSE-DotNetRuntime.txt',
    noticesFile: 'THIRD-PARTY-NOTICES-DotNetRuntime.txt',
  },
  {
    name: 'CsWin32 (C#/Win32 Interop Projection)',
    license: 'MIT License',
    source: 'https://github.com/microsoft/CsWin32/tree/v0.3.335 (LICENSE)',
    what:
      'A build-time source generator. The helper contains the Win32 interop\n' +
      'code it generated; the generator itself is not shipped.',
    licenseFile: 'LICENSE-CsWin32.txt',
  },
  {
    name: 'Win32 metadata',
    license: 'MIT License',
    source: 'https://github.com/microsoft/win32metadata/tree/v71.0.14-preview (LICENSE)',
    what:
      'The Win32 API metadata (Microsoft.Windows.SDK.Win32Metadata\n' +
      '71.0.14-preview) from which CsWin32 generated the helper\'s interop code.',
    licenseFile: 'LICENSE-Win32Metadata.txt',
  },
];
lines.push('NATIVE COMPONENTS COMPILED INTO BUNDLED HELPERS');
lines.push('');
lines.push('These apply to the Windows build only. The Windows installer ships');
lines.push('resources/computer-use-windows/wmux-computer-use.exe, built with .NET');
lines.push('NativeAOT: the .NET runtime libraries are compiled into the exe, and so is');
lines.push('Win32 interop code generated by CsWin32 from the Win32 metadata. Each');
lines.push('license file below is reproduced verbatim from the upstream tag named.');
lines.push('');
lines.push(SEP);
lines.push('');
for (const c of HELPER_COMPONENTS) {
  lines.push(c.name);
  lines.push(`License: ${c.license}`);
  lines.push(`Source: ${c.source}`);
  lines.push('');
  lines.push(c.what);
  lines.push('');
  lines.push(lf(readFileSync(join(HELPER_LICENSES_DIR, c.licenseFile), 'utf8')).trimEnd());
  if (c.noticesFile) {
    lines.push('');
    lines.push(`--- ${c.name} THIRD-PARTY-NOTICES.TXT ---`);
    lines.push(lf(readFileSync(join(HELPER_LICENSES_DIR, c.noticesFile), 'utf8')).trimEnd());
  }
  lines.push('');
  lines.push(SEP);
  lines.push('');
}

// The macOS computer-use helper bundle nests the agent-desktop binary, built
// from native/agent-desktop (vendored unmodified; its VENDOR.md names the
// upstream commit). Its own LICENSE is reproduced, then the license files of
// every Rust crate it is built from, as scripts/gen-agent-desktop-crates.mjs
// committed them from Cargo.lock across every target, so this step reads the
// same file on every OS. Rerun that script whenever the vendored tree moves.
const AGENT_DESKTOP_DIR = join(ROOT, 'native/agent-desktop');
const agentDesktopCommit = /Upstream commit: `([0-9a-f]{40})`/.exec(readFileSync(join(AGENT_DESKTOP_DIR, 'VENDOR.md'), 'utf8'))?.[1];
const agentDesktopVersion = /\[workspace\.package\][^[]*?\nversion\s*=\s*"([^"]+)"/.exec(readFileSync(join(AGENT_DESKTOP_DIR, 'Cargo.toml'), 'utf8'))?.[1];
if (!agentDesktopCommit || !agentDesktopVersion) throw new Error('native/agent-desktop: VENDOR.md or Cargo.toml does not name the upstream commit and version');
lines.push('NATIVE COMPONENTS IN THE MACOS COMPUTER-USE HELPER');
lines.push('');
lines.push('These apply to the macOS build only. The macOS app ships');
lines.push('resources/computer-use-macos/wmux Computer Use.app, which contains the');
lines.push('agent-desktop binary built from native/agent-desktop and the Rust crates');
lines.push('compiled into it.');
lines.push('');
lines.push(SEP);
lines.push('');
lines.push('agent-desktop');
lines.push('License: Apache License 2.0');
lines.push(`Source: https://github.com/vercel-labs/agent-desktop/tree/${agentDesktopCommit} (LICENSE)`);
lines.push('');
lines.push(`agent-desktop ${agentDesktopVersion}, built unmodified from the commit above. The repository has no`);
lines.push('NOTICE file.');
lines.push('');
lines.push(lf(readFileSync(join(AGENT_DESKTOP_DIR, 'LICENSE'), 'utf8')).trimEnd());
lines.push('');
lines.push(SEP);
lines.push('');
lines.push(lf(readFileSync(join(ROOT, 'native/computer-use-macos/licenses/agent-desktop-crates.txt'), 'utf8')).trimEnd());
lines.push('');
lines.push(SEP);
lines.push('');

// --- Step 5: emit borrowed-source attributions ------------------------------
// Projects that are not npm dependencies but whose code or implementation
// approach was adapted into wmux. No package exists to enumerate, so the notice
// is listed here; each entry's `what` says whether code was taken, and the
// borrow sites carry a `mirrors <project> ...` or `Adapted from <project> ...`
// comment.
const BORROWED_SOURCES = [
  {
    name: 'wmux fork by wisdomLei',
    license: 'MIT License',
    repo: 'https://github.com/wisdomLei/wmux',
    copyright: 'Copyright (c) 2026 alei wisdom',
    what:
      'Simplified Chinese strings in src/renderer/i18n/locales/zh.ts were taken\n' +
      'from this fork\'s modifications where the English source string was\n' +
      'unchanged.',
  },
  {
    name: 'OpenAI Whisper',
    license: 'MIT License',
    repo: 'https://github.com/openai/whisper',
    copyright: 'Copyright (c) 2022 OpenAI',
    what:
      'Voice dictation runs the Whisper base model (its weights are MIT, in\n' +
      'onnx-community/whisper-base\'s ONNX conversion), which the owner downloads\n' +
      'on first use; no weights ship with wmux. Whisper\'s log-mel features and\n' +
      'greedy decoding were reimplemented in TypeScript in\n' +
      'src/renderer/dictation/whisper.ts; no code was copied. The tests\'\n' +
      'reference values were generated with openai-whisper\n' +
      '(scripts/dictation/gen-whisper-reference.py).',
  },
  {
    name: 'browser-use',
    license: 'MIT License',
    repo: 'https://github.com/browser-use/browser-use',
    copyright: 'Copyright (c) 2024 Gregor Zunic',
    what:
      'Browser-automation heuristics reimplemented in TypeScript: the nearest\n' +
      'file-input search around a clicked element, the scrollable-container\n' +
      'reporting rules, the page-readiness (empty / skeleton) statistics, and\n' +
      'the bounded iframe walk (depth and frame-count caps, visited-frame cycle\n' +
      'guard, rendered frames only) used by the snapshot frame graft.',
  },
  {
    name: 'Stagehand',
    license: 'MIT License',
    repo: 'https://github.com/browserbase/stagehand',
    copyright: 'Copyright (c) 2024 Browserbase, Inc.',
    what:
      'Chrome DevTools Protocol plumbing for cross-origin iframes,\n' +
      'reimplemented in TypeScript: the auto-attach / attach-to-target pattern\n' +
      'for out-of-process frame targets, and the frame-owning-session helper —\n' +
      'the idea that a frame is read over a CDP session bound to its own\n' +
      'target rather than through the page session. No selector-resolution or\n' +
      'XPath code was taken.\n' +
      '\n' +
      'Separately, three operating principles of its action cache were adopted\n' +
      'for browser_replay: best-effort (a cache miss or a mismatched page shape\n' +
      'may never break the underlying action), replay-fallback self-heal (a\n' +
      'replay that stops reports where and why and hands the live page back so\n' +
      'the flow can be finished and re-recorded), and variable placeholders (a\n' +
      'value that must vary is stored as a placeholder and substituted at\n' +
      'replay time, so secrets are never written). wmux keys its steps on the\n' +
      "snapshot's own role/name/index tuple rather than on Stagehand's XPath\n" +
      'axis, and again no code was taken.',
  },
  {
    name: 'Hermes Agent',
    license: 'MIT License',
    repo: 'https://github.com/NousResearch/hermes-agent',
    copyright: 'Copyright (c) 2025 Nous Research',
    what:
      'The lifecycle shape for promoted browser flows: usage counters kept\n' +
      'beside the artifact rather than inside the cache that produced it, and\n' +
      'an idle ladder that archives before it deletes so a forgotten entry is\n' +
      'recoverable rather than gone. wmux applies it to promoted browser_replay\n' +
      'flows with its own thresholds and its own file layout. No code was taken\n' +
      'for it.\n' +
      '\n' +
      'Bots, from its source at commit 146963666b488742c41624025cb3c589d87fbc77:\n' +
      '- Bot memory (adapted): two bounded stores, the bot\'s own notes and a\n' +
      '  profile of the owner, kept as entries separated by a "§" line, with a\n' +
      '  2,200-character notes limit, add/replace/remove of an entry found by a\n' +
      '  unique substring, and a refusal over the limit that returns the entries\n' +
      '  for consolidation (tools/memory_tool.py, tools/memory_tool_store.py).\n' +
      '  The check of memory text for instruction overrides, concealment,\n' +
      '  secret exfiltration and invisible characters follows the categories of\n' +
      '  tools/threat_patterns.py. wmux files: src/shared/botMemory.ts,\n' +
      '  src/main/factory/botMemory.ts, src/main/factory/memoryGuard.ts.\n' +
      '- Skill guidance (adapted): the order "update the skill in use, then a\n' +
      '  broader one, then add a reference file, a new skill last", and what a\n' +
      '  skill should not hold (agent/background_review.py). wmux files:\n' +
      '  src/main/factory/roles/common.ts, src/mcp/botSkills.ts.\n' +
      '- Ideas only, no code taken: marking a skill stale after a period without\n' +
      '  use (agent/curator.py); a bot searching its own past conversation\n' +
      '  (tools/session_search_tool.py); a command permission ladder that\n' +
      '  refuses by default, with a floor of always-refused commands\n' +
      '  (tools/approval*.py).',
  },
  {
    name: 'OpenClaw',
    license: 'MIT License',
    repo: 'https://github.com/openclaw/openclaw',
    copyright: 'Copyright (c) 2026 OpenClaw Foundation',
    what:
      'An "always allow" for a scheduled job that holds only for the job\'s\n' +
      'current configuration, so editing the job resets it. No code was taken\n' +
      'for it.\n' +
      '\n' +
      'Bots, from its source at commit f12a8dee2397d059ae58a1a68d97b5a9c8091842:\n' +
      '- Command reviewer (adapted): a small model asked about one shell command,\n' +
      '  answering only with one JSON verdict of decision, risk and a one-sentence\n' +
      '  rationale, where an allow counts only at low or medium risk; the output\n' +
      '  schema line of the system prompt follows its wording\n' +
      '  (src/agents/exec-auto-reviewer.prompt.ts, src/agents/exec-auto-reviewer.ts).\n' +
      '  wmux file: src/main/factory/botCommandReviewer.ts.\n' +
      '- Ideas only, no code taken: ending a turn that repeats the same tool call\n' +
      '  with the same result, or alternates between two such calls\n' +
      '  (src/agents/tool-loop-detection.ts); a set of stdin-only filter commands\n' +
      '  with per-command option checks, refusal by default, and refusal in a\n' +
      '  turn the owner did not start (src/infra/exec-safe-bin-*.ts,\n' +
      '  docs/tools/permission-modes.md); one-time scheduled runs and a local\n' +
      '  HH:MM quiet window for repeating ones (src/cron,\n' +
      '  src/infra/heartbeat-active-hours.ts); an owner "always allow" that turns\n' +
      '  a refused command from the decision log into a standing rule\n' +
      '  (src/infra/exec-approvals-allow-always.ts).',
  },
  {
    name: 'skill-forge',
    license: 'MIT License',
    repo: 'https://github.com/BrowserAct/skill-forge',
    copyright: 'Copyright (c) 2025 BrowserAct',
    what:
      'The document shape for a promoted browser flow: a short situational\n' +
      'contract line paired with a literal, runnable invocation, so the reader\n' +
      'can act on it without a further lookup. wmux emits this as a one-line\n' +
      'hint on navigation rather than as a file on disk, and derives every\n' +
      'field from its own records. No code or prose was taken.',
  },
  {
    name: 'MonoCode',
    license: 'MIT License',
    repo: 'https://github.com/hardbeat920/monocode',
    copyright: 'Copyright (c) 2026 Nick',
    what:
      'Portions copied or adapted from its source at commit\n' +
      '6bd432cada0f492f076cc93f7ccb3027f4ff7102. Each copied or adapted file or\n' +
      'block carries a header comment naming the MonoCode file it came from.\n' +
      'Chat v2 model and fold (src/shared/chatv2) from:\n' +
      '  src/integrations/harness/core/apply.ts, preview.ts, shellIntent.ts,\n' +
      '    streamText.ts, types.ts and their tests (apply, applyBatch, preview,\n' +
      '    shellIntent, streamText)\n' +
      '  src/features/sessions/model/session.ts, contextUsage.ts, taskList.ts,\n' +
      '    userQuestion.ts and their tests (contextUsage, taskList, userQuestion)\n' +
      '  src/shared/lib/paths.ts\n' +
      'Usage-limit pause (src/shared/usageLimit.ts, src/daemon/usageLimit,\n' +
      'src/renderer/components/Pane/UsageLimitChip.tsx) from:\n' +
      '  src/features/sessions/model/usageLimit.ts\n' +
      '  src/features/providers/model/rateLimits.ts\n' +
      '  src/features/sessions/ui/UsageLimitNotice.tsx\n' +
      '  src/app/App.tsx (the usage-limit resume scheduler)\n' +
      'Fan-out worker temp dirs and checkout ownership (src/main/worktask,\n' +
      'src/shared/checkoutOwnership.ts) from:\n' +
      '  src-tauri/src/control.rs\n' +
      '  src/features/orchestration/model/orchestration.ts (worker prompt wording)\n' +
      'Global quick launch (src/main/quickLaunch, src/renderer/launcher,\n' +
      'src/shared/quickLaunch.ts) from:\n' +
      '  src-tauri/src/quick_composer.rs\n' +
      '  src/features/quick-composer/ui/QuickComposer.tsx\n' +
      '  src/features/quick-composer/model/quickComposer.ts\n' +
      '  src/features/quick-composer/model/quickComposerShortcut.ts\n' +
      'Chat v2 Claude driver (src/daemon/chat/v2/claude) from:\n' +
      '  src/integrations/harness/providers/claude/claude.ts, claudeProtocol.ts\n' +
      'Chat v2 view (src/renderer/components/ChatV2) from:\n' +
      '  src/features/sessions/ui/AgentTranscript.tsx (turn footer wording),\n' +
      '    TranscriptFind.tsx\n' +
      '  src/features/sessions/model/transcriptFind.ts\n' +
      'The new look (theme tokens and terminal palettes in src/renderer/themes.ts,\n' +
      '  the stylesheet rules in src/renderer/styles and Chat/chatMono.css, the\n' +
      '  sidebar, titlebar, tab, Fleet and Deck component styles, the window\n' +
      '  frame and glass in src/main/window) from:\n' +
      '  src/styles/index.css\n' +
      '  src/app/shell/Sidebar.tsx, TitleBar.tsx\n' +
      '  src/features/sessions/ui/AgentTranscript.tsx, Composer.tsx,\n' +
      '    AccessPicker.tsx, ModelPicker.tsx\n' +
      '  src/features/settings/model/appearance.ts\n' +
      '  src/features/settings/ui/SettingsView.tsx\n' +
      '  src/features/terminal/ui/TerminalView.tsx\n' +
      '  src/shared/ui/Modal.tsx, Popover.tsx, SecondaryButton.tsx\n' +
      '  src-tauri/src/macos.rs\n' +
      '  Icons are not taken.',
  },
  {
    name: 'ego-lite',
    license: 'MIT License',
    repo: 'https://github.com/citrolabs/ego-lite',
    copyright: 'Copyright (c) 2026 CitroLabs',
    what:
      'Real-browser end-to-end test scenarios adapted from its source at commit\n' +
      'dca7003349c5f7132189ba00547cbbd7ff8e597e\n' +
      '(package/ego-browser/scripts/real-browser-e2e: fixture.mjs and the\n' +
      'cases it names). The fixture pages and assertions were re-expressed as\n' +
      'runtime tests of wmux\'s own snapshot and action code in\n' +
      'src/mcp/playwright/__tests__/egoCorpus; each file names the case it came\n' +
      'from. Test code only; nothing from it ships in wmux.',
  },
  {
    name: 'Open-Hermes-Bot',
    license: 'MIT License',
    repo: 'https://github.com/AZERDSQ131/Open-Hermes-Bot',
    copyright: 'Copyright (c) 2026 Jules Yzerd',
    what:
      'Bot group chat protocol, adapted from its source at commit\n' +
      '4966058c50e75fd221cd3dc6536b99e89bcc2f07:\n' +
      '- src/group.ts: the acknowledgement a silent member leaves, stable per\n' +
      '  member and message (silentReaction and its neutral emoji set), and the\n' +
      '  round caps (lines per round, lines per member, mention waves).\n' +
      '- src/reactions.ts: the `[[react:...]]` marker that turns a reply into a\n' +
      '  tapback, its small emoji palette, and the marker parsing.\n' +
      'wmux files: src/shared/botGroupProtocol.ts (each adapted file carries a\n' +
      'header naming its source). Its avatars and other assets are not taken.',
  },
  {
    name: 'OpenMausBot',
    license: 'Apache License 2.0',
    repo: 'https://github.com/milind-soni/OpenMausBot',
    copyright: 'Copyright 2026 Milind Soni and OpenMausBot contributors',
    what:
      'Transcript windowing, adapted from its source at commit\n' +
      '0213b7435fc83a936f77c18475ba2a0d7b7c2de4:\n' +
      '- src/lib/transcript-window.ts and src/lib/transcript-window.test.ts:\n' +
      '  the window over a long transcript (tail, follow, expand, focus range).\n' +
      '- src/hooks/use-transcript-viewport.ts: following the tail until the\n' +
      '  reader scrolls up, reading earlier rows in near the top while holding\n' +
      '  the scroll position, and widening the window to reveal a hidden row.\n' +
      'wmux files: src/renderer/components/shared/transcriptWindow.ts,\n' +
      'useTranscriptWindow.ts and __tests__/transcriptWindow.test.ts. Each\n' +
      'adapted file carries a header naming its source and stating that wmux\n' +
      'modified it.',
    // Apache 2.0 §4(d): the part of its NOTICE that pertains to what was taken.
    notice:
      'OpenMausBot\n' +
      'Copyright 2026 Milind Soni and OpenMausBot contributors\n' +
      '\n' +
      'OpenMausBot was relicensed from the MIT License to the Apache License,\n' +
      'Version 2.0, with the consent of all contributors whose copyright was\n' +
      'incorporated before the transition.',
  },
  {
    name: 'T3 Code',
    license: 'MIT License',
    repo: 'https://github.com/pingdotgg/t3code',
    copyright: 'Copyright (c) 2026 T3 Tools Inc.',
    what:
      'Chat view, from its source at commit\n' +
      'fa4e4677c0ecc437aece2dcea39f76ef31414152:\n' +
      '- Ideas only, no code taken: a double-click on inline code selects the\n' +
      '  whole span (apps/web/src/components/ChatMarkdown.tsx). wmux file:\n' +
      '  src/renderer/components/shared/BrainMarkdown.tsx.\n' +
      '- Ideas only, no code taken, from commit\n' +
      '  6b1245cceda1d504b6f16b438e16f2a2e08f3388: after Stop, a turn the agent\n' +
      '  has not ended within a grace period is marked unresponsive, and a force\n' +
      '  stop kills the agent process and ends the turn as interrupted\n' +
      '  (apps/server/src/orchestration-v2/ProviderSessionManager.ts,\n' +
      '  ThreadManagementService.ts, Orchestrator.ts). wmux file:\n' +
      '  src/daemon/chat/v2/host.ts.',
  },
  {
    name: 'Cua Driver',
    license: 'MIT License',
    repo: 'https://github.com/trycua/cua',
    copyright: 'Copyright (c) 2025 Cua AI, Inc.',
    what:
      'macOS background input for computer use, adapted into Swift from Cua\n' +
      'Driver (libs/cua-driver) at commit\n' +
      'a9902d272655b65180fa713a8b1f2f1c1935e70b:\n' +
      '- From rust/crates/platform-macos/src/input/skylight.rs: the run-time\n' +
      '  lookup of the private SkyLight calls, so a call an OS release removed\n' +
      '  turns its path off; the check that the key-event authentication\n' +
      '  message exists (macOS 15 and later) and how it is attached; the\n' +
      '  focus-without-raise event record (without the record that takes focus\n' +
      '  from the frontmost app); and the key-window records that move key\n' +
      '  status inside one app, read back before keys are posted. wmux files:\n' +
      '  native/computer-use-macos/Sources/wmux-computer-use/SkyLight.swift,\n' +
      '  native/computer-use-macos/Sources/wmux-computer-use/Background.swift.\n' +
      '- From rust/crates/platform-macos/src/input/mouse.rs: the background\n' +
      '  left click (a mouseMoved, a primer click off screen, then the click,\n' +
      '  with the pid, window-number, gesture and window-location fields) and\n' +
      '  the stamped wheel scroll. wmux files:\n' +
      '  native/computer-use-macos/Sources/ComputerUseCore/Background.swift,\n' +
      '  native/computer-use-macos/Sources/wmux-computer-use/Background.swift.\n' +
      '- From rust/crates/platform-macos/src/input/keyboard.rs: keys posted to\n' +
      '  the process with the authentication message, and shortcuts with\n' +
      '  Command without it so they reach the app\'s menus. wmux file:\n' +
      '  native/computer-use-macos/Sources/wmux-computer-use/Background.swift.\n' +
      '\n' +
      'Cua Driver credits these MIT upstreams for parts of its sources, and\n' +
      'their notices are kept with it here:\n' +
      '- yabai (https://github.com/koekeishiya/yabai), Copyright (c) 2019\n' +
      '  Åsmund Vikane: the focus-without-raise SkyLight event-record sequence\n' +
      '  in skylight.rs.\n' +
      '- trope-cua (https://github.com/voctory/trope-cua), Copyright (c) 2026\n' +
      '  Victor Vannara: Windows background input and cursor overlay, and some\n' +
      '  cursor-motion values.\n' +
      '- Interface-Agent (https://github.com/francedot/Interface-Agent),\n' +
      '  Copyright (c) 2024 Francesco Bonacci: the Windows UI Automation walk.',
  },
  {
    name: 'magpie',
    license: 'MIT License',
    repo: 'https://github.com/yetone/magpie',
    copyright: 'Copyright (c) 2026 yetone',
    what:
      'Taking the lock Claude Code saves its config file under, adapted from its\n' +
      'source at commit c7ebb6f8d (internal/claudelock/claudelock.go).\n' +
      'wmux file: src/shared/claudeConfigLock.ts (it carries a header naming its\n' +
      'source).',
  },
  {
    name: 'Orca',
    license: 'MIT License',
    repo: 'https://github.com/stablyai/orca',
    copyright: 'Copyright (c) 2026 Lovecast Inc.',
    what:
      'Ideas reimplemented in wmux: rebuilding the terminal glyph atlas at wake\n' +
      'and visibility boundaries, a 30-minute staleness window for hook-reported\n' +
      'agent status, a larger write budget for a visible pane\'s queued output,\n' +
      'settings search that matches words typed in another language, icon tabs\n' +
      'in the deck header, and quiet navigation for task records.\n' +
      '\n' +
      'Adapted from its source at commit 0d01757c8:\n' +
      '- From src/shared/bots/bot-access-reach.ts and\n' +
      '  src/shared/bots/bot-access-copy.ts: what a bot reaches as ordered,\n' +
      '  typed lines, a confirm with a tone, advice as a list of fixes, a copy\n' +
      '  id per line, and counting what cannot be read as reaching far.\n' +
      '  Retargeted onto connections ticked for a bot. wmux file:\n' +
      '  src/shared/botReach.ts (it carries a header naming its source).\n' +
      '- From src/shared/bots/bot-templates.ts and\n' +
      '  src/shared/bots/bot-template-catalog/*.ts: thirteen of its bot\n' +
      '  templates, retargeted as read-and-report recipes with the template\n' +
      '  skills that suit each. wmux files: src/shared/botRecipes.ts, and the\n' +
      '  recipe text in src/renderer/i18n/locales/en.ts, ko.ts, pl.ts and\n' +
      '  zh.ts (the Korean, Polish and Chinese written for wmux).\n' +
      '- From src/main/bots/bot-template-skills/*.ts: nine of its template\n' +
      '  skills, reworded so that anything written or sent is drafted in the\n' +
      '  chat. wmux file: src/shared/botTemplateSkills.ts.\n' +
      '- At commit a8436532, from\n' +
      '  src/main/bots/bot-template-skills/ci-failure-triage.ts: its CI failure\n' +
      '  triage skill, reworded the same way and offered with the release\n' +
      '  readiness recipe. wmux file: src/shared/botTemplateSkills.ts.\n' +
      '- From src/shared/bots/bot-access-reach.ts and\n' +
      '  src/shared/bots/bot-access-copy.ts: the access confirm\'s layout (what\n' +
      '  is reached as short rows under one warning line), its advice block\n' +
      '  and the style of its words, retargeted onto the confirm a connection\n' +
      '  tick shows; the colour tones were not taken. wmux file:\n' +
      '  src/renderer/components/Bots/BotReachConfirm.tsx.\n' +
      '- From src/shared/automation-google-triggers.ts: the Gmail and Calendar\n' +
      '  rule shape and its filter limits, held as a bot\'s own rules. wmux\n' +
      '  file: src/shared/googleTriggers.ts (it carries a header naming its\n' +
      '  source).\n' +
      '- From src/shared/bots/bot-tidy-up.ts, src/main/bots/bot-memory-tidy-up.ts,\n' +
      '  src/main/bots/bot-memory-ops.ts and src/main/bots/bot-memory-record.ts:\n' +
      '  the nightly memory tidy-up: a night window with a per-bot offset from\n' +
      '  a hash of its id and one catch-up, an idle gate, merge and remove ops\n' +
      '  with no add, a cap on what leaves, a newer edit winning over the run,\n' +
      '  one undo row per run reverting only what nothing later changed, and\n' +
      '  auto-off after repeated failures. Retargeted onto a bot\'s single notes\n' +
      '  file, read alone. wmux files: src/shared/botMemoryTidy.ts and\n' +
      '  src/main/factory/botMemoryTidyRun.ts.\n' +
      '- From src/main/bots/bot-memory-salvage.ts and\n' +
      '  src/main/bots/bot-memory-salvage-store.ts: the patterns that tell a\n' +
      '  note of the owner deciding, so the tidy-up leaves it, and a record of\n' +
      '  the notes taken out, kept by main beside the notes and never written\n' +
      '  over when it cannot be read. Retargeted onto the notes a tidy-up or\n' +
      '  the bot itself removes, which the bot can read back and the owner\'s\n' +
      '  removals purge. wmux files: src/shared/botMemoryOwnerDecision.ts and\n' +
      '  src/main/factory/botMemoryRemoved.ts.\n' +
      '- From src/main/bots/bot-memory-history.ts,\n' +
      '  src/main/bots/bot-memory-record.ts and\n' +
      '  src/shared/bots/bot-memory-history.ts: a history of every change to a\n' +
      '  bot\'s notes, one row per change with who made it, kept by main\n' +
      '  beside the notes for a limited time and deleted with the bot, and the\n' +
      '  owner\'s Undo of one row, which leaves alone what a later change\n' +
      '  touched. Retargeted onto rows that name notes by hash only, with the\n' +
      '  text read back from the notes and the removed notes. wmux file:\n' +
      '  src/main/factory/botMemoryHistory.ts.\n' +
      '- From src/renderer/src/components/settings/bots/BotMemoryHistory.tsx\n' +
      '  and src/shared/bots/bot-memory-history-copy.ts: the history list of a\n' +
      '  bot\'s notes, grouped by day, each change worded by what it did and\n' +
      '  who made it. Retargeted onto a dialog where the owner selects one\n' +
      '  change and undoes it from the footer. wmux file:\n' +
      '  src/renderer/components/Bots/BotMemoryHistory.tsx.\n' +
      '- From src/renderer/src/components/bots/use-bot-tidy-up.ts and\n' +
      '  src/shared/bots/bot-memory-history-copy.ts: the review of a tidy-up\n' +
      '  (its changes, Undo, focus on Done) and the style of its words. wmux\n' +
      '  file: src/renderer/components/Bots/BotMemoryTidy.tsx.\n' +
      '- From src/shared/bots/bot-access-request.ts: how granting a request\n' +
      '  changes who can ask a bot, with its outcomes (added, already listed,\n' +
      '  full), retargeted onto forge identities per repository. wmux file:\n' +
      '  src/shared/botAskers.ts (it carries a header naming its source).\n' +
      '- From src/shared/bots/bot-text-scan.ts: the scan of bot text for keys,\n' +
      '  a download piped into a shell, sudo, curl sending a local file and\n' +
      '  hidden characters, with only a key refusing. wmux file:\n' +
      '  src/shared/botTextScan.ts.\n' +
      '- From src/shared/bots/bot-package.ts,\n' +
      '  src/main/bots/sharing/bot-package-export.ts and\n' +
      '  src/main/bots/bot-package-apply.ts: a bot as one versioned package with\n' +
      '  every part declared, unknown root and bot keys dropped and listed,\n' +
      '  unknown engine keys dropped, a key refusing\n' +
      '  the export, the file read back before it is kept, and a bot added from\n' +
      '  one arriving with nothing attached and its automations off.\n' +
      '  Retargeted onto one JSON file. wmux files: src/shared/botPackage.ts and\n' +
      '  src/main/factory/botPackage.ts.\n' +
      '- From src/shared/bots/bot-look-around.ts,\n' +
      '  src/main/bots/bot-look-around-schedule.ts,\n' +
      '  src/main/bots/bot-look-around-state.ts and\n' +
      '  src/main/bots/bot-look-around-policy.ts: a bot that looks around on a\n' +
      '  schedule of local times, read-only, and leaves at most five suggestions\n' +
      '  (title, why, ask, link), with dismissals and expiry; what a look may\n' +
      '  call. Retargeted onto wmux wakes, RpcRouter and the bot tool gate. wmux\n' +
      '  files: src/shared/botLookAround.ts and src/main/factory/lookAround.ts.\n' +
      '- From src/renderer/src/components/settings/bots/BotLookAroundSection.tsx\n' +
      '  and src/renderer/src/components/bots/BotUpNextSection.tsx: the look\n' +
      '  around settings rows and the suggestion list with Start and Dismiss,\n' +
      '  redrawn in the wmux bot settings rows and chat foot. wmux file:\n' +
      '  src/renderer/components/Bots/BotLookAround.tsx.\n' +
      '- From src/shared/bots/bot-access-reach.ts (botAccessGrantFacts,\n' +
      '  botAccessConfirm, botAccessAdvice) and src/shared/bots/bot-access-copy.ts:\n' +
      '  the confirm before someone may ask a bot, its rows, tier line and\n' +
      '  advice, retargeted onto what a turn an issue or a PR started can do in\n' +
      '  wmux. wmux files: the asker part of src/shared/botReach.ts and\n' +
      '  src/renderer/components/Bots/AskerGrantConfirm.tsx (it carries a\n' +
      '  header naming its source).\n' +
      '- From src/main/bots/bot-import-sources.ts,\n' +
      '  src/cli/bots/bot-import-read-refusal.ts and src/shared/bots/bot-import.ts:\n' +
      '  where OpenClaw and Hermes keep their bots (the state folders and their\n' +
      '  older names, agents and workspaces, profiles, the IDENTITY.md name line,\n' +
      '  at most 24 per app), the names and folders never read, and a bot name\n' +
      '  from a folder id. Retargeted onto main reading a fixed list of files\n' +
      '  without following links. wmux files: src/main/factory/botImportApps.ts\n' +
      '  and src/shared/botImportApps.ts.\n' +
      '- At commit f44bf463 (a later one than above), from\n' +
      '  src/renderer/src/components/activity/inbox/activity-inbox-order.ts\n' +
      '  and activity-inbox-entry-state.ts: the activity inbox\'s order (to-dos\n' +
      '  and unread above read, newest first, each row keeping its group for\n' +
      '  the visit until its time moves) and its rule that a to-do is answered,\n' +
      '  never read or cleared. Retargeted onto marks main keeps per item key,\n' +
      '  with archive and snooze. wmux file: src/shared/inbox.ts (it carries a\n' +
      '  header naming its source).\n' +
      '- At the same commit, from use-activity-inbox-keyboard.ts,\n' +
      '  activity-inbox-selection.ts and activity-inbox-opened.ts in the same\n' +
      '  folder: the inbox\'s row keys on a list-scoped handler (move, toggle\n' +
      '  read, clear and move focus to the next row, pick and pick a range,\n' +
      '  drop the picks, mark all read), the pick store outside React that\n' +
      '  drops picks whose row left, and the opened row that stays once it\n' +
      '  stops being listed. Retargeted onto the wmux notification panel as\n' +
      '  its Inbox: letters matched by physical key and ignored while an IME\n' +
      '  composes, E archives, and the opened to-do stays for the visit. wmux\n' +
      '  files: src/renderer/components/Notification/useInboxKeyboard.ts,\n' +
      '  inboxSelection.ts and inboxModel.ts (each carries a header naming its\n' +
      '  source).\n' +
      '- At commit 99b48372 (a later one than above), from\n' +
      '  src/shared/bot-tool-paste.ts, src/shared/mcp/mcp-add-command-paste.ts,\n' +
      '  src/shared/mcp/agent-mcp-config-entry.ts, src/shared/bot-tools.ts,\n' +
      '  src/shared/source-control/ai/generation/commit-message-prompt.ts and\n' +
      '  src/shared/shell/launch/command-environment.ts: reading a pasted MCP\n' +
      '  server config (an mcpServers block or entry, claude and codex mcp add\n' +
      '  lines, a URL or a start command) by each CLI\'s own rules, refusing\n' +
      '  what it cannot carry, and naming a server from its host or package.\n' +
      '  Retargeted onto drafts of owner-reviewed bot connections, with values\n' +
      '  for keys kept apart. wmux file: src/shared/connectorPaste.ts, and its\n' +
      '  test cases from src/shared/bot-tool-paste.test.ts (both carry a header\n' +
      '  naming their source).',
  },
];
lines.push('ADAPTED SOURCES AND IMPLEMENTATION TECHNIQUES');
lines.push('');
lines.push('No package from the projects below is bundled with wmux. Their approach was');
lines.push('reimplemented, or portions copied or adapted, from the source named at each');
lines.push('borrow site, and their license terms are reproduced here.');
lines.push('');
lines.push(SEP);
lines.push('');
for (const b of BORROWED_SOURCES) {
  lines.push(b.name);
  lines.push(`License: ${b.license}`);
  lines.push(`Repository: ${b.repo}`);
  lines.push('');
  lines.push(b.copyright);
  lines.push('');
  lines.push(b.what);
  lines.push('');
  if (b.license === 'Apache License 2.0') {
    lines.push('Licensed under the Apache License, Version 2.0. The full license text is');
    lines.push('reproduced above with the npm packages that use it, and is available at');
    lines.push('https://www.apache.org/licenses/LICENSE-2.0');
    lines.push('');
    lines.push('NOTICE (the part that pertains to the adapted files):');
    lines.push('');
    lines.push(b.notice);
    lines.push('');
    lines.push(SEP);
    lines.push('');
    continue;
  }
  lines.push('Permission is hereby granted, free of charge, to any person obtaining a copy');
  lines.push('of this software and associated documentation files (the "Software"), to deal');
  lines.push('in the Software without restriction, including without limitation the rights');
  lines.push('to use, copy, modify, merge, publish, distribute, sublicense, and/or sell');
  lines.push('copies of the Software, and to permit persons to whom the Software is');
  lines.push('furnished to do so, subject to the following conditions:');
  lines.push('');
  lines.push('The above copyright notice and this permission notice shall be included in all');
  lines.push('copies or substantial portions of the Software.');
  lines.push('');
  lines.push('THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR');
  lines.push('IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,');
  lines.push('FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE');
  lines.push('AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER');
  lines.push('LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,');
  lines.push('OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE');
  lines.push('SOFTWARE.');
  lines.push('');
  lines.push(SEP);
  lines.push('');
}

// Projects whose ideas shaped a wmux design. Nothing was copied from them, so no
// license terms apply; they are listed as an acknowledgement only.
const INSPIRED_BY = [
  {
    name: 'OpenBot',
    license: 'MIT License',
    repo: 'https://github.com/CopilotKit/OpenBot',
    what: 'Bot-to-bot handoffs routed by the system rather than the model, with a\n' +
      'depth cap and a per-run cap that refuse instead of truncating, an always\n' +
      'available ask_person exit, and refusals that are recorded.',
  },
  {
    name: 'Paperclip',
    license: 'MIT License',
    repo: 'https://github.com/paperclipai/paperclip',
    what: 'Agents that wake on events through a queue that merges duplicate wakes,\n' +
      'per-agent budgets, and owner approval of work-level decisions.',
  },
  {
    name: 'Buzz',
    license: 'Apache License 2.0',
    repo: 'https://github.com/block/buzz',
    what: 'Humans and agents sharing threaded rooms, and grading agent scenarios from\n' +
      'an evidence snapshot taken after the run.',
  },
  {
    name: 'Gas Town',
    license: 'MIT License',
    repo: 'https://github.com/steveyegge/gastown',
    what: 'A dedicated merge step that lands agent work in order.',
  },
  {
    name: 'Anneal',
    license: 'MIT License',
    repo: 'https://github.com/mosonlab/anneal',
    what: 'A mechanical, model-free merge step and a review that does not see the\n' +
      'earlier review.',
  },
  {
    name: 'cmux',
    license: 'GNU General Public License v3.0 or later',
    repo: 'https://github.com/manaflow-ai/cmux',
    what: 'Keeping the notification panel\'s scroll position across close and\n' +
      'reopen, and skipping a notification only when the app is frontmost, the\n' +
      'tab is selected and the pane is focused.',
  },
  {
    name: 'claude-replay',
    license: 'MIT License',
    repo: 'https://github.com/es617/claude-replay',
    what: 'Removing the tool-error wrapper from a failed tool\'s output when\n' +
      'reading a Claude Code transcript.',
  },
  {
    name: 'agent-desktop',
    license: 'Apache License 2.0',
    repo: 'https://github.com/vercel-labs/agent-desktop',
    what: 'Computer use that observes the accessibility tree first and adds a\n' +
      'screenshot only for a thin tree, and input results that say whether an\n' +
      'action was not delivered, delivered but unverified, or delivered.',
  },
];
lines.push('PROJECTS THAT INSPIRED THE DESIGN');
lines.push('');
lines.push('Parts of wmux were inspired by ideas from the projects below. No code or text');
lines.push('was taken from them; they are listed as an acknowledgement.');
lines.push('');
for (const p of INSPIRED_BY) {
  lines.push(`${p.name} (${p.license}) - ${p.repo}`);
  lines.push(p.what);
  lines.push('');
}
lines.push(SEP);
lines.push('');

const rendered = lines.join('\n');

if (DIGEST_ONLY) {
  process.stdout.write(`${createHash('sha256').update(rendered, 'utf8').digest('hex')}\n`);
  process.exit(0);
}

if (CHECK_ONLY) {
  let current = null;
  try {
    // Normalize CRLF: with core.autocrlf=true the checkout is CRLF while the
    // generator emits LF — a byte-exact compare would always report stale.
    current = readFileSync(NOTICES_PATH, 'utf8').replace(/\r\n/g, '\n');
  } catch {
    // missing file = stale
  }
  if (current === rendered) {
    console.log(`[notices] ${relative(ROOT, NOTICES_PATH)} is up to date (${packages.length} packages).`);
    process.exit(0);
  }
  console.error(
    `[notices] ${relative(ROOT, NOTICES_PATH)} is STALE — run \`npm run notices\` and commit the result.`,
  );
  process.exit(1);
}

writeFileSync(NOTICES_PATH, rendered);
console.error(`[notices] wrote ${NOTICES_PATH} (${packages.length} packages, ${fontCount} fonts, ${missing.length} missing).`);
