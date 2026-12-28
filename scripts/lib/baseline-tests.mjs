// The unit test files "Baseline (ubuntu-22.04, tests)" runs, on Node 22
// (vitest.linux.config.ts). ci.yml's validate runs the whole unit lane on a
// newer Linux and Node 24, the Node of Electron and of the server package. Two
// things only this job sees: a terminal core that does not load on the older
// glibc, and an API that the user's own Node does not have. That Node runs the
// CLI, the MCP server, the hook scripts, and the daemon that `wmux daemon start`
// starts (by the bundle's path, so no import shows it).
//
// So a file is left out only when it tests code that runs inside Electron and
// nowhere else: it is in src/main, src/renderer or src/preload, does not load
// the core (src/test-utils/coreTests.ts), and imports nothing that one of those
// four is made of or loads from there. Many of these tests also touch
// src/shared; one stays for that only while no other test here imports the same
// module. Computed from the imports on every run, so a new file needs no entry.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, RELATIVE_IMPORT, isTypeOnlyImport, laneOfName, listTestFiles, resolveRelative } from './test-lanes.mjs';

/** Code that runs inside Electron, unless something below loads it too. */
export const ELECTRON = /^src\/(?:main|renderer|preload)\//;
/** What the user's own Node starts. */
export const USER_NODE = ['src/cli', 'src/mcp', 'src/daemon', 'integrations'];
const SHARED = /^src\/shared\//;
const SOURCE = /\.(?:[cm]?[jt]s|tsx)$/;

/** The files a source imports at runtime by a relative path; `read` is cached by the caller. */
function importsOf(file, root, read) {
  if (!SOURCE.test(file)) return [];
  const source = read(file);
  const out = [];
  for (const m of source.matchAll(RELATIVE_IMPORT)) {
    const quote = m.index + m[0].length - m[1].length - 2;
    if (/from\s*$/.test(source.slice(Math.max(0, quote - 12), quote)) && isTypeOnlyImport(source, quote)) continue;
    const target = resolveRelative(path.join(root, file), m[1]);
    if (target) out.push(path.relative(root, target).split(path.sep).join('/'));
  }
  return out;
}

function sourcesUnder(folder, root) {
  return fs.readdirSync(path.join(root, folder), { withFileTypes: true }).flatMap((entry) => {
    const child = `${folder}/${entry.name}`;
    if (entry.isDirectory()) return entry.name === '__tests__' || entry.name === 'node_modules' ? [] : sourcesUnder(child, root);
    return SOURCE.test(entry.name) ? [child] : [];
  });
}

/** Every file that code loads, itself included. */
export function userNodeFiles({ root = ROOT, read = (file) => fs.readFileSync(path.join(root, file), 'utf8') } = {}) {
  const seen = new Set();
  const queue = USER_NODE.flatMap((folder) => sourcesUnder(folder, root));
  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    queue.push(...importsOf(file, root, read));
  }
  return seen;
}

/** The unit test files of the job, sorted; `loadsTheCore` is coreTests.ts's. */
export function baselineUnitTests({ loadsTheCore, root = ROOT } = {}) {
  const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
  const loaded = userNodeFiles({ root, read });
  const imports = new Map(listTestFiles(root).map((file) => [file, importsOf(file, root, read)]));
  const stays = (file) => laneOfName(file) !== 'unit' || !ELECTRON.test(file) || loadsTheCore(file)
    || imports.get(file).some((target) => loaded.has(target) && !SHARED.test(target));
  const tested = new Set([...imports.keys()].filter(stays).flatMap((file) => imports.get(file)));
  return [...imports.keys()].filter((file) => laneOfName(file) === 'unit'
    && (stays(file) || imports.get(file).some((target) => loaded.has(target) && !tested.has(target))));
}
