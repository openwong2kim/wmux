// Rows 2, 3, 4, 5, 11 and 13 of changelog-to-try.md: branches, counts, pull
// requests and their checks (throwaway, macOS).
// The remotes look like a GitHub host (git@github.example.invalid:acme/x.git) and
// are local bare repositories: core.sshCommand of each repository is a script
// that runs git's own server side here and writes down every contact.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

export const title = 'Rows 2, 3, 4, 5, 11, 13: git, pull requests and their checks';
export const minutes = 13;

const HERE = import.meta.dirname;
const GH = path.resolve(HERE, '..', 'git-gh.mjs');
const SWITCH = path.resolve(HERE, '..', 'gh-switch.mjs');
const AGENT = path.resolve(HERE, '..', 'agent.mjs');
const CLAUDE = path.resolve(HERE, '..', '..', '..', 'fixtures', 'fake-agents', 'claude.mjs');
const HOST = 'github.example.invalid';
const secs = (ms) => `${(ms / 1000).toFixed(1)} s`;
let ROOT = '';
const at = (...p) => path.join(ROOT, ...p);

const readJson = (file, none) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return none; } };
const writeJson = (file, v) => { fs.writeFileSync(`${file}.new`, JSON.stringify(v, null, 2)); fs.renameSync(`${file}.new`, file); };
const jsonLines = (file) => { try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }); } catch { return []; } };

export async function before(h) {
  const dir = path.join(h.HOME, 'git-rows');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, 'bare'), { recursive: true });
  ROOT = fs.realpathSync(dir);
  writeJson(at('gh.json'), { next: 101, repos: {} });
  // ssh for `ssh.variant=simple`: called with the host and git's command.
  fs.writeFileSync(at('ssh.sh'), `#!/bin/sh\necho "$2" >> '${at('ssh.log')}'\ncd '${at('bare')}' && exec /bin/sh -c "git \${2#git-}"\n`);
  // One `gh` for every row of this machine: gh-switch.mjs asks the script that is
  // registered for the folder. One entry for the folder above all repositories.
  const map = path.join(h.HOME, 'gh-state.json');
  writeJson(map, { ...readJson(map, {}), [ROOT]: GH });
  h.command('gh', fs.existsSync(SWITCH) ? SWITCH : GH);
  // Only where no other row brought one: the fan-out of row 13 starts `claude`.
  if (!fs.existsSync('/usr/local/bin/claude')) h.command('claude', CLAUDE);
  const lfs = ['/usr/local/bin/git-lfs', '/opt/homebrew/bin/git-lfs'].find((f) => fs.existsSync(f));
  if (lfs?.startsWith('/opt/')) execFileSync('sudo', ['ln', '-sf', lfs, '/usr/local/bin/git-lfs']);
}

