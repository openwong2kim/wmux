// For the "repositories" and "mapped-drive" cases: what the sidebar says about
// a pane in a git repository, as a person reads it there: the branch, and how
// many files are changed.
import fs from 'node:fs';
import path from 'node:path';
import { HOME, cli, evaluate, listPanes, log, ps, psQuote, run, waitFor } from './lib.mjs';

const BASE = path.join(HOME, 'repository-check');

async function git(dir, ...args) {
  const r = await run('git', ['-C', dir, '-c', 'user.name=check', '-c', 'user.email=check@localhost', ...args]);
  if (!r.ok) throw new Error(`git ${args.join(' ')} in ${dir}: ${r.err}`);
}

/** Three committed files on main. */
async function repository(dir) {
  // A person has this for a repository on a share: git refuses the owner of its files otherwise.
  await run('git', ['config', '--global', '--add', 'safe.directory', '*']);
  fs.mkdirSync(dir, { recursive: true });
  await git(dir, 'init', '-q', '-b', 'main');
  for (const name of ['one', 'two', 'three']) fs.writeFileSync(path.join(dir, name), 'one\n');
  await git(dir, 'add', '.');
  await git(dir, 'commit', '-q', '-m', 'first');
}

// A place: what is typed to get there, its folder on this machine's own disk,
// its branch, and the files changed in it before anybody looks.

/** A repository on C:, and a worktree of it. */
export async function onDisk() {
  const [repo, tree] = [path.join(BASE, 'repo'), path.join(BASE, 'tree')];
  await repository(repo);
  await git(repo, 'worktree', 'add', '-q', '-b', 'feat', tree);
  return [
    { name: 'a repository on C:', go: `cd ${psQuote(repo)}`, folder: repo, branch: 'main', changed: ['one', 'two', 'new'] },
    { name: 'a worktree of it', go: `cd ${psQuote(tree)}`, folder: tree, branch: 'feat', changed: ['one'] },
  ];
}

/** A repository on drive Y:, which is a share of this machine, with a worktree on the drive and one on C:. The first pane maps the drive and makes them there, so git writes the server's address into both. */
export async function onDrive() {
  const share = path.join(BASE, 'share');
  const tree = path.join(BASE, 'tree');
  await repository(path.join(share, 'repo'));
  const shared = await ps(`$ErrorActionPreference='Stop'; Start-Service LanmanServer; New-SmbShare -Name wmux-check -Path ${psQuote(share)} -FullAccess ([Security.Principal.WindowsIdentity]::GetCurrent().Name) | Out-Null; 'shared'`);
  if (!/shared/.test(shared.out)) throw new Error(`no share: ${shared.err}`);
  return [
    {
      name: 'a repository on drive Y:', folder: path.join(share, 'repo'), branch: 'main', changed: ['one', 'two', 'new'],
      go: `net use Y: \\\\localhost\\wmux-check /persistent:no; cd Y:\\repo; git worktree add -q -b feat ..\\tree; git worktree add -q -b local ${psQuote(tree)}`,
    },
    { name: 'its worktree on drive Y:', go: 'cd Y:\\tree', folder: path.join(share, 'tree'), branch: 'feat', changed: ['one'] },
    { name: 'its worktree on C:', go: `cd ${psQuote(tree)}`, folder: tree, branch: 'local', changed: ['one', 'two'] },
  ];
}

/** Change the files of `place` once it is there. */
export async function change(place) {
  const dotGit = path.join(place.folder, '.git');
  if (!await waitFor(`${place.name} is there`, () => fs.existsSync(dotGit), { everyMs: 200 })) throw new Error(`no ${dotGit}`);
  if (fs.statSync(dotGit).isFile()) log(`           ${dotGit}: ${fs.readFileSync(dotGit, 'utf8').trim()}`);
  for (const name of place.changed) fs.appendFileSync(path.join(place.folder, name), 'changed\n');
}

/** In the window: the line below the workspace's name, which is about the pane in focus. */
const LINE = `() => {
  const line = document.querySelector('[data-git-signal-line]');
  const [, branch] = /: (.*?)(?: \\(.*\\))?$/.exec(line?.firstElementChild?.title ?? '') ?? [];
  const [, changes] = /(\\d+) uncommitted/.exec(line?.querySelector('[data-git-signal]')?.title ?? '') ?? [];
  return { branch: branch ?? null, changes: changes === undefined ? null : Number(changes), text: line?.textContent ?? null, at: Date.now() };
}`;
/** That line, once it says `branch` and `changes`, or as it is after 10 s. The window itself waits, so the time is exact. */
const gitLine = (branch, changes) => evaluate(`new Promise((resolve) => {
  const read = ${LINE};
  const end = Date.now() + 10000;
  const look = () => {
    const line = read();
    if ((line.branch === ${JSON.stringify(branch)} && line.changes === ${changes}) || line.at > end) resolve(line); else setTimeout(look, 50);
  };
  look();
})`);

export async function focus(pty) {
  const pane = (await listPanes()).find((p) => p.surfacePtyIds?.includes(pty));
  await cli(['focus-pane', pane.id]);
}

/** Whether the line comes to say `branch` and `changes` within a minute; how long that took, or what it says instead. */
async function says(pty, branch, changes) {
  const t0 = Date.now();
  let line = null;
  do {
    line = await gitLine(branch, changes).catch((err) => ({ error: err.message }));
    if (line.branch === branch && line.changes === changes) return { ok: true, detail: `after ${(Math.max(0, line.at - t0) / 1000).toFixed(1)} s, "${line.text}"` };
  } while (Date.now() - t0 < 60_000);
  const told = await evaluate(`window.electronAPI.metadata.request(${JSON.stringify(pty)})`).catch((err) => err.message);
  return { ok: false, detail: `it says ${JSON.stringify(line)}; the app knows ${JSON.stringify(told)}` };
}

/** `place` in pane `pty`: as it is, with one more file changed, on another branch as a person switches it in the pane, and on another one from outside. */
export async function checkPlace(place, pty, { expect, type }) {
  let changes = place.changed.length;
  let { branch } = place;
  const check = async (when) => {
    const what = `${place.name}${when} says ${branch} and ${changes} changed`;
    const { ok, detail } = await says(pty, branch, changes);
    expect(what, ok, detail);
  };
  await focus(pty);
  await check('');
  fs.appendFileSync(path.join(place.folder, 'three'), 'changed\n');
  changes++;
  await check(', one more file changed,');
  await type(pty, `git switch -q -c ${branch = `${branch}-2`}`);
  await check(', switched in the pane,');
  await git(place.folder, 'switch', '-q', '-c', branch = `${branch}-3`);
  await check(', switched from outside,');
  return async () => { await focus(pty); await check(', looked at again,'); };
}
