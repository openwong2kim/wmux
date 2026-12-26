#!/usr/bin/env node
// Entries of the changelog nobody saw in the packaged app, tried in one: the
// rows that need a restart, and those of Linux. macOS and Linux.
//
//   node rows.mjs --install <.deb|.app> --out <dir> [--part quick|night]
//
// Every row stands for itself: one that cannot go on does not stop the next.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  CLI, DATA, HOME, MAC, STAND_IN, USER_DATA, checks, cli, daemon, evaluate, expect, flag, install, json, jsonl, lines, log, out, port, processes,
  ptys, quit, rpc, screen, sessions, shot, sleep, split, start, starts, type, up, waitFor, cdp,
} from './app.mjs';

const CLAUDE = path.join(HOME, '.claude', 'settings.json');
const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=t@localhost', '-c', 'user.name=t', '-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const repoAt = (name, ...init) => { const dir = path.join(HOME, 'repos', name); fs.mkdirSync(dir, { recursive: true }); git(dir, 'init', '-q', '-b', 'main', ...init); return dir; };
const write = (dir, files) => { for (const [n, t] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, n)), { recursive: true }); fs.writeFileSync(path.join(dir, n), t); } };
const commit = (dir, m) => { git(dir, 'add', '-A'); git(dir, 'commit', '-qm', m); };
const pageText = () => evaluate('document.body.innerText').catch(() => '');
const open = async (page) => { const ok = await evaluate(`(() => { const b = document.querySelector('[data-sidebar-nav="${page}"]'); b?.click(); return !!b; })()`); await sleep(2500); return ok; };
const press = (words) => evaluate(`(() => { const b = [...document.querySelectorAll('button')].find((x) => ${words}.test((x.textContent || '').trim())); b?.click(); return b ? b.textContent.trim() : null; })()`);
const badges = () => evaluate(`[...document.querySelectorAll('[data-git-signal]')].map((b) => ({ says: b.title, text: b.textContent, row: (b.closest('[data-workspace-id], li, [role="treeitem"]') || b.parentElement.parentElement).innerText.replace(/\\s+/g, ' ').slice(0, 160) }))`).catch(() => []);
/** Quit and start again; the daemon stays. */
let n = 0;
async function restart(what) { await quit(); await start(`again-${++n}-${what}`); if (!await up(`again-${n}-${what}`)) throw new Error('did not come up again'); await waitFor('the panes are there', async () => (await ptys()).length > 0, 60_000); await sleep(4000); }
async function row(name, fn) {
  log(`===== ${name}`);
  try { await fn(); } catch (err) { expect(`${name}: could be tried`, false, String(err.stack).slice(0, 600)); }
  await shot(name.replace(/\W+/g, '-').slice(0, 40));
}

let first;
async function setUp() {
  fs.cpSync(import.meta.dirname, STAND_IN, { recursive: true });
  fs.writeFileSync(path.join(STAND_IN, 'mode.json'), JSON.stringify({ silent: true, raw: true }));
  const npmLog = path.join(HOME, 'npm.log');
  const programs = { claude: `exec '${process.execPath}' '${path.join(STAND_IN, 'claude.mjs')}' "$@"`, npm: `echo "$*|$PWD" >> '${npmLog}'; sleep 1` };
  execFileSync('sudo', ['install', '-d', '/usr/local/bin']);
  for (const [name, body] of Object.entries(programs)) { fs.writeFileSync(`/tmp/${name}`, `#!/bin/sh\n${body}\n`, { mode: 0o755 }); execFileSync('sudo', ['rm', '-f', `/usr/local/bin/${name}`]); execFileSync('sudo', ['install', '-m', '755', `/tmp/${name}`, `/usr/local/bin/${name}`]); }
  install(path.resolve(flag('install')));
  start('first');
  if (!await up('first')) throw new Error('the app did not come up');
  await waitFor('the first-run window', () => evaluate(`(() => { const b = document.querySelector('[data-testid="first-run-wizard-skip"]'); if (b) b.click(); return !!b; })()`), 40_000);
  [first] = await waitFor('a pane', async () => { const p = await ptys(); return p.length && p; }, 60_000);
}

