import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { networkRepoRefusal } from '../networkRepo';

/**
 * networkRepoRefusal goes up through the folders as far as git does, compared
 * with real git: each folder here holds one layout, the folder above them all
 * is a repository. Outside Windows this process says that it is one.
 */
const HEAD = 'ref: refs/heads/main\n';
const repository = (at: string, head = HEAD) => ({ [`${at}HEAD`]: head, [`${at}objects/x`]: '', [`${at}refs/x`]: '' });
const OID = 'a1b2c3d4e5f60718293a4b5c6d7e8f9001122334';
const LAYOUTS: Record<string, Record<string, string>> = {
  'nothing': { 'a.txt': '' },
  'a repository': repository('.git/'),
  'no HEAD': { '.git/objects/x': '', '.git/refs/x': '' },
  'no objects': { '.git/HEAD': HEAD, '.git/refs/x': '' },
  'no refs': { '.git/HEAD': HEAD, '.git/objects/x': '' },
  'the folder itself': repository(''),
  'the folder itself, no HEAD': { 'objects/x': '', 'refs/x': '' },
  'the folder itself, beside a .git that is none': { ...repository(''), '.git/HEAD': 'x' },
  'a common dir': { '.git/HEAD': HEAD, '.git/commondir': '../c\r\n', 'c/objects/x': '', 'c/refs/x': '' },
  'a common dir that is gone': { ...repository('.git/'), '.git/commondir': '../gone\n' },
  'a common dir without refs': { '.git/HEAD': HEAD, '.git/refs/x': '', '.git/commondir': '../c', 'c/objects/x': '' },
  'a .git file': { '.git': 'gitdir: r\n', ...repository('r/') },
  'a .git file that names nothing': { '.git': 'gitdir: gone\n' },
  'a .git file without a name': { '.git': 'x\n' },
  ...Object.fromEntries([
    '', 'x\n', 'REF: refs/heads/main\n', ' ref: refs/heads/main\n', 'ref: heads/main\n', 'ref: refs', 'ref: refs/',
    ...['', '\t', '\r\n', '\v', '\f', '\0', '\u00a0', '\u2003', ' '.repeat(246), ' '.repeat(247)].map((space) => `ref:${space}refs/heads/main`),
    OID.slice(1), OID, `${OID}x`, OID.toUpperCase(), ` ${OID}`,
  ].map((head) => [`HEAD ${JSON.stringify(head).replace(/ {9,}/, (s) => `(${s.length})`)}`, repository('.git/', head)])),
};

describe('networkRepoRefusal goes up as far as git', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
  const above = new Set<string>();
  let root: string;
  const folder = (i: number) => path.join(root, 'work', String(i));

  beforeAll(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-look-')));
    const env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(root, 'none'), GIT_CONFIG_NOSYSTEM: '1' };
    fs.writeFileSync(env.GIT_CONFIG_GLOBAL, '');
    Object.entries(LAYOUTS).forEach(([, files], i) => {
      for (const [name, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(folder(i), name)), { recursive: true });
        fs.writeFileSync(path.join(folder(i), name), text);
      }
    });
    execFileSync('git', ['init', '-q', '--separate-git-dir', path.join(root, 'outer'), path.join(root, 'work')], { env });
    Object.keys(LAYOUTS).forEach((name, i) => {
      const { stdout } = spawnSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: folder(i), env, encoding: 'utf8' });
      if (path.basename(stdout.trim()) === 'outer') above.add(name);
    });
    // From here on the folder above names one that is not opened. On Windows
    // git hides its file, and a hidden one cannot be written over.
    fs.rmSync(path.join(root, 'work', '.git'));
    fs.writeFileSync(path.join(root, 'work', '.git'), 'gitdir: /?\n');
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  });
  afterAll(() => {
    Object.defineProperty(process, 'platform', platform);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it.each(Object.keys(LAYOUTS).map((name, i) => [name, i] as const))('%s', async (name, i) => {
    expect(await networkRepoRefusal(folder(i)) !== null).toBe(above.has(name));
  });

  it('is told apart by git here', () => {
    expect(above.has('nothing')).toBe(true);
    expect(above.has('a repository')).toBe(false);
  });
});
