// How long a new worktree takes, by git's number of checkout workers.
//
//   node bench/worktree-add.mjs [--repo <checkout>] [--files 30000] [--rounds 3] [--workers 1,2,4,8]
//
// Without --repo a repository of --files small files is made in a temp folder.
// Prints one JSON line. The worktrees are made in a temp folder and removed.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: {
  repo: { type: 'string' }, files: { type: 'string', default: '30000' },
  rounds: { type: 'string', default: '3' }, workers: { type: 'string', default: '1,2,4,8' },
} });
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=bench', '-c', 'user.email=bench@example.invalid', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-worktree-')));
try {
  let repo = values.repo && path.resolve(values.repo);
  if (!repo) {
    repo = path.join(root, 'repo');
    for (let d = 0; d * 100 < Number(values.files); d++) {
      const dir = path.join(repo, 'src', `m${d % 20}`, `d${d}`);
      fs.mkdirSync(dir, { recursive: true });
      for (let f = 0; f < 100; f++) fs.writeFileSync(path.join(dir, `f${f}.ts`), `export const v${f} = ${d}; // ${'x'.repeat(40)}\n`.repeat(40));
    }
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'files');
  }
  const workers = values.workers.split(',');
  const times = Object.fromEntries(workers.map((w) => [w, { add: [], firstStatus: [] }]));
  const timed = (list, run) => { const at = performance.now(); run(); list.push(Math.round(performance.now() - at)); };
  // One uncounted round: the first checkout also fills the disk cache.
  for (let round = -1; round < Number(values.rounds); round++) {
    // Another order each round, so none is always first.
    const order = workers.map((_, i) => workers[(i + round + 1) % workers.length]);
    for (const w of order) {
      const wt = path.join(root, `w${round + 1}-${w}`);
      const into = round < 0 ? { add: [], firstStatus: [] } : times[w];
      timed(into.add, () => git(repo, '-c', `checkout.workers=${w}`, 'worktree', 'add', '-q', '--detach', wt));
      timed(into.firstStatus, () => git(wt, 'status', '--porcelain'));
      git(repo, 'worktree', 'remove', '--force', wt);
    }
  }
  console.log(JSON.stringify({
    platform: `${process.platform}-${process.arch}`, cpus: os.cpus().length, git: git(root, 'version').trim(),
    files: git(repo, 'ls-files', '-z').split('\0').length - 1, workers: times,
  }));
} finally {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