export default async function rows(h) {
  const { evaluate, press, key, insert, type, waitFor, sleep, expect, log } = h;
  const g = (dir, ...a) => h.git(dir, ...a);
  const w = (dir, name, text) => fs.writeFileSync(path.join(dir, name), text);

  // ---- repositories
  /** A repository with one commit on main. `remote`: with a server that has it, and origin/HEAD known. */
  async function repository(name, { files = { 'readme.txt': 'one\ntwo\nthree\n' }, remote = true } = {}) {
    const dir = at(name);
    fs.mkdirSync(dir);
    await g(dir, 'init', '-q', '-b', 'main');
    for (const [k, v] of [['user.name', 'Test'], ['user.email', 'test@example.invalid']]) await g(dir, 'config', k, v);
    for (const [f, text] of Object.entries(files)) w(dir, f, text);
    await g(dir, 'add', '-A');
    await g(dir, 'commit', '-q', '-m', 'first');
    if (remote) {
      await g(ROOT, 'init', '-q', '--bare', '-b', 'main', at('bare', 'acme', `${name}.git`));
      await g(dir, 'config', 'core.sshCommand', `sh '${at('ssh.sh')}'`);
      await g(dir, 'config', 'ssh.variant', 'simple');
      await g(dir, 'remote', 'add', 'origin', `git@${HOST}:acme/${name}.git`);
      await g(dir, 'push', '-q', '-u', 'origin', 'main');
      await g(dir, 'remote', 'set-head', 'origin', 'main');
      gh((s) => { s.repos[dir] = { slug: `acme/${name}`, down: false, current: null, prs: [] }; });
    }
    return dir;
  }
  const gh = (change) => { const s = readJson(at('gh.json'), { next: 101, repos: {} }); change(s); writeJson(at('gh.json'), s); };
  const ghCalls = (dir, words, since = 0) => jsonLines(at('gh.log')).filter((c) => c.t >= since && c.cwd === dir && c.args.join(' ').startsWith(words));
  /** What wmux asks for the badge: `gh pr view` with fields and no number. */
  const STATUS = 'pr view --json number,state';
  /** How often the server side was asked by git for this repository. */
  const contacts = (name) => { try { return fs.readFileSync(at('ssh.log'), 'utf8').split('\n').filter((l) => l.includes(`acme/${name}.git`)).length; } catch { return 0; } };
  const head = (dir) => g(dir, 'rev-parse', 'HEAD');
  /** git's own numbers, without writing the index. */
  async function truth(dir, extra = ['--ignore-submodules=dirty']) {
    const status = (await g(dir, '--no-optional-locks', 'status', '--porcelain', ...extra)).split('\n').filter(Boolean);
    const short = await g(dir, '--no-optional-locks', '-c', 'diff.autoRefreshIndex=false', 'diff', 'HEAD', '--shortstat', ...extra);
    return { files: status.length, added: Number(/(\d+) insertion/.exec(short)?.[1] ?? 0), removed: Number(/(\d+) deletion/.exec(short)?.[1] ?? 0) };
  }
  const three = (v) => (v ? `${v.files} files +${v.added} -${v.removed}` : 'nothing');
  const same = (a, b) => !!a && !!b && a.files === b.files && a.added === b.added && a.removed === b.removed;

  // ---- the window
  /** To the Workspaces page, whatever page is in front. */
  const home = async () => {
    const there = () => evaluate("document.querySelector('[data-sidebar-nav=\"home\"]')?.getAttribute('aria-current') === 'page' && !!document.querySelector('[data-sidebar-row]')");
    if (await there()) return;
    await press("document.querySelector('[data-sidebar-nav=\"home\"]')");
    await waitFor('the Workspaces page', there, 10_000);
  };
  const open = async (name, dir) => { await home(); return { ...await h.workspace(name, dir), dir }; };
  /** The git line of a workspace in the sidebar; null while it is not on the screen. */
  const badge = (id) => evaluate(`(() => {
    const row = document.querySelector('[data-sidebar-row="${id}"]'); if (!row) return null;
    const line = row.querySelector('[data-git-signal-line]'); if (!line) return { branch: '', pr: '' };
    const tip = line.querySelector('[data-git-signal]')?.title ?? '';
    const n = /(\\d+) ahead . (\\d+) behind . (\\d+) uncommitted/.exec(tip);
    const less = /\\+(\\d+) \\u2212(\\d+)$/.exec(tip);
    const part = (k, i) => Number((line.querySelector('[data-git-diff="' + k + '"]')?.textContent ?? '').replace(/\\D/g, '') || less?.[i] || 0);
    return { branch: (line.querySelector('span[title^="Git branch: "]')?.title ?? '').replace('Git branch: ', ''), pr: line.querySelector('span[title^="#"]')?.title ?? '',
      known: !!n, ahead: Number(n?.[1] ?? 0), files: Number(n?.[3] ?? 0), added: part('added', 1), removed: part('removed', 2), text: line.innerText.replace(/\\s+/g, ' ') };
  })()`);
  /** Waits for the badge to be so; the last one seen either way. */
  async function badgeWhen(what, id, ok, ms = 30_000) {
    const t0 = Date.now(); let last = null;
    const hit = await waitFor(what, async () => { last = await badge(id) ?? last; return last && ok(last); }, ms, 200);
    return { ok: !!hit, b: last ?? { branch: '', pr: '' }, ms: Date.now() - t0 };
  }
  /** The Git page's Worktrees tab for a workspace, once its bar is about `dir`. */
  async function gitPage(ws) {
    await home();
    await h.cli('focus-workspace', ws.id);
    await sleep(300);
    const t0 = Date.now();
    await press("document.querySelector('[data-sidebar-nav=\"git\"]')");
    await waitFor('the Git page', () => evaluate("!!document.querySelector('[data-git-page-tab=\"worktrees\"]')"), 20_000);
    await press("document.querySelector('[data-git-page-tab=\"worktrees\"]')");
    const up = await waitFor('the branch bar and its button', () => evaluate(`document.querySelector('[data-git-current-branch] .wmux-git-branch')?.title === ${JSON.stringify(ws.dir)} && !!document.querySelector('[data-git-ship]')`), 30_000, 100);
    return { ok: !!up, ms: Date.now() - t0 };
  }
  /** The ship button: its step, whether it can be pressed, and the reasons beside it. */
  const ship = () => evaluate(`(() => { const s = document.querySelector('[data-git-ship]'); const b = s?.querySelector('[data-git-ship-primary]'); return s && { step: s.dataset.gitShip, label: b?.textContent.trim() ?? '', off: !b || b.disabled, why: [...s.querySelectorAll('[data-git-ship-reason]')].map((e) => e.textContent.trim()).join(' | ') }; })()`);
  const pressShip = () => press("document.querySelector('[data-git-ship-primary]')");
  const dialog = () => evaluate("(() => { const d = document.querySelector('[data-testid=\"git-ship-commit\"], [data-testid=\"git-ship-createPr\"]'); const f = d?.querySelector('[data-git-ship-text]'); return d && { which: d.dataset.testid, value: f?.value ?? null, focus: document.activeElement === f, active: document.activeElement?.getAttribute('aria-label') || document.activeElement?.tagName, words: d.querySelector('.ui-dialog-description')?.textContent ?? '' }; })()");
  /** The changed files and lines of the row (and of the bar) of the open worktree on the Git page. */
  const pageCounts = () => evaluate(`(() => {
    const of = (e) => { const m = /^(\\d+) files \\+(\\d+) \\u2212(\\d+)$/.exec(e?.title ?? ''); return m ? { files: +m[1], added: +m[2], removed: +m[3] } : e && e.textContent.trim() === 'clean' ? { files: 0, added: 0, removed: 0 } : null; };
    const row = of(document.querySelector('[data-git-worktree-row][data-current="true"] > .wmux-git-stat')); const bar = of(document.querySelector('[data-git-changes] .wmux-git-stat'));
    return row && { row, bar };
  })()`);

  let stop = false;
  const row = async (name, fn) => {
    log(`-- row ${name}`);
    try { await fn(); } catch (err) { expect(`${name}: went to its end`, false, String(err.stack)); await h.shot(`git-${name}-stopped-here`); }
    // Whatever it left open.
    await evaluate("!!document.querySelector('[role=\"dialog\"]')").then((d) => d && key('Escape')).catch(() => {});
  };

  // ==== two workspaces whose claims are about minutes; they wait beside the rest
  const slow = {};
  await row('13 and 11, the slow part', async () => {
    const nat = await repository('natural');
    const sha = await head(nat);
    gh((s) => { s.repos[nat].prs.push({ number: 81, title: 'natural', state: 'OPEN', head: 'main', headSha: sha, checks: [{ name: 'build', status: 'COMPLETED', conclusion: 'FAILURE' }] }); s.repos[nat].current = 81; });
    slow.nat = await open('natural', nat);
    const first = await badgeWhen('the pull request of "natural"', slow.nat.id, (b) => /#81/.test(b.pr));
    expect('11 (#4013): an open pull request with a failed check shows as failing (control)', /#81 — Open, checks failing/.test(first.b.pr), first.b.pr);
    slow.natAt = Date.now();
    gh((s) => { s.repos[nat].down = true; });

    const made = await repository('made');
    await g(made, 'switch', '-q', '-c', 'made');
    await g(made, 'commit', '-q', '--allow-empty', '-m', 'for a pull request');
    await g(made, 'push', '-q', '-u', 'origin', 'made');
    slow.made = await open('made', made);
    await waitFor('wmux has asked for a pull request that is not there', () => ghCalls(made, STATUS).length > 0, 30_000);
    await sleep(1000);
    await type(slow.made.pty, 'gh pr create --title made-in-the-pane --head made');
    const there = await waitFor('gh pr create in the pane', () => readJson(at('gh.json'), {}).repos?.[made]?.current, 20_000);
    slow.madeAt = there ? Date.now() : 0;
    slow.absent = slow.madeAt;
    // Looked at from now on, whenever the sidebar is on the screen.
    void (async () => {
      while (!stop && !slow.seen && slow.madeAt) {
        const b = await badge(slow.made.id).catch(() => null);
        if (b && /^#/.test(b.pr)) slow.seen = Date.now(); else if (b?.branch) slow.absent = Date.now();
        await sleep(1500);
      }
    })();
  });

  // ==== 11, the agent: started early, since wmux needs its process proven alive
  const lane = {};
  const agentLog = at('agent.jsonl');
  await row('11, the agent', async () => {
    const dir = await repository('checks');
    await g(dir, 'switch', '-q', '-c', 'work');
    await g(dir, 'commit', '-q', '--allow-empty', '-m', 'work');
    await g(dir, 'push', '-q', '-u', 'origin', 'work');
    const sha = await head(dir);
    gh((s) => { s.repos[dir].prs.push({ number: 71, title: 'work', state: 'OPEN', head: 'work', headSha: sha, checks: [{ name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' }] }); s.repos[dir].current = 71; });
    Object.assign(lane, await open('checks', dir));
    await type(lane.pty, `FAKE_AGENT_LOG='${agentLog}' ${h.node} '${CLAUDE}'`);
    await waitFor('the stand-in agent', () => jsonLines(agentLog).some((e) => e.event === 'start'), 20_000);
  });

  // ==== 2
  await row('2', async () => {
    const lib = await repository('library', { remote: false });
    const dir = await repository('counts', { files: { 'changed.txt': 'one\ntwo\nthree\n', 'gone.txt': 'one\ntwo\nthree\nfour\n', 'touched.txt': 'same\n' } });
    for (const n of ['edited', 'moved']) await g(dir, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', lib, n);
    await g(dir, 'commit', '-q', '-m', 'two submodules');
    // Two worktrees nobody works in: with the submodules checked out in it, and without.
    const [full, plain] = [at('counts-with-submodules'), at('counts-plain')];
    for (const d of [full, plain]) await g(dir, 'worktree', 'add', '-q', '--detach', d);
    await g(full, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'update', '--init');
    w(dir, 'changed.txt', 'one\ntwo\nthree, changed\nfour\n');
    fs.rmSync(path.join(dir, 'gone.txt'));
    w(dir, 'new.txt', 'a\nb\nc\n');
    const again = new Date(Date.now() - 60_000);
    fs.utimesSync(path.join(dir, 'touched.txt'), again, again);
    fs.appendFileSync(path.join(dir, 'edited', 'readme.txt'), 'inside\n');
    await g(path.join(dir, 'moved'), 'commit', '-q', '--allow-empty', '-m', 'another commit');
    const index = () => crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, '.git', 'index'))).digest('hex').slice(0, 12);
    const indexBefore = index();
    const contactsBefore = contacts('counts');

    // A filter that only the repository sets up; in capitals in the commit, saved again since.
    const mark = at('filter-ran');
    const filtered = async (name, setting) => {
      const d = await repository(name, { remote: false });
      if (setting) await g(d, 'config', 'filter.caps.clean', setting);
      w(d, '.gitattributes', 'note.txt filter=caps\n');
      w(d, 'note.txt', 'small letters\n');
      await g(d, 'add', '-A');
      await g(d, 'commit', '-q', '-m', 'in capitals');
      fs.utimesSync(path.join(d, 'note.txt'), again, again);
      return d;
    };
    const capsRepo = await filtered('caps-repo', `echo ran >> '${mark}'; tr a-z A-Z`);
    const capsTruth = await truth(capsRepo);
    fs.rmSync(mark, { force: true });
    // git-lfs, set up for the repository alone.
    let large = null;
    if (fs.existsSync('/usr/local/bin/git-lfs')) {
      large = await repository('large', { remote: false });
      const person = await g(large, 'config', '--show-scope', '--get', 'filter.lfs.clean').catch(() => 'no one');
      await g(large, 'lfs', 'install', '--local');
      w(large, '.gitattributes', '*.bin filter=lfs diff=lfs merge=lfs -text\n');
      w(large, 'big.bin', 'large file\n');
      await g(large, 'add', '-A');
      await g(large, 'commit', '-q', '-m', 'a large file');
      fs.utimesSync(path.join(large, 'big.bin'), again, again);
      log(`           git-lfs before "install --local" was set up for: ${person.split(/\s/)[0]} ${person.startsWith('no') ? '' : '(then the check below is weaker)'}`);
    }

    const ws = await open('counts', dir);
    const want = await truth(dir);
    const plainGit = await truth(dir, []);
    expect('2 (#4011): the repository of the test is as meant (git says 4 changed files, 5 with the inside of a submodule)', want.files === 4 && plainGit.files === 5, `git: ${three(want)}; counting inside submodules: ${three(plainGit)}`);
    const side = await badgeWhen('the counts in the sidebar', ws.id, (b) => b.known && b.files > 0);
    expect('2 (#4011): the badge counts as git does, without edits inside a submodule', same(side.b, want), `badge ${three(side.b)} ("${side.b.text}"), git ${three(want)}`);
    await h.shot('git-2-sidebar');
    const lines = { ...want, added: want.added + 3 };
    const fleet = await evaluate(`window.electronAPI.diff.summary(${JSON.stringify(dir)}, '')`);
    expect("2 (#4011): Fleet's count has the same files (its lines include the 3 of the new file)", fleet?.ok && same({ files: fleet.files, added: fleet.additions, removed: fleet.deletions }, lines), `the call Fleet's row makes: ${JSON.stringify(fleet)}, git ${three(want)} + 3 new lines`);

    await gitPage(ws);
    // The bar shows the pushed numbers of the badge until the page has read its own.
    const page = await waitFor("the page's own counts", async () => { const c = await pageCounts(); return same(c?.row, c?.bar) && c; }, 20_000) ?? await pageCounts();
    expect('2 (#4011): the Git page counts the same files (its lines include the 3 of the new file)', same(page?.row, lines) && same(page?.bar, lines), `row ${three(page?.row)}, bar ${three(page?.bar)}, badge ${three(side.b)}, git ${three(want)} + 3 new lines`);
    const sections = () => evaluate("Object.fromEntries([...document.querySelectorAll('[data-git-worktree-row]')].map((r) => [r.querySelector('.wmux-git-sub')?.title, r.closest('[data-git-wt-section]')?.dataset.gitWtSection]))");
    const placed = await waitFor('the worktree without submodules under Cleanup candidates', async () => { const s = await sections(); return s?.[plain] === 'cleanup' && s; }, 20_000) ?? await sections() ?? {};
    expect('2 (#4011): a clean worktree nobody uses is a cleanup candidate (control)', placed[plain] === 'cleanup', JSON.stringify(placed));
    expect('2 (#4011): one with submodules checked out is not', !!placed[full] && placed[full] !== 'cleanup', `${full}: ${placed[full]}`);
    await h.shot('git-2-page');
    // Two rounds of the 15 s counts have passed at most; the reads above are done.
    expect('2 (#4011): the index file is as it was', index() === indexBefore, `${indexBefore} then ${index()}`);
    expect('2 (#4011): nothing was fetched', contacts('counts') === contactsBefore, `${contacts('counts') - contactsBefore} contacts with the server`);

    const caps = await open('caps-repo', capsRepo);
    const c1 = await badgeWhen("the counts with the repository's own filter", caps.id, (b) => b.known);
    expect("2 (#4011): a filter that only the repository sets up is not run, so the re-saved file counts as changed", c1.b.known && c1.b.files === 1 && !fs.existsSync(mark), `badge ${three(c1.b)}, git with the filter ${three(capsTruth)}, the filter ran: ${fs.existsSync(mark)}`);
    await g(ROOT, 'config', '--global', '--add', 'filter.caps.clean', 'tr a-z A-Z');
    const capsMine = await filtered('caps-mine', null);
    const mineTruth = await truth(capsMine);
    const mine = await open('caps-mine', capsMine);
    const c2 = await badgeWhen('the counts with the filter in ~/.gitconfig', mine.id, (b) => b.known);
    expect('2 (#4011): set up with git config --global, the filter is applied', c2.b.known && c2.b.files === 0 && mineTruth.files === 0, `badge ${three(c2.b)}, git ${three(mineTruth)}`);
    if (large) {
      const lt = await truth(large);
      const pointer = await g(large, 'show', 'HEAD:big.bin');
      const lw = await open('large', large);
      const c3 = await badgeWhen('the counts with git-lfs', lw.id, (b) => b.known);
      expect('2 (#4011): git-lfs set up in the repository is applied: a re-saved large file is not a change', c3.b.known && c3.b.files === 0 && lt.files === 0 && /git-lfs/.test(pointer), `badge ${three(c3.b)}, git ${three(lt)}, committed as "${pointer.split('\n')[0]}"`);
    } else log('           2 (#4011): git-lfs: not tried, this machine has none');
  });

  // ==== 3
  const ask = {};
  await row('3', async () => {
    const dir = await repository('ask');
    await g(dir, 'switch', '-q', '-c', 'feat');
    w(dir, 'feature.txt', 'a feature\n');
    await g(dir, 'add', '-A');
    await g(dir, 'commit', '-q', '-m', 'A feature');
    await g(dir, 'push', '-q', '-u', 'origin', 'feat');
    await g(dir, 'switch', '-q', 'main');
    Object.assign(ask, await open('ask', dir));
    let n = contacts('ask');
    const settled = async () => { await waitFor('the step', async () => { const s = await ship(); return s?.step === 'createPr' && s.label !== 'Loading…'; }, 15_000); return ship(); };

    await gitPage(ask);
    let s = await settled();
    expect('3 (#4011): default branch known, on it: Create PR cannot be pressed and says why', s?.off && /On the default branch/.test(s.why), JSON.stringify(s));
    await g(dir, 'switch', '-q', 'feat');
    await gitPage(ask);
    s = await settled();
    await pressShip();
    let d = await waitFor('the dialog', dialog, 5000);
    expect('3 (#4011): default branch known, on another branch: Create PR opens at once and nobody asks the server', !s?.off && d?.which === 'git-ship-createPr' && contacts('ask') === n, `${JSON.stringify(s)}, dialog ${JSON.stringify(d)}, ${contacts('ask') - n} contacts`);
    await key('Escape');

    await g(dir, 'remote', 'set-head', 'origin', '-d');
    await g(dir, 'switch', '-q', 'main');
    n = contacts('ask');
    await gitPage(ask);
    s = await settled();
    await sleep(2000);
    expect('3 (#4011): default branch unknown, on it: the button can be pressed, and the server was not asked for it', s && !s.off && !s.why && contacts('ask') === n, `${JSON.stringify(s)}, ${contacts('ask') - n} contacts; git: ${await g(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD').catch(() => 'origin/HEAD is not set')}`);
    await pressShip();
    await waitFor('the reason', async () => /default branch/i.test((await ship())?.why ?? ''), 20_000);
    s = await ship(); d = await dialog();
    expect('3 (#4011): pressed there, it asks the server and then says why no pull request can come from it', contacts('ask') > n && /On the default branch/.test(s?.why ?? '') && !d, `${contacts('ask') - n} contacts, ${JSON.stringify(s)}, dialog: ${!!d}; git: ${(await g(dir, 'ls-remote', '--symref', 'origin', 'HEAD')).split('\n')[0]}`);
    await h.shot('git-3-on-the-default-branch');

    // A server that takes the connection and never says a word.
    const open_ = new Set(); let calls = 0;
    const server = net.createServer((c) => { calls++; open_.add(c); c.on('error', () => {}); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      const silent = await repository('silent', { remote: false });
      await g(silent, 'switch', '-q', '-c', 'feat');
      await g(silent, 'remote', 'add', 'origin', `git://127.0.0.1:${server.address().port}/acme/silent.git`);
      for (const b of ['main', 'feat']) { await g(silent, 'update-ref', `refs/remotes/origin/${b}`, 'HEAD'); await g(silent, 'config', `branch.${b}.remote`, 'origin'); await g(silent, 'config', `branch.${b}.merge`, `refs/heads/${b}`); }
      const quiet = await open('silent', silent);
      const up = await gitPage(quiet);
      s = await settled();
      const tookToShow = up.ms;
      expect('3 (#4011): with a server that never answers, the page is there without waiting for it', up.ok && tookToShow < 10_000 && s && !s.off && calls === 0, `shown after ${secs(tookToShow)}, ${JSON.stringify(s)}, ${calls} connections`);
      const t0 = Date.now();
      await pressShip();
      await waitFor('a connection', () => calls > 0, 5000);
      const busy = await ship();
      const live = await evaluate("document.querySelectorAll('[data-git-worktree-row]').length");
      await waitFor('the reason', async () => !!(await ship())?.why, 25_000);
      s = await ship();
      expect('3 (#4011): only the press asks it; the page stays, and the button gives up with a reason', calls > 0 && busy?.label === 'Loading…' && live > 0 && /The default branch is unknown/.test(s?.why ?? ''), `${calls} connections, meanwhile "${busy?.label}" with ${live} worktree rows; after ${secs(Date.now() - t0)} ${JSON.stringify(s)}`);
      await h.shot('git-3-silent-server');
    } finally { for (const c of open_) c.destroy(); server.close(); }
  });

  // ==== 4
  /** Presses the ship button and types at once, as fast as the keys go: no click into the field. */
  async function typeAtOnce(text) {
    await pressShip();
    for (const c of text.slice(0, 3)) await key(c);
    await insert(text.slice(3));
    await sleep(200);
    return dialog();
  }
  await row('4', async () => {
    const dir = await repository('write', { files: { 'a.txt': 'one\n', 'b.txt': 'one\n' } });
    fs.appendFileSync(path.join(dir, 'a.txt'), 'two\n');
    fs.rmSync(path.join(dir, 'b.txt'));
    w(dir, 'c.txt', 'new\n');
    const ws = await open('write', dir);
    await gitPage(ws);
    await waitFor('the step Commit', async () => { const s = await ship(); return s?.step === 'commit' && !s.off; }, 15_000);
    const d = await typeAtOnce('typed at once');
    expect('4 (#4019): Commit pressed and typed at once: the letters are in the field', d?.which === 'git-ship-commit' && d.value === 'typed at once' && d.focus, JSON.stringify(d));
    expect('2 (#4011): the commit dialog counts the same files as git', new RegExp(`\\b${(await truth(dir)).files} changed files`).test(d?.words ?? ''), `"${d?.words}", git ${three(await truth(dir))}`);
    await h.shot('git-4-commit');
    const was = await head(dir);
    await press("document.querySelector('[data-git-ship-submit]')");
    await waitFor('the commit', async () => await head(dir) !== was, 30_000);
    const files = (await g(dir, 'show', '--name-status', '--format=%s', 'HEAD')).split('\n').filter(Boolean);
    const closed = await waitFor('the dialog is closed', async () => !await dialog(), 10_000);
    expect('4 (#4019): and it is really committed, all of it', files[0] === 'typed at once' && files.length === 4 && (await truth(dir)).files === 0 && closed, `git: ${files.join(', ')}; left: ${three(await truth(dir))}`);

    if (!ask.dir) { log('           4 (#4019): Create PR: not tried, row 3 left no repository'); return; }
    await g(ask.dir, 'switch', '-q', 'feat');
    await gitPage(ask);
    await waitFor('the step Create PR', async () => { const s = await ship(); return s?.step === 'createPr' && !s.off; }, 15_000);
    const p = await typeAtOnce('now ');
    // Where the caret starts in the filled-in title is not claimed.
    expect('4 (#4019): Create PR pressed and typed at once: the letters are in the title', p?.which === 'git-ship-createPr' && p.focus && p.value !== 'A feature' && p.value?.replace('now ', '') === 'A feature', JSON.stringify(p));
    await h.shot('git-4-create-pr');
    await key('Enter');
    const made = await waitFor('gh pr create', () => ghCalls(ask.dir, 'pr create').at(-1), 30_000);
    const t0 = Date.now();
    const pr = readJson(at('gh.json'), {}).repos[ask.dir].prs.at(-1);
    expect('4 (#4019): and gh is asked to create it with that title, once', made?.code === 0 && ghCalls(ask.dir, 'pr create').length === 1 && pr?.title === p?.value?.trim() && pr?.headSha === await g(ask.dir, 'rev-parse', 'origin/feat'), `${JSON.stringify(made?.args)}; pull request ${JSON.stringify(pr)}`);
    await waitFor('the dialog is closed', async () => !await dialog(), 10_000);
    await home();
    const b = await badgeWhen('the new pull request in the sidebar', ask.id, (x) => /^#/.test(x.pr), 40_000);
    expect('13 (#3850): a pull request made on the Git page is in the sidebar at once, not after five minutes', b.ok && Date.now() - t0 < 20_000 && b.b.pr.startsWith(`#${pr?.number} `), `"${b.b.pr}" ${secs(Date.now() - t0)} after gh made #${pr?.number}`);
  });

  // ==== 13, the badge after a commit
  await row('13', async () => {
    const dir = await repository('commit');
    const ws = await open('commit', dir);
    await badgeWhen('the clean badge', ws.id, (b) => b.known && b.files === 0);
    await type(ws.pty, 'echo more >> readme.txt');
    const dirty = await badgeWhen('the changed file in the badge', ws.id, (b) => b.files === 1, 40_000);
    // Right after wmux read the counts: the worst moment for numbers that are kept 15 s.
    const was = await head(dir);
    await type(ws.pty, 'git commit -qam more');
    await waitFor('the commit', async () => await head(dir) !== was, 15_000, 100);
    const after = await badgeWhen('the badge after the commit', ws.id, (b) => b.known && b.files === 0 && b.ahead === 1, 45_000);
    const real = await truth(dir);
    expect('13 (#3850): the badge right after a commit in the pane does not keep the old numbers for 15 seconds', dirty.ok && after.ok && after.ms < 12_000, `right after ${secs(after.ms)}: ${three(after.b)}, ${after.b.ahead} ahead; git ${three(real)}, ${await g(dir, 'rev-list', '--count', '@{u}..')} ahead`);
  });

  // ==== 5
  await row('5', async () => {
    const dir = await repository('switch', { remote: false });
    const ws = await open('switch', dir);
    const steps = [['zsh', 'from-zsh'], ['bash', 'from-bash']];
    for (const [shell, branch] of steps) {
      if (shell === 'bash') { await type(ws.pty, 'bash'); const f = at('in-bash'); await waitFor('bash', async () => { await type(ws.pty, `echo "$BASH_VERSION" > '${f}'`); await sleep(500); return fs.existsSync(f) && fs.readFileSync(f, 'utf8').trim(); }, 15_000, 500); }
      await type(ws.pty, `git switch -q -c ${branch}`);
      const b = await badgeWhen(`the branch after git switch in ${shell}`, ws.id, (x) => x.branch.startsWith(branch), 15_000);
      expect(`5 (#4009): the branch after git switch in ${shell}`, b.ok, `"${b.b.branch}" after ${secs(b.ms)}, git ${await g(dir, 'rev-parse', '--abbrev-ref', 'HEAD')}`);
    }
    const [, major, minor] = /(\d+)\.(\d+)/.exec(await g(ROOT, '--version'));
    if (+major < 2 || (+major === 2 && +minor < 45)) { log(`           5 (#4009): reftable: not tried, this machine's git is ${major}.${minor}`); return; }
    const table = at('reftable');
    await g(ROOT, 'init', '-q', '--ref-format=reftable', '-b', 'trunk', table);
    w(table, 'a.txt', 'one\n');
    await g(table, 'add', '-A');
    await g(table, 'commit', '-q', '-m', 'first');
    const tw = await open('reftable', table);
    const seen = new Set();
    const shows = (x) => (b) => { seen.add(b.branch); return b.branch === x; };
    const first = await badgeWhen('the branch of the reftable repository', tw.id, shows('trunk'), 40_000);
    await type(tw.pty, 'git switch -q -c other');
    const next = await badgeWhen('its branch after git switch', tw.id, shows('other'), 45_000);
    const now = await g(table, 'symbolic-ref', '--short', 'HEAD');
    expect("5 (#4009): a repository in git's reftable format shows its branch, never .invalid", first.ok && next.ok && ![...seen].some((x) => x.includes('invalid')), `"${first.b.branch}" after ${secs(first.ms)}, after git switch "${next.b.branch}" after ${secs(next.ms)}; seen: ${JSON.stringify([...seen])}; git ${now}; its HEAD file: ${fs.readFileSync(path.join(table, '.git', 'HEAD'), 'utf8').trim()}`);
  });

  // ==== 11
  await row('11', async () => {
    if (!lane.pty) throw new Error('no agent');
    const alive = await waitFor('wmux knows the agent process is alive', () => evaluate(`window.electronAPI.pty.list().then((l) => (l.sessions ?? l).some((s) => s.id === ${JSON.stringify(lane.pty)} && s.agentProcessAlive === true))`), 45_000, 1000);
    if (!alive) throw new Error('the stand-in agent was not recognised: nothing could be told to it');
    await home();
    // The window reads who is alive every 15 s; before that it drops a notice.
    await sleep(17_000);
    const { dir } = lane;
    const told = () => jsonLines(agentLog).filter((e) => e.event === 'prompt' && e.text.startsWith('[wmux]')).map((e) => e.text);
    const count = (words) => told().filter((t) => t.includes(words)).length;
    const CANCELLED = 'PR #71: a check was cancelled, none failed';
    const FAILED = 'CI failed';
    let step = 0;
    const [ok, runs, no] = [['COMPLETED', 'SUCCESS'], ['IN_PROGRESS', ''], (c) => ['COMPLETED', c]];
    /** The pull request is so on the server; renaming the branch makes wmux look again at once
     *  (it keeps an answer for five minutes), and the next poll, at most 5 s later, acts on it. */
    async function becomes(change, { settle = 7500 } = {}) {
      gh((s) => change(s.repos[dir]));
      const t = Date.now();
      const name = `work${++step}`;
      await g(dir, 'branch', '-m', name);
      const asked = await waitFor(`wmux looks at the pull request again (${name})`, () => ghCalls(dir, STATUS, t).length > 0, 20_000);
      const b = await badgeWhen(`the sidebar shows ${name}`, lane.id, (x) => x.branch === name, 10_000);
      await sleep(settle);
      return { asked: !!asked, b: (await badge(lane.id)) ?? b.b };
    }
    const checks = (...list) => list.map(([status, conclusion], i) => ({ name: ['build', 'lint'][i], status, conclusion }));
    const pr = (number, set) => (r) => { Object.assign(r.prs.find((p) => p.number === number), set); r.down = false; r.current = number; };
    const down = (r) => { r.down = true; };
    const cycles = () => readJson(path.join(h.DATA, 'pr-fix-cycles.json'), { prs: {} }).prs;
    const url = (n) => `https://${HOST}/acme/checks/pull/${n}`;
    const todos = async (n) => (await evaluate('window.electronAPI.metadata.prCiTodos()')).filter((t) => t.url === url(n));
    const asked = [];
    const go = async (...a) => { const r = await becomes(...a); asked.push(r.asked); return r; };

    await go(pr(71, { checks: checks(no('CANCELLED'), runs) }));
    expect('11 (#4013): a cancelled check while another still runs: nothing is told yet', told().length === 0, JSON.stringify(told()));
    await go(pr(71, { checks: checks(no('CANCELLED'), ok) }), { settle: 0 });
    await waitFor('the notice about the cancelled check', () => count(CANCELLED) > 0, 40_000);
    expect('11 (#4013): nothing else failed or runs: the agent is told once, in those words', count(CANCELLED) === 1 && count(FAILED) === 0, JSON.stringify(told()));
    expect('11 (#4013): a cancelled check is no failed fix', !cycles()[url(71)], JSON.stringify(cycles()));
    await go(pr(71, { checks: checks(runs, ok) }));
    await go(pr(71, { checks: checks(no('CANCELLED'), ok) }));
    expect('11 (#4013): started again and cancelled again on the same commit: not told again', count(CANCELLED) === 1 && told().length === 1, JSON.stringify(told()));
    await go(down);
    await go(pr(71, {}));
    expect('11 (#4013): after a short network problem: not told again', told().length === 1, JSON.stringify(told()));

    await g(dir, 'commit', '-q', '--allow-empty', '-m', 'second');
    const second = await head(dir);
    const bad = await go(pr(71, { headSha: second, checks: checks(no('STARTUP_FAILURE'), ok) }));
    await waitFor('the notice about the failure', () => count(FAILED) > 0, 40_000);
    expect('11 (#4013): checks that could not start show as failing in the sidebar', /#71 — Open, checks failing/.test(bad.b.pr), bad.b.pr);
    expect('11 (#4013): and the agent is told CI failed, once', count(FAILED) === 1 && told().length === 2, JSON.stringify(told()));
    const todo = await waitFor('the Inbox to-do', async () => { const t = await todos(71); return t.length && t; }, 15_000);
    expect('11 (#4013): an open pull request that fails is an Inbox to-do and one failed fix (control)', todo?.length === 1 && cycles()[url(71)]?.cycles === 1, `${JSON.stringify(todo)} ${JSON.stringify(cycles()[url(71)])}`);
    await h.shot('git-11-failing');
    await gitPage(lane);
    const card = await waitFor('the pull request on the Git page', () => evaluate("document.querySelector('[data-git-current-pr]')?.textContent.trim()"), 15_000);
    await press("document.querySelector('[data-git-page-tab=\"prs\"]')");
    await press("document.querySelector('[data-git-refresh]')");
    const step71 = () => evaluate("(() => { const r = document.querySelector('[data-pr-row=\"71\"]'); return r && { step: r.querySelector('[data-pr-step]')?.dataset.prStep, dot: r.querySelector('.wmux-git-item-dot')?.title, text: r.querySelector('[data-pr-step]')?.textContent }; })()");
    await waitFor('the list says so', async () => (await step71())?.step === 'ci-failing', 15_000);
    const listed = await step71();
    expect('11 (#4013): and on the Git page, in the branch bar and in the list', /checks failing/.test(card ?? '') && listed?.step === 'ci-failing' && listed.dot === 'failing', `bar "${card}", list ${JSON.stringify(listed)}`);
    await h.shot('git-11-page');
    await home();

    await go(down);
    await go(pr(71, {}));
    expect('11 (#4013): a network problem does not repeat the failure', count(FAILED) === 1 && told().length === 2, JSON.stringify(told()));

    await g(dir, 'commit', '-q', '--allow-empty', '-m', 'third');
    const third = await head(dir);
    await go(pr(71, { headSha: third, checks: checks(ok, ok) }));
    const merged = await go(pr(71, { state: 'MERGED', checks: checks(no('FAILURE'), ok) }));
    expect('11 (#4013): merged, then a check fails: the agent is told nothing, no failed fix, no Inbox to-do', /#71 — Merged/.test(merged.b.pr) && told().length === 2 && !cycles()[url(71)] && (await todos(71)).length === 0, `"${merged.b.pr}" ${JSON.stringify(told())} ${JSON.stringify(cycles())} ${JSON.stringify(await todos(71))}`);
    gh((s) => { s.repos[dir].prs.push({ number: 72, title: 'another', state: 'OPEN', head: 'work', headSha: third, checks: [] }); });
    await go(pr(72, { checks: checks(ok, ok) }));
    const closed = await go(pr(72, { state: 'CLOSED', checks: checks(no('FAILURE'), ok) }));
    expect('11 (#4013): the same for a closed one', /#72 — Closed/.test(closed.b.pr) && told().length === 2 && !cycles()[url(72)] && (await todos(72)).length === 0, `"${closed.b.pr}" ${JSON.stringify(told())} ${JSON.stringify(cycles())} ${JSON.stringify(await todos(72))}`);

    gh((s) => { s.repos[dir].prs.push({ number: 73, title: 'a third', state: 'OPEN', head: 'work', headSha: third, checks: [] }); });
    for (const [conclusion, words] of [['ACTION_REQUIRED', 'needs an action'], ['STALE', 'went stale']]) {
      const r = await go(pr(73, { checks: checks(no(conclusion), ok) }), { settle: 1500 });
      const b = r.b.pr ? r.b : (await badgeWhen('the pull request', lane.id, (x) => !!x.pr, 10_000)).b;
      expect(`11 (#4013): a workflow that ${words} shows as failing`, /#73 — Open, checks failing/.test(b.pr), b.pr);
    }
    expect('11 (#4013): wmux looked at every one of these states (or a "not told" above means nothing)', asked.length > 0 && asked.every(Boolean), `${asked.filter(Boolean).length} of ${asked.length}`);
    log(`           all it was told: ${JSON.stringify(told())}`);
  });

  // ==== 13, the Close button: a task under the pane that started it
  await row('13, Close', async () => {
    const dir = await repository('tasks');
    const ws = await open('tasks', dir);
    const portFile = at('agent.port');
    await type(ws.pty, `${h.node} '${AGENT}' '${portFile}' '${h.resources}'`);
    const port = await waitFor('the stand-in that calls the tools', () => fs.existsSync(portFile) && fs.readFileSync(portFile, 'utf8').trim(), 20_000);
    const tool = async (m) => { const r = await (await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', body: JSON.stringify(m), signal: AbortSignal.timeout(70_000) })).json(); if (r.error) throw new Error(r.error); return r.ok; };
    await tool({ do: 'start', id: 'git' });
    const start = await tool({ do: 'call', id: 'git', tool: 'fanout_start', args: { idempotency_key: `git-${process.pid}`, titles: ['Close me'], task_prompts: ['Say hello.'] } });
    log(`           fanout_start: ${start.text.replace(/\s+/g, ' ').slice(0, 300)}`);
    const TASK = "[...document.querySelectorAll('.wmux-sidebar [data-roster-list] [data-sidebar-row]')].find((e) => /Close me/.test(e.textContent))";
    const task = await waitFor('the task in the sidebar, under its pane', async () => { await h.cli('focus-workspace', ws.id); return evaluate(`${TASK}?.dataset.sidebarRow`); }, 90_000, 1500);
    if (!task) throw new Error('no task row inside the list of panes: the Close button could not be looked at');
    /** The Close button's fill and its contrast with its own text, as drawn (colours through a canvas). */
    const look = () => evaluate(`(() => {
      const p = document.querySelector('[data-roster-list] [data-workspace-close-confirm]'); const b = p?.querySelector('.ui-btn-danger'); if (!b) return null;
      const c = document.createElement('canvas'); c.width = c.height = 1; const x = c.getContext('2d', { willReadFrequently: true });
      const rgba = (v) => { x.clearRect(0, 0, 1, 1); x.fillStyle = v; x.fillRect(0, 0, 1, 1); return [...x.getImageData(0, 0, 1, 1).data]; };
      const lum = (r) => { const f = r.slice(0, 3).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * f[0] + 0.7152 * f[1] + 0.0722 * f[2]; };
      const s = getComputedStyle(b); const [fill, ink] = [rgba(s.backgroundColor), rgba(s.color)]; const [hi, lo] = [lum(fill), lum(ink)].sort((m, n) => n - m);
      return { theme: document.documentElement.dataset.theme, text: b.textContent, fill, ink, opaque: fill[3] === 255, contrast: +((hi + 0.05) / (lo + 0.05)).toFixed(2), page: lum(rgba(getComputedStyle(document.body).backgroundColor)) };
    })()`);
    const was = (await h.cli('settings', 'get', 'theme')).out.split('=').pop()?.trim();
    for (const theme of ['mono', 'graphite']) {
      const set = await h.cli('settings', 'set', 'theme', theme);
      if (!set.ok) log(`           could not set the theme: ${set.err.trim()}`);
      await sleep(800);
      // The buttons of a row are there while the pointer is on it.
      const p = await evaluate(`(() => { const e = ${TASK}; e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return { x: r.x + 40, y: r.y + 10 }; })()`);
      await h.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...p });
      await sleep(400);
      await press(`${TASK}.querySelector('[data-workspace-action="close"]')`);
      await waitFor('the question', () => evaluate("!!document.querySelector('[data-workspace-close-confirm]')"), 5000);
      await sleep(500);
      const l = await look();
      await h.shot(`git-13-close-${theme}`);
      expect(`13 (#3850): the Close button of a task can be seen in the dark theme ${theme}`, l && l.theme === theme && l.page < 0.2 && l.opaque && l.contrast >= 2, JSON.stringify(l));
      if (theme === 'mono') await press("document.querySelector('[data-workspace-close-confirm] .ui-btn-ghost')");
    }
    await press("document.querySelector('[data-workspace-close-confirm] .ui-btn-danger')");
    const gone = await waitFor('the task is closed', async () => !await evaluate(`!!document.querySelector('[data-sidebar-row="${task}"]')`), 45_000);
    log(`           pressed, the task ${gone ? 'is gone from the sidebar' : 'is still there (see the picture)'}`);
    if (!gone) await h.shot('git-13-close-pressed');
    if (was) await h.cli('settings', 'set', 'theme', was);
  });

  // ==== the slow part, at its end
  await row('13 and 11, the slow part at its end', async () => {
    await home();
    if (slow.madeAt) {
      await waitFor('the pull request made in the pane is in the sidebar', () => slow.seen, Math.max(1000, slow.madeAt + 335_000 - Date.now()), 1000);
      const real = readJson(at('gh.json'), {}).repos[slow.made.dir];
      expect('13 (#3850): a pull request made with gh in the pane is in the sidebar soon, not "no PR" for five minutes', slow.seen && slow.absent - slow.madeAt < 60_000, `made: #${real.current}; still not shown ${secs(slow.absent - slow.madeAt)} after it, ${slow.seen ? `first seen after ${secs(slow.seen - slow.madeAt)}` : 'not seen at all'}`);
    }
    if (slow.natAt) {
      const failed = await waitFor('wmux asks again after its five minutes, and the network is down', () => ghCalls(slow.nat.dir, STATUS, slow.natAt).find((c) => c.code !== 0), Math.max(1000, slow.natAt + 335_000 - Date.now()), 1000);
      await sleep(7000);
      const b = await badge(slow.nat.id);
      expect('11 (#4013): when a pull request cannot be read, the sidebar keeps it: that is not "no pull request"', failed && /#81 — Open, checks failing/.test(b?.pr ?? ''), `asked again after ${failed ? secs(failed.t - slow.natAt) : 'nothing'}, shown "${b?.pr}"`);
    }
  });
  stop = true;
}
