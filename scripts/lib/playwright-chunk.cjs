// The MCP bundle's lazy chunk: playwright-core bundled alone behind a
// re-export shim, loaded at runtime by the MCP server (scripts/build-mcp.js).
// Shared with the real-Chrome test that drives that chunk over the pipe relay.
const esbuild = require('esbuild');
const fs = require('fs');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..', '..');

/** Build `<outdir>/playwright-chunk.js` and its package.json stand-in; returns the chunk's path. */
async function buildPlaywrightChunk(outdir) {
  const chunkFile = path.join(outdir, 'playwright-chunk.js');
  const chunkEntry = path.join(outdir, '.pw-chunk-entry.js');
  fs.mkdirSync(outdir, { recursive: true });
  fs.writeFileSync(chunkEntry, "module.exports = require('playwright-core');\n");
  await esbuild.build({
    entryPoints: [chunkEntry],
    bundle: true,
    platform: 'node',
    outfile: chunkFile,
    external: ['electron', 'chromium-bidi'],
    // The repo's own playwright-core, wherever `outdir` is.
    nodePaths: [path.join(repoRoot, 'node_modules')],
    logLevel: 'error',
  });
  fs.rmSync(chunkEntry, { force: true });

  // playwright-core finds its package root as `__dirname/..` and reads
  // package.json and browsers.json from there at load time. In the chunk,
  // `__dirname` is the chunk's own folder, so both reads are pointed at
  // files the build provides: package.json at the stand-in written below,
  // browsers.json inlined.
  let code = fs.readFileSync(chunkFile, 'utf8');
  const patchOnce = (pattern, replacement, what) => {
    let patched = 0;
    code = code.replace(pattern, () => { patched++; return replacement; });
    if (patched === 0) {
      throw new Error(
        `playwright-core ${what} read not found in the chunk — the library ` +
        'changed how it finds its package root; update the patch in ' +
        'scripts/lib/playwright-chunk.cjs'
      );
    }
  };
  patchOnce(
    /require\(import_path\d*\.default\.join\(packageRoot, "package\.json"\)\)/g,
    'require(__dirname + "/playwright-core-package.json")',
    'package.json',
  );
  const pwRoot = path.dirname(require.resolve('playwright-core/package.json'));
  const browsersJson = JSON.stringify(JSON.parse(fs.readFileSync(path.join(pwRoot, 'browsers.json'), 'utf8')));
  patchOnce(
    /require\(import_path\d*\.default\.join\(packageRoot, "browsers\.json"\)\)/g,
    `(${browsersJson})`,
    'browsers.json',
  );
  fs.writeFileSync(chunkFile, code);

  // Minimal package.json for playwright-core's version detection (same dir
  // as the chunk, __dirname-relative). Version mirrors the INSTALLED
  // library — the one actually bundled into the chunk.
  const pwVersion = require('playwright-core/package.json').version;
  fs.writeFileSync(
    path.join(outdir, 'playwright-core-package.json'),
    JSON.stringify({ name: 'playwright-core', version: pwVersion })
  );
  return chunkFile;
}

module.exports = { buildPlaywrightChunk };