// #3982, #3980: before wmux's own hooks are there for good.
async function hooksAndStatusline() {
  const mine = 'echo my-own-line';
  fs.mkdirSync(path.dirname(CLAUDE), { recursive: true });
  fs.writeFileSync(CLAUDE, JSON.stringify({ statusLine: { type: 'command', command: mine } }, null, 2));
  fs.mkdirSync(path.join(HOME, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(HOME, '.codex', 'config.toml'), 'model = "gpt-test"\n');
  const wmuxLines = () => ({
    claude: [...new Set(Object.values(JSON.parse(read(CLAUDE)).hooks ?? {}).flat().flatMap((g) => g.hooks ?? []).map((h) => h.command))].filter((c) => /wmux/i.test(c)),
    codex: `${read(path.join(HOME, '.codex', 'config.toml'))}\n${read(path.join(HOME, '.codex', 'hooks.json'))}`.split('\n').filter((l) => /wmux/i.test(l) && /command|notify|=/.test(l)).map((l) => l.trim().slice(0, 200)),
  });
  const say = async (...args) => { const r = await cli('setup-hooks', ...args); log(`setup-hooks ${args.join(' ')}: ${(r.out + r.err).trim().replace(/\s*\n\s*/g, ' | ').slice(0, 900)}`); const w = wmuxLines(); log(`           Claude: ${JSON.stringify(w.claude)}`); log(`           Codex: ${JSON.stringify(w.codex)}`); return w; };
  const native = await say();
  expect('the hooks are the native helper', native.claude.some((c) => /wmux-claude-hook/.test(c)) && native.codex.some((c) => /wmux-codex-native/.test(c)), JSON.stringify([native.claude[0], native.codex[0]]).slice(0, 300));
  const node = await say('--runtime', 'node');
  expect('--runtime node moves Claude and Codex to Node', node.claude.length > 0 && !node.claude.some((c) => /wmux-claude-hook/.test(c)) && node.codex.length > 0 && !node.codex.some((c) => /wmux-codex-native/.test(c)));
  const back = await say('--runtime', 'native');
  expect('--runtime native moves both back', back.claude.some((c) => /wmux-claude-hook/.test(c)) && back.codex.some((c) => /wmux-codex-native/.test(c)));
  const line = () => JSON.parse(read(CLAUDE)).statusLine?.command;
  await cli('setup-statusline');
  expect('the statusline of the person is left alone', line() === mine, line());
  await cli('setup-statusline', '--force');
  const forced = line();
  await cli('setup-statusline', '--remove');
  expect('replaced and removed, theirs is back', /wmux/.test(forced ?? '') && line() === mine, `${forced?.slice(0, 90)} → ${line()}`);
  fs.writeFileSync(CLAUDE, JSON.stringify({ ...JSON.parse(read(CLAUDE)), statusLine: undefined }, null, 2));
}

// #4009
async function branches() {
  const shown = async (branch, ms = 30_000) => waitFor(`"${branch}" is in the sidebar`, async () => (await pageText()).includes(branch), ms, 300);
  const plain = repoAt('plain'); write(plain, { 'a.txt': 'a\n' }); commit(plain, 'one');
  await type(first, `cd '${plain}' && git switch -qc seen-in-first`);
  expect('the branch follows git switch in the login shell', await shown('seen-in-first'));
  for (const shell of MAC ? ['bash'] : ['zsh']) {
    if (!fs.existsSync(`/bin/${shell}`) && !fs.existsSync(`/usr/bin/${shell}`)) { log(`no ${shell} here`); continue; }
    await type(first, shell); await sleep(1500);
    await type(first, `git switch -qc seen-in-${shell}`);
    expect(`the branch follows git switch in ${shell}`, await shown(`seen-in-${shell}`));
    await type(first, 'exit');
  }
  let table = null;
  try { table = repoAt('reftable', '--ref-format=reftable'); } catch (err) { log(`this git has no reftable: ${String(err.message).split('\n')[0]}`); }
  if (table) {
    write(table, { 'a.txt': 'a\n' }); commit(table, 'one'); git(table, 'switch', '-qc', 'on-reftable');
    await type(first, `cd '${table}'`);
    const ok = await shown('on-reftable');
    expect('a reftable repository shows its branch, not .invalid', ok && !(await pageText()).includes('.invalid'));
    await type(first, 'git switch -qc second-on-reftable');
    expect('and follows a switch there', await shown('second-on-reftable'));
  }
}

// #4011
async function counts() {
  const inner = repoAt('inner'); write(inner, { 'i.txt': 'i\n' }); commit(inner, 'inner');
  const repo = repoAt('counted');
  write(repo, { 'changed.txt': '1\n2\n3\n', 'gone.txt': 'x\ny\n', 'saved.txt': 'same\n' });
  let lfs = false;
  try { execFileSync('git', ['lfs', 'version'], { stdio: 'ignore' }); git(repo, 'lfs', 'install', '--local'); git(repo, 'lfs', 'track', '*.bin'); write(repo, { 'big.bin': 'large file\n'.repeat(2000) }); lfs = true; } catch { log('no git-lfs here'); }
  git(repo, 'submodule', 'add', '-q', inner, 'sub');
  commit(repo, 'all');
  await type(first, `cd '${repo}' && git switch -qc counted-here`);
  await waitFor('the pane is in it', async () => (await pageText()).includes('counted-here'), 30_000);
  await sleep(20_000);
  const clean = (await badges());
  log(`           clean: ${JSON.stringify(clean)}`);
  write(repo, { 'changed.txt': '1\ntwo\n3\n4\n', 'new.txt': 'n\nn\n' });
  fs.rmSync(path.join(repo, 'gone.txt'));
  const later = new Date(Date.now() + 5000); fs.utimesSync(path.join(repo, 'saved.txt'), later, later);
  if (lfs) fs.utimesSync(path.join(repo, 'big.bin'), later, later);
  write(repo, { 'sub/i.txt': 'edited inside the submodule\n' });
  const index = fs.statSync(path.join(repo, '.git', 'index')).mtimeMs;
  await sleep(40_000);
  const sidebar = await badges();
  expect('looking left the index file as it is', fs.statSync(path.join(repo, '.git', 'index')).mtimeMs === index);
  await shot('counts-sidebar');
  await open('git'); await sleep(4000);
  const page = await pageText(); await shot('counts-git-page');
  await open('fleet'); await sleep(3000);
  const fleet = await pageText(); await shot('counts-fleet');
  await open('home');
  const own = git(repo, 'status', '--porcelain', '--ignore-submodules=dirty');
  const num = git(repo, 'diff', 'HEAD', '--numstat', '--ignore-submodules=dirty').split('\n').map((l) => l.split('\t').map(Number)).reduce((a, [x, y]) => [a[0] + (x || 0), a[1] + (y || 0)], [0, 0]);
  log(`           git itself: ${JSON.stringify(own.split('\n'))}, lines +${num[0]} −${num[1]}`);
  log(`           sidebar: ${JSON.stringify(sidebar)}`);
  fs.writeFileSync(path.join(out, 'counts.txt'), `GIT PAGE\n${page}\n\nFLEET\n${fleet}\n`);
  const mine = sidebar.find((b) => b.row.includes('counted-here')) ?? sidebar[0];
  expect('the sidebar has git\'s own numbers', !!mine && mine.text.includes(`+${num[0]}`) && mine.text.includes(`−${num[1]}`) && mine.says.includes(String(own.split('\n').length)), `${JSON.stringify(mine)} against ${own.split('\n').length} files, +${num[0]} −${num[1]}`);
  // It names no files. Its lines include those of new files, the sidebar's do not.
  expect('the Git page counts the same files', page.replace(/\s+/g, ' ').includes(`${own.split('\n').length} files`), /\d+ files[\s\S]{0,12}/.exec(page)?.[0].replace(/\s+/g, ' '));
}

// #3902
async function hookComesBack() {
  await cli('setup-hooks');
  const file = path.join(DATA, 'hooks', 'wmux-claude-hook');
  expect('the hook program is there', fs.existsSync(file));
  fs.rmSync(file, { force: true });
  await restart('hook');
  const back = await waitFor('the hook program is back', () => fs.existsSync(file) && (fs.statSync(file).mode & 0o111) !== 0, 90_000);
  expect('a deleted hook program is put back at the next start', back);
  const since = Date.now(); const before = starts().length;
  const pane = await split('right');
  await type(pane, 'claude');
  await waitFor('the stand-in runs', () => starts().length > before, 40_000);
  await sleep(12_000);
  const hooks = jsonl('hooks.jsonl').filter((h) => h.t > since);
  expect('and the agent\'s hooks run through it', hooks.length > 0 && hooks.every((h) => h.ok) && hooks.some((h) => /Stop/.test(h.event)), `${hooks.length} runs, ${hooks.filter((h) => !h.ok).length} failed, ${[...new Set(hooks.map((h) => h.event))].join(' ')}`);
}

// #4026
async function foundMerge() {
  const npm = path.join(HOME, 'npm.log');
  const make = (name) => {
    const repo = repoAt(name); write(repo, { 'f.txt': 'a\n', 'package.json': '{"name":"t","scripts":{"test":"true","lint":"true"}}\n' }); commit(repo, 'base');
    git(repo, 'checkout', '-qb', 'feat'); write(repo, { 'f.txt': 'feat\n', 'g.txt': 'new\n' }); commit(repo, 'feat');
    git(repo, 'checkout', '-q', 'main'); write(repo, { 'h.txt': 'main\n' }); commit(repo, 'main moves on');
    const folder = path.join(path.dirname(repo), `${name}-worktrees`, '.wmux-merge-feat');
    git(repo, 'worktree', 'add', '-q', '--detach', folder, 'main'); git(folder, 'merge', '--no-commit', '--no-ff', 'feat');
    return { repo, folder };
  };
  const { repo, folder } = make('merged');
  await type(first, `cd '${repo}'`);
  await sleep(4000);
  fs.rmSync(npm, { force: true });
  await restart('merge');
  await cli('focus-pane', (await json('list-panes'))?.panes?.find((p) => p.surfacePtyIds?.includes(first))?.id ?? '');
  await open('git');
  const there = await waitFor('the page shows the merge', async () => /Run checks/.test(await pageText()), 40_000);
  await shot('merge-found');
  await sleep(15_000);
  expect('a merge found after a restart waits: nothing was started', there && !fs.existsSync(npm), read(npm));
  log(`           pressed ${JSON.stringify(await press('/^Run checks$/'))}`);
  await waitFor('its checks have run', () => read(npm).split('\n').filter(Boolean).length >= 2, 40_000);
  await sleep(4000);
  const ran = read(npm).split('\n').filter(Boolean);
  expect('Run checks starts them once, in the merge\'s folder', ran.length === 2 && ran[0].startsWith('test|') && ran[1].startsWith('run lint|') && ran.every((l) => fs.realpathSync(l.split('|')[1]) === fs.realpathSync(folder)), JSON.stringify(ran));
  await shot('merge-checked');
  const base = git(repo, 'rev-parse', 'main');
  log(`           pressed ${JSON.stringify(await press('/^Discard$/'))}`);
  await sleep(1500);
  if (fs.existsSync(folder)) log(`           pressed again ${JSON.stringify(await press('/^(Discard|Confirm|Yes).*/'))}`);
  const gone = await waitFor('its folder is gone', () => !fs.existsSync(folder), 15_000);
  expect('Discard takes it away and leaves main as it was', gone && git(repo, 'rev-parse', 'main') === base);
  await open('home');
}

// #3850
async function reloads() {
  const all = await ptys();
  for (let round = 1; round <= 4; round++) {
    for (let i = 0; i < 5; i++) { await cdp('Page.reload', {}).catch(() => undefined); await sleep(150 + 250 * i); }
    await up('reload').catch(() => undefined);
    await waitFor('the panes are there', async () => (await ptys()).length === all.length, 60_000);
    await sleep(3000);
    for (const [i, pty] of all.entries()) {
      if (starts().some((s) => s.pty === pty)) continue;
      const word = `round${round}pane${i}`;
      await type(pty, `echo ${word}-$((40+2))`);
      const seen = await waitFor(`pane ${i} answers`, async () => (await screen(pty)).some((l) => l.includes(`${word}-42`)), 15_000, 300);
      expect(`after ${5 * round} reloads pane ${i} takes keys and shows its output`, seen);
    }
  }
}

// #4096, last: an hour of the daemon's own clock, and 14 of the machine's.
async function night() {
  const silent = await split('down');
  const stashed = await split('down');
  await type(silent, 'echo silent-shell'); await type(stashed, 'echo stashed-shell');
  await sleep(1500);
  log(`stashed: ${await evaluate(`(() => { const b = [...document.querySelectorAll('button[aria-label="Stash pane"]')].at(-1); b?.click(); return !!b; })()`)}`);
  await sleep(3000);
  // The daemon looks once an hour from its own start: a new one, so that the hour is known.
  await quit(); await cli('daemon', 'stop'); await sleep(2000);
  const began = Date.now();
  start('evening'); if (!await up('evening')) throw new Error('did not come up');
  const agentPane = starts().at(-1)?.pty;
  await waitFor('every pane has a shell', async () => (await ptys()).length > 0, 60_000);
  await sleep(20_000);
  const runs = starts().length;
  const pane = await split('right'); await type(pane, 'claude');
  await waitFor('an agent waits at its prompt', () => starts().length > runs, 40_000);
  await sleep(45_000);
  const held = [...new Set([...(await ptys()), stashed])];
  const d = await daemon();
  await quit();
  const made = await rpc(path.join(DATA, 'daemon.sock'), path.join(DATA, 'daemon-auth-token'), 'daemon.createSession', { id: 'held-by-nobody', cmd: MAC ? '/bin/zsh' : '/bin/bash', cwd: HOME, cols: 80, rows: 24 }).catch((e) => ({ error: e.message }));
  log(`a terminal nobody holds: ${JSON.stringify(made).slice(0, 200)}`);
  const shellsOf = async () => (await processes()).filter((p) => p.ppid === d.pid).map((p) => `${p.pid} ${p.cmd.slice(0, 40)}`);
  const list = async () => (await sessions()).map((s) => ({ id: s.id, state: s.state, pid: s.pid }));
  const evening = await list(); const shells = await shellsOf();
  log(`           in the evening: ${JSON.stringify(evening)}; ${shells.length} shells`);
  const left = 58 * 60_000 - (Date.now() - began);
  log(`waiting ${Math.round(left / 60_000)} minutes for the daemon's hourly look`);
  await sleep(Math.max(0, left));
  // Forward only for the look itself: this machine talks to GitHub by its clock.
  const real = Date.now(); const mono = process.hrtime.bigint();
  const setClock = (ms) => execFileSync('sudo', MAC ? ['date', '-u', new Date(ms).toISOString().replace(/^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d).*$/, '$2$3$4$5$1.$6')] : ['date', '-u', '-s', `@${Math.floor(ms / 1000)}`], { stdio: 'ignore' });
  if (MAC) execFileSync('sudo', ['systemsetup', '-setusingnetworktime', 'off'], { stdio: 'ignore' }); else { try { execFileSync('sudo', ['timedatectl', 'set-ntp', 'false'], { stdio: 'ignore' }); } catch { /* not there */ } }
  try {
    setClock(real + 14 * 3600_000);
    log(`the clock says ${new Date().toISOString()}`);
    await sleep(5 * 60_000);
    const morning = await list(); const now = await shellsOf();
    log(`           14 hours later: ${JSON.stringify(morning)}; ${now.length} shells`);
    const lost = evening.filter((s) => held.includes(s.id) && !morning.some((m) => m.id === s.id && m.state !== 'dead'));
    expect('every terminal a pane holds is still there, the stashed one and the agent\'s too', lost.length === 0 && held.length >= 4, `${held.length} held, lost ${JSON.stringify(lost)}`);
    if (!made.error) expect('the one nobody holds was ended', !morning.some((m) => m.id === 'held-by-nobody' && m.state !== 'dead'));
    const survivors = shells.filter((s) => now.some((x) => x.split(' ')[0] === s.split(' ')[0]));
    log(`           the same shells: ${survivors.length} of ${shells.length}`);
    start('morning'); if (!await up('morning')) throw new Error('did not come up in the morning');
    await sleep(15_000);
    expect('the same daemon', (await daemon())?.pid === d.pid);
    expect('the agent still waits: it was not started again', starts().length === runs + 1 && starts().at(-1) && (() => { try { process.kill(starts().at(-1).pid, 0); return true; } catch { return false; } })());
    const answers = []; for (const id of (await ptys()).filter((p) => p !== pane && p !== agentPane)) { await type(id, 'echo good-morning-$((40+2))'); answers.push(!!await waitFor('a pane answers', async () => (await screen(id)).some((l) => l.includes('good-morning-42')), 15_000, 300)); }
    expect('the panes take keys in the morning', answers.length > 0 && answers.every(Boolean), JSON.stringify(answers));
    await shot('morning');
  } finally { setClock(real + Number((process.hrtime.bigint() - mono) / 1_000_000n)); }
}

