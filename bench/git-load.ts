// How long a diff someone opened takes while the once-a-minute look at every
// workspace runs, over several large repositories with worktrees.
//
//   npx esbuild bench/git-load.ts --bundle --platform=node --alias:electron=node:events --outfile=<tmp>/git-load.cjs
//   node <tmp>/git-load.cjs [--repos 4] [--worktrees 5] [--files 30000] [--rounds 7]
//
// Prints one JSON line. The repositories are made in a temp folder and removed.
import { running } from './git-load-count';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { GitSyncStatusCache } from '../src/main/metadata/GitSyncStatusCache';
import { readDiff } from '../src/main/ipc/handlers/diff.handler';

const option = (name: string, fallback: number): number => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? Number(process.argv[at + 1]) : fallback;
};
const REPOS = option('repos', 4);
const WORKTREES = option('worktrees', 5);
const FILES = option('files', 30_000);
const ROUNDS = option('rounds', 7);

const git = (cwd: string, ...args: string[]): void => {
  execFileSync('git', ['-c', 'user.name=bench', '-c', 'user.email=bench@example.invalid', '-c', 'core.autocrlf=false', ...args], { cwd, stdio: 'ignore', windowsHide: true });
};

function makeRepo(root: string, n: number): string[] {
  const repo = path.join(root, `repo${n}`);
  for (let d = 0; d * 100 < FILES; d++) {
    const dir = path.join(repo, 'src', `m${d % 20}`, `d${d}`);
    fs.mkdirSync(dir, { recursive: true });
    for (let f = 0; f < 100; f++) fs.writeFileSync(path.join(dir, `f${f}.ts`), `// ${n}/${d}/${f}\n`.repeat(40));
  }
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'files');
  const all = [repo];
  for (let w = 1; w < WORKTREES; w++) {
    const wt = path.join(root, `repo${n}-w${w}`);
    git(repo, 'worktree', 'add', '-q', '-b', `w${w}`, wt);
    all.push(wt);
  }
  for (const dir of all) {
    for (let f = 0; f < 20; f++) fs.appendFileSync(path.join(dir, 'src', 'm0', 'd0', `f${f}.ts`), '// edited\n');
    fs.writeFileSync(path.join(dir, 'new.ts'), 'new\n');
    git(dir, 'status');
  }
  return all;
}

const sorted = (v: number[]): number[] => [...v].sort((a, b) => a - b);
const median = (v: number[]): number => Math.round(sorted(v)[Math.floor(v.length / 2)]);
const max = (v: number[]): number => Math.round(Math.max(...v));

async function main(): Promise<void> {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-git-load-')));
  try {
    const folders = Array.from({ length: REPOS }, (_, n) => makeRepo(root, n)).flat();
    const openDiff = async (): Promise<number> => {
      const at = performance.now();
      const r = await readDiff(folders[0], '', 'workspace');
      if (!r.ok) throw new Error(r.error);
      return performance.now() - at;
    };
    await openDiff();
    const alone: number[] = [];
    for (let i = 0; i < ROUNDS; i++) alone.push(await openDiff());

    const during: number[] = [];
    const look: number[] = [];
    let badges = 0;
    running.peak = 0;
    for (let i = 0; i < ROUNDS; i++) {
      const cache = new GitSyncStatusCache();
      const at = performance.now();
      const round = Promise.all(folders.map((f) => cache.get(f))).then((all) => {
        look.push(performance.now() - at);
        badges += all.filter(Boolean).length;
      });
      await new Promise((r) => setTimeout(r, 100));
      during.push(await openDiff());
      await round;
    }
    console.log(JSON.stringify({
      platform: `${process.platform}-${process.arch}`, cpus: os.cpus().length, folders: folders.length, filesPerRepo: FILES,
      diffAloneMs: { median: median(alone), max: max(alone) },
      diffDuringLookMs: { median: median(during), max: max(during) },
      lookMs: { median: median(look), max: max(look) },
      peakProcesses: running.peak, badges: `${badges}/${folders.length * ROUNDS}`,
    }));
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

void main().catch((err: unknown) => { console.error(err); process.exitCode = 1; });
