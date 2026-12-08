// Skip a build step whose inputs have not changed.
//
// A step's "stamp" is a hash of everything it reads (files and directory
// trees) plus any extra strings that change its output (a profile name, a
// toolchain version). It is written next to the step's output after a
// successful build. A later run recomputes the hash: equal hash and the
// output still on disk means the step is a no-op.
//
// Hashing file CONTENT rather than mtimes means a branch switch or a `git
// stash pop` that restores identical bytes does not force a rebuild, while a
// real edit always does. The cost is reading the inputs once (tens of ms for
// this repo's source trees).

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

// Never an input: build output and VCS/dependency directories.
const SKIPPED_DIRS = new Set(['node_modules', '.git', 'target', 'dist', '.vite', '.cache']);

function* walk(path) {
  let stat;
  try { stat = statSync(path); } catch { return; }
  if (stat.isFile()) { yield path; return; }
  if (!stat.isDirectory()) return;
  const entries = readdirSync(path, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (entry.isDirectory() && SKIPPED_DIRS.has(entry.name)) continue;
    yield* walk(join(path, entry.name));
  }
}

/**
 * Hash the content of `inputs` (files or directories, absolute or relative to
 * `root`) together with `extra` strings. Missing inputs hash as absent, so
 * deleting one changes the key. Paths are hashed relative to `root` with
 * forward slashes, so the key does not depend on where the checkout lives.
 */
export function fingerprint(root, inputs, extra = []) {
  const hash = createHash('sha256');
  for (const input of inputs) {
    const abs = join(root, input);
    hash.update(`input:${input.split(sep).join('/')}\n`);
    for (const file of walk(abs)) {
      hash.update(`file:${relative(root, file).split(sep).join('/')}\n`);
      hash.update(readFileSync(file));
      hash.update('\n');
    }
  }
  for (const item of extra) hash.update(`extra:${item}\n`);
  return hash.digest('hex');
}

// An output's identity: size and mtime. A different build writing the same
// file (say `npm run build:daemon` after a dev build, from other sources)
// changes it, so the stamp stops vouching for bytes it did not produce.
function outputSignature(output) {
  try {
    const stat = statSync(output);
    return `${stat.size}:${stat.mtimeMs}`;
  } catch {
    return 'missing';
  }
}

/** True when `stampFile` holds `key` and every output is still the one it stamped. */
export function isFresh(stampFile, key, outputs = []) {
  let saved;
  try { saved = JSON.parse(readFileSync(stampFile, 'utf8')); } catch { return false; }
  if (saved?.key !== key) return false;
  // Every file the stamped run recorded, and every one asked about, is unchanged.
  const recorded = Object.keys(saved.outputs ?? {});
  return [...new Set([...recorded, ...outputs])]
    .every((output) => saved.outputs?.[output] === outputSignature(output) && existsSync(output));
}

/** Record `key`; call it after the build succeeded, with the files it wrote. */
export function writeStamp(stampFile, key, outputs = []) {
  mkdirSync(dirname(stampFile), { recursive: true });
  writeFileSync(stampFile, `${JSON.stringify({ key, outputs: Object.fromEntries(outputs.map((o) => [o, outputSignature(o)])) })}\n`);
}