let failed = false;
try {
  await setUp();
  const part = flag('part');
  if (part !== 'night') {
    await row('3982 and 3980 hooks to Node and back, the own statusline', hooksAndStatusline);
    await row('4009 the branch in every shell', branches);
    await row('4011 the counts', counts);
    await row('3902 the deleted hook program', hookComesBack);
    await row('4026 a merge found after a restart', foundMerge);
    await row('3850 a window that reconnects fast', reloads);
  }
  if (part !== 'quick') await row('4096 a quiet night', night);
} catch (err) { failed = true; log(`could not go on: ${err.stack}`); await shot('stopped-here'); }
finally {
  for (const [name, dir] of [['daemon', path.join(DATA, 'logs')], ['main', path.join(USER_DATA, 'logs')]]) for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) if (/\.log/.test(f)) { fs.mkdirSync(path.join(out, 'logs', name), { recursive: true }); fs.copyFileSync(path.join(dir, f), path.join(out, 'logs', name, f)); }
  if (fs.existsSync(path.join(STAND_IN, 'beats'))) fs.cpSync(path.join(STAND_IN, 'beats'), path.join(out, 'beats'), { recursive: true });
  const bad = checks.filter((c) => !c.ok);
  log(`===== ${checks.length - bad.length} of ${checks.length} as expected${bad.length ? `; UNEXPECTED: ${bad.map((c) => c.what).join('; ')}` : ''}`);
  fs.writeFileSync(path.join(out, 'log.txt'), `${lines.join('\n')}\n`);
  fs.writeFileSync(path.join(out, 'checks.json'), JSON.stringify(checks, null, 2));
  void port; void CLI;
  process.exit(failed || bad.length ? 1 : 0);
}
