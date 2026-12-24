// Which unit files "Baseline (ubuntu-22.04, tests)" runs
// (scripts/lib/baseline-tests.mjs), and that nothing the user's own Node runs,
// or that loads the terminal core, is left out.
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { laneOfName, listTestFiles, resolveRelative, ROOT } from '../lib/test-lanes.mjs';
import { baselineUnitTests, ELECTRON, userNodeFiles } from '../lib/baseline-tests.mjs';
import { loadsTheCore } from '../../src/test-utils/coreTests';

const unit = listTestFiles().filter((file) => laneOfName(file) === 'unit');
const selected = new Set(baselineUnitTests({ loadsTheCore }));

describe('the unit files of the ubuntu-22.04 job', () => {
  it('leaves out only files of src/main, src/renderer and src/preload', () => {
    const leftOut = unit.filter((file) => !selected.has(file));
    expect(leftOut.length).toBeGreaterThan(1_000);
    expect(leftOut.filter((file) => !ELECTRON.test(file) || loadsTheCore(file))).toEqual([]);
    for (const file of selected) expect(unit).toContain(file);
  });

  it('keeps the tests of code in src/main that the CLI, the MCP server or the daemon loads', () => {
    const loaded = userNodeFiles();
    for (const [source, test] of [
      ['src/main/dataIsolation.ts', 'src/main/__tests__/dataIsolation.test.ts'],
      ['src/main/surfaces/safeWrite/jsonEdit.ts', 'src/main/surfaces/safeWrite/__tests__/jsonEdit.test.ts'],
      // Only the daemon loads it, and `wmux daemon start` runs that on the user's Node.
      ['src/main/worktask/customAgents.ts', 'src/main/worktask/__tests__/customAgents.test.ts'],
    ]) {
      expect(loaded.has(source), source).toBe(true);
      expect(selected.has(test), test).toBe(true);
    }
  });

  it('keeps a desktop test that imports the CLI itself', () => {
    expect(selected.has('src/main/ipc/handlers/__tests__/hooksBridge.accounts.test.ts')).toBe(true);
  });

  it('follows imports only by relative path, so a loaded file must not use another way', () => {
    const other = [...userNodeFiles()].flatMap((file) => {
      const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
      // A bundle required by its built name is no source file here.
      const required = [...source.matchAll(/\brequire\(\s*['"](\.[^'"]+)['"]/g)].filter((m) => resolveRelative(path.join(ROOT, file), m[1]));
      return required.length > 0 || /(?:from|import\()\s*['"]@shared\//.test(source) ? [file] : [];
    });
    expect(other).toEqual([]);
  });

  it('finds a new file by itself: directly loaded, loaded through src/shared, or neither', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-baseline-'));
    const write = (file, text) => { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), text); };
    write('src/cli/index.ts', "import { a } from '../main/a';\nimport { s } from '../shared/s';\nimport type { T } from '../main/typeOnly';\n");
    write('src/shared/s.ts', "export { b } from '../main/b';\n");
    for (const name of ['a', 'b', 'typeOnly', 'window']) {
      write(`src/main/${name}.ts`, `export const ${name} = 1;\n`);
      write(`src/main/__tests__/${name}.test.ts`, `import { ${name} } from '../${name}';\n`);
    }
    write('src/shared/__tests__/s.test.ts', "import { s } from '../s';\n");
    write('src/mcp/index.ts', '');
    write('src/daemon/index.ts', '');
    write('integrations/hook.mjs', '');
    try {
      expect(baselineUnitTests({ root, loadsTheCore: () => false })).toEqual(['src/main/__tests__/a.test.ts', 'src/main/__tests__/b.test.ts', 'src/shared/__tests__/s.test.ts']);
      expect(baselineUnitTests({ root, loadsTheCore: (file) => file.includes('window') })).toContain('src/main/__tests__/window.test.ts');
      // A desktop test of a shared module stays only while it is that module's one test.
      write('src/main/__tests__/usesShared.test.ts', "import { s } from '../../shared/s';\n");
      expect(baselineUnitTests({ root, loadsTheCore: () => false })).not.toContain('src/main/__tests__/usesShared.test.ts');
      fs.unlinkSync(path.join(root, 'src/shared/__tests__/s.test.ts'));
      expect(baselineUnitTests({ root, loadsTheCore: () => false })).toContain('src/main/__tests__/usesShared.test.ts');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
