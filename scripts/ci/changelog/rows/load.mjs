// Rows 24 (#4086), 25 (#4084) and 28 (#4077) of changelog-to-try.md, Linux:
// wmux under load. Its helpers: load-tools.mjs (a logging `git`, large
// repositories, long lines) and load-pane.mjs (what runs inside a pane).
//
// How wmux takes its turns (src/main/git/gitSlots.ts): git it runs by itself
// starts while fewer than min(4, max(2, processors / 2)) run, what was asked for
// counted, and one always goes on. The person's: a diff they open (diff.handler
// readDiff), and every git through main/git/git.ts and the task worktrees. The
// Git page's commit goes past the turns altogether (shipActions spawnRun).
// Its own: badges, the files two worktrees both change, the counts on the Git
// page and in Fleet, a work gate's reads.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GIT, GitLog, SLOW_LINES, fileName, isBadge, isOwn, makeBare, oldCost, peak, whole, wrapper, writers } from '../load-tools.mjs';

export const title = 'Rows 24, 25 and 28: wmux\'s own git in turns, a large new worktree, very long lines';
export const minutes = 15;

const HERE = path.resolve(import.meta.dirname, '..');
const PANE = path.join(HERE, 'load-pane.mjs');
const FAKE_CLAUDE = path.resolve(HERE, '../../fixtures/fake-agents/claude.mjs');
const ROOT = path.join(os.homedir(), 'load-rows');
const CTL = path.join(ROOT, 'control');
const PANES = path.join(ROOT, 'panes');
const FILES = 30_000;
const REPOS = 4;
const WORKSPACES = 20;
const CORES = os.availableParallelism();
const SLOTS = Math.min(4, Math.max(2, Math.floor(CORES / 2)));
const str = (v) => JSON.stringify(v);
const short = (v, n = 300) => (typeof v === 'string' ? v : JSON.stringify(v) ?? '').replace(/\s+/g, ' ').slice(0, n);
const secs = (ms) => (Number.isFinite(ms) ? `${(ms / 1000).toFixed(1)} s` : 'never');
const ms = (v) => (Number.isFinite(v) ? `${Math.round(v)} ms` : 'never');
const median = (v) => { const s = v.filter(Number.isFinite).sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : NaN; };
const jsonLines = (file) => { try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }); } catch { return []; } };
/** Runs by the app itself, not by a pane, `gh` or a hook. */
const ofApp = (h, runs) => { const pid = h.port()?.pid; return runs.filter((r) => r.ppid === pid); };

/** Before the app starts: 4 repositories with 5 worktrees each, and one with a server for the tasks. */
export async function before(h) {
  fs.rmSync(ROOT, { recursive: true, force: true });
  for (const d of [CTL, PANES]) fs.mkdirSync(d, { recursive: true });
  const t0 = Date.now();
  const base = path.join(ROOT, 'base.git');
  await makeBare(h.git, base, FILES, h.env);
  const writing = ['-c', `checkout.workers=${CORES}`];
  await h.git(ROOT, ...writing, 'clone', '-q', base, path.join(ROOT, 'tasks'));
  for (let k = 0; k < WORKSPACES; k++) {
    const main = path.join(ROOT, `repo${k % REPOS}`);
    const dir = folder(k);
    // Two names for the same commit: going from one to the other makes wmux read the folder anew.
    if (k < REPOS) { await h.git(ROOT, ...writing, 'clone', '-q', base, main); await h.git(main, 'switch', '-q', '-c', `w${k}-a`); } else await h.git(main, ...writing, 'worktree', 'add', '-q', '--no-track', '-b', `w${k}-a`, dir, 'main');
    await h.git(dir, 'branch', '--no-track', `w${k}-b`);
    for (const [key, v] of [['user.name', 'Test'], ['user.email', 'test@example.invalid']]) if (k < REPOS) await h.git(main, 'config', key, v);
    for (let i = 0; i < edits(k); i++) fs.appendFileSync(path.join(dir, edited(k, i)), `// edited in ${k}\n`);
    fs.writeFileSync(path.join(dir, `new-${k}.txt`), 'new\n');
  }
  await h.sleep(1100);
  let took = 0;
  for (let k = 0; k < WORKSPACES; k++) { await h.git(folder(k), 'status', '--porcelain'); const t = Date.now(); await h.git(folder(k), 'status', '--porcelain'); took += Date.now() - t; }
  h.log(`${REPOS} repositories with ${WORKSPACES} folders of ${FILES} files made in ${secs(Date.now() - t0)}; one git status takes ${Math.round(took / WORKSPACES)} ms; ${CORES} processors`);
}
const folder = (k) => path.join(ROOT, k < REPOS ? `repo${k}` : `repo${k % REPOS}-w${k}`);
const edits = (k) => 3 + (k % 7);
/** A file of its own for every workspace, so that no two worktrees change the same. */
const edited = (k, i) => fileName(k * 100 + i);

export default async function (h) {
  if (h.MAC) { h.log('           rows 24, 25 and 28 are for Linux: the logging git needs bash 5'); return; }
  const put = [];
  /** Puts a program into /usr/local/bin until the end; what stood there comes back. */
  const install = (name, text) => {
    const at = `/usr/local/bin/${name}`;
    put.push([at, fs.existsSync(at) ? fs.readFileSync(at) : null]);
    sudoWrite(at, text);
  };
  const rows = [
    ['28 (#4077)', 2.4, longLines],
    ['24 (#4086)', 7.2, turns],
    ['25 (#4084)', 4.6, newWorktree],
  ];
  try {
    for (const [name, mins, fn] of rows) {
      h.log(`--- row ${name}`);
      if (name.startsWith('24')) {
        install('git', wrapper(CTL));
        // No pull requests, and at once: `gh` is not what is measured here.
        if (!fs.existsSync('/usr/local/bin/gh')) install('gh', '#!/bin/sh\n[ "$1" = pr ] && echo "no pull requests found" >&2\nexit 1\n');
      }
      const state = { over: false };
      // Nothing of a row that is out of time acts on the window or is counted later.
      const own = new Proxy(h, { get: (t, k) => (typeof t[k] === 'function' ? (...a) => { if (state.over) throw new Error(`row ${name} is over`); return t[k](...a); } : t[k]) });
      let timer;
      const t0 = Date.now();
      try {
        await Promise.race([fn(own, install), new Promise((_, no) => { timer = setTimeout(() => no(new Error(`not done in ${mins} minutes`)), mins * 60_000); })]);
      } catch (err) {
        h.expect(`${name}: went to its end`, false, short(err.stack ?? err, 700));
        await h.shot(`load-${name.slice(0, 2)}-stopped-here`);
      }
      state.over = true;
      clearTimeout(timer);
      for (const f of ['hold-add', 'hold-status']) fs.rmSync(path.join(CTL, f), { force: true });
      await h.evaluate("!!document.querySelector('[role=\"dialog\"]')").then((d) => d && h.key('Escape')).catch(() => {});
      h.log(`           row ${name} took ${secs(Date.now() - t0)}`);
    }
  } finally {
    for (const [at, was] of put.reverse()) { try { if (was) sudoWrite(at, was); else execFileSync('sudo', ['rm', '-f', at]); } catch (err) { h.log(`           ${at} is not as it was: ${err.message}`); } }
    for (const d of [CTL, PANES]) fs.cpSync(d, path.join(h.dir, path.basename(d)), { recursive: true });
  }
}
function sudoWrite(at, text) {
  const tmp = path.join(os.tmpdir(), `load-${path.basename(at)}`);
  fs.writeFileSync(tmp, text);
  execFileSync('sudo', ['install', '-d', path.dirname(at)]);
  execFileSync('sudo', ['install', '-m', '755', tmp, at]);
}

// ==== row 28

async function longLines(h) {
  const cost = oldCost();
  const worst = Math.max(...cost.map((c) => c.ms));
  h.log(`           what reading these lines took with the patterns of 4.20.0, by this machine: ${cost.map((c) => `${c.name} ${c.ms} ms`).join(', ')}`);

  // ---- what wmux says of rows like Qwen's, in a pane without long lines
  /** The states wmux gives a pane's agent while `until` is not reached. */
  const states = async (pty, until, limit) => {
    const seen = []; const end = Date.now() + limit;
    while (Date.now() < end && !until()) {
      const a = (await h.panes()).flatMap((p) => p.agents ?? []).find((x) => x.ptyId === pty);
      const s = a ? `${a.agentName} ${a.agentStatus}` : 'none';
      if (seen.at(-1) !== s) seen.push(s);
      await h.sleep(250);
    }
    return seen;
  };
  const control = await h.workspace('load control');
  const controlLog = path.join(ROOT, 'control-frames.log');
  await h.type(control.pty, `${h.node} '${PANE}' frames '${controlLog}'`);
  await h.waitFor('the rows of the control', () => jsonLines(controlLog).length > 0, 15_000, 100);
  const plain = await states(control.pty, () => jsonLines(controlLog).some((e) => e.event === 'end'), 15_000);

  // ---- a pane that prints, beside a pane that takes keys
  const { pty: printing } = await h.workspace('load lines');
  const typing = await h.split(printing);
  if (!typing) throw new Error('no second pane');
  const keysLog = path.join(ROOT, 'keys.log');
  const linesLog = path.join(ROOT, 'lines.log');
  await h.type(typing, `${h.node} '${PANE}' keys '${keysLog}'`);
  if (!await h.waitFor('the pane that takes keys', () => jsonLines(keysLog).some((e) => e.event === 'ready'), 15_000)) throw new Error(`it did not start: ${short(await h.screen(typing))}`);
  const pane = (await h.panes()).find((p) => p.surfacePtyIds?.includes(typing));
  if (pane) await h.cli('focus-pane', pane.id);
  const came = () => jsonLines(keysLog).filter((e) => e.event === 'keys').flatMap((e) => [...e.s].map((c) => ({ c, t: e.t })));
  const boxes = `[...document.querySelectorAll('textarea[aria-label="Terminal input"], textarea.xterm-helper-textarea')].filter((t) => { const b = t.closest('[data-surface-id]') ?? t.parentElement.parentElement; return b.checkVisibility() && b.getBoundingClientRect().width > 50; })`;
  let reached = false;
  for (let i = 0; i < 6 && !reached; i++) {
    if (i) await h.evaluate(`(() => { const b = ${boxes}; b[${i - 1} % Math.max(1, b.length)]?.focus(); })()`);
    const n = came().length;
    await h.key('x');
    reached = !!await h.waitFor('the key', () => came().length > n, 1500, 50);
  }
  if (!reached) throw new Error('no key reaches the second pane');
  // A key that went to the first pane meanwhile stands at its prompt.
  await h.type(printing, 'true');

  const line = await windowLine(h);
  const sent = [];
  const first = came().length;
  let stop = false;
  const keys = (async () => {
    for (let n = 0; !stop; n++) {
      const c = String.fromCharCode(97 + (n % 26));
      sent.push({ c, t: Date.now() });
      const key = { key: c, code: `Key${c.toUpperCase()}`, windowsVirtualKeyCode: c.toUpperCase().charCodeAt(0) };
      line.send('Input.dispatchKeyEvent', { type: 'keyDown', text: c, ...key });
      line.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
      await h.sleep(50);
    }
  })();
  // The background process carries every pane: how long it leaves a question unanswered.
  const answers = [];
  const asking = (async () => { while (!stop) { const t = Date.now(); await h.daemon('daemon.web.status').catch(() => {}); answers.push({ t, ms: Date.now() - t }); await h.sleep(40); } })();
  const lag = async () => (await h.json('daemon', 'status'))?.eventLoopLagMs ?? 'not told';
  let begun; let ended; let after; let lagBefore; let lagAfter;
  try {
    await lag();
    const t0 = Date.now();
    await h.sleep(6000);
    lagBefore = await lag();
    begun = Date.now();
    await h.type(printing, `${h.node} '${PANE}' lines '${linesLog}'`);
    await h.waitFor('the long lines are printed', () => jsonLines(linesLog).some((e) => e.event === 'frames'), 45_000, 50);
    ended = Date.now();
    lagAfter = await lag();
    after = states(printing, () => jsonLines(linesLog).some((e) => e.event === 'end'), 15_000);
    await h.sleep(1500);
    answers.t0 = t0;
  } finally { stop = true; await Promise.all([keys, asking]); await h.sleep(1500); line.close(); }
  const rows = await after;
  const got = came().slice(first);
  const right = sent.filter((s, i) => got[i]?.c === s.c).length;
  const waits = sent.map((s, i) => ({ t: s.t, ms: got[i]?.c === s.c ? got[i].t - s.t : Infinity }));
  const worstOf = (list, from, to) => Math.max(0, ...list.filter((w) => w.t >= from && w.t < to).map((w) => w.ms));
  const middle = (list, from, to) => median(list.filter((w) => w.t >= from && w.t < to).map((w) => w.ms));
  const printed = jsonLines(linesLog).filter((e) => e.event === 'line');
  const from = printed[0]?.t ?? begun;
  const [k0, k1, d0, d1] = [worstOf(waits, answers.t0, begun), worstOf(waits, from - 200, ended), worstOf(answers, answers.t0, begun), worstOf(answers, from - 200, ended)];
  const each = printed.map((p, i) => { const to = printed[i + 1]?.t ?? ended; return `${p.name}: key ${ms(worstOf(waits, p.t - 200, to))}, background process ${ms(worstOf(answers, p.t - 200, to))}`; }).join('; ');
  await h.shot('load-28-long-lines');
  // Half of what the old pattern alone would have cost here, on top of what is usual.
  const more = Math.max(250, worst / 2);
  h.expect('28 (#4077): the test can tell: these lines were slow with the old patterns on this machine', worst >= 500 && printed.length === SLOW_LINES.length, `up to ${worst} ms; ${printed.length} lines of 1 MB printed`);
  h.expect('28 (#4077): the other pane goes on taking keys while lines of 1 MB are printed', k1 <= k0 + more, `longest from a key to the program in the other pane: ${ms(k0)} before, ${ms(k1)} during (allowed ${ms(k0 + more)}); the middle one ${ms(middle(waits, answers.t0, begun))} and ${ms(middle(waits, from - 200, ended))}. ${each}`);
  h.expect('28 (#4077): and no key is lost', right === sent.length, `${right} of ${sent.length} came, in order`);
  h.expect('28 (#4077): the background process is not held up by them', d1 <= d0 + more, `longest answer ${ms(d0)} before, ${ms(d1)} during (allowed ${ms(d0 + more)}); its own event loop lag (a mean since it was last asked, wmux asks too): ${lagBefore} ms before, ${lagAfter} ms over the lines`);

  // ---- an agent is still recognised
  h.log(`           Qwen's rows: without long lines ${str(plain)}, after them ${str(rows)}`);
  const words = (list) => ['waiting', 'running'].filter((w) => list.some((s) => s.endsWith(` ${w}`)));
  if (words(plain).length) h.expect('28 (#4077): after the long lines Qwen\'s rows give the same states as in a pane without them', words(plain).every((w) => words(rows).includes(w)), `without: ${plain.join(' > ')}; after: ${rows.join(' > ')}`);
  else h.log('           28 (#4077): the states of Qwen\'s rows: not tried, wmux shows none for them without long lines either');
  const agentLog = path.join(ROOT, 'claude.log');
  await h.type(printing, `FAKE_AGENT_LOG='${agentLog}' ${h.node} '${FAKE_CLAUDE}'`);
  await h.waitFor('the stand-in agent', () => jsonLines(agentLog).some((e) => e.event === 'start'), 20_000);
  let agent; let presence;
  const known = await h.waitFor('wmux names it', async () => {
    presence = (await h.daemon('daemon.deliveryPresence', { id: printing })).result;
    agent = (await h.panes()).flatMap((p) => p.agents ?? []).find((x) => x.ptyId === printing);
    return presence?.tier === 'process' && /claude/i.test(agent?.agentName ?? '') && agent.agentStatus;
  }, 45_000, 1000);
  h.expect('28 (#4077): an agent started in that pane afterwards is recognised, with its state', known, `${short(agent)}; ${short(presence, 160)}`);
  await h.shot('load-28-agent-afterwards');
}

/** One DevTools connection to the window that stays, for keys at a steady pace. */
async function windowLine(h) {
  const { port } = h.port();
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) })).json();
  const page = targets.find((t) => t.type === 'page' && t.url.startsWith('file:') && new URL(t.url).pathname.endsWith('/index.html'));
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((yes, no) => { ws.onopen = yes; ws.onerror = () => no(new Error('no connection to the window')); });
  let id = 0;
  return { send: (method, params) => ws.send(JSON.stringify({ id: ++id, method, params })), close: () => ws.close() };
}

// ==== row 24

async function turns(h) {
  const { evaluate, press, waitFor, sleep, expect, log } = h;
  const git = new GitLog(path.join(CTL, 'git.log'));
  const appRuns = () => ofApp(h, git.read());
  const going = (list) => list.filter((r) => r.e === null && Date.now() - r.s < 60_000);
  const badges = () => appRuns().filter(isBadge);

  const home = async () => {
    const there = () => evaluate("document.querySelector('[data-sidebar-nav=\"home\"]')?.getAttribute('aria-current') === 'page' && !!document.querySelector('[data-sidebar-row]')");
    if (await there()) return;
    await press("document.querySelector('[data-sidebar-nav=\"home\"]')");
    await waitFor('the Workspaces page', there, 10_000);
  };
  const all = [];
  const t0 = Date.now();
  for (let k = 0; k < WORKSPACES; k++) { const w = await h.workspace(`large ${k}`, folder(k)); all.push({ ...w, k, dir: folder(k) }); }
  log(`           ${WORKSPACES} workspaces opened in ${secs(Date.now() - t0)}`);
  if (!expect('24 (#4086): the test can see: wmux in the package takes git from the PATH', badges().length > 0, `${appRuns().length} git by the app so far, ${badges().length} for badges`)) throw new Error('nothing can be measured without the log');

  // ---- what a person does
  /** The Git page about a workspace, its branch bar there. */
  async function gitPage(ws) {
    await home();
    await h.cli('focus-workspace', ws.id);
    await sleep(300);
    await press("document.querySelector('[data-sidebar-nav=\"git\"]')");
    await waitFor('the Git page', () => evaluate("!!document.querySelector('[data-git-page-tab=\"worktrees\"]')"), 15_000);
    await press("document.querySelector('[data-git-page-tab=\"worktrees\"]')");
    const up = await waitFor('the branch bar', () => evaluate(`document.querySelector('[data-git-current-branch] .wmux-git-branch')?.title === ${str(ws.dir)} && !!document.querySelector('[data-git-diff-current]')`), 20_000, 100);
    if (!up) throw new Error(`the Git page does not show ${ws.dir}`);
  }
  /** No git of the app for half a second. */
  const quiet = () => waitFor('no git runs', () => { const runs = appRuns(); return !going(runs).length && Date.now() - Math.max(0, ...runs.slice(-200).map((r) => r.e ?? r.s)) > 500; }, 15_000, 50);
  /** wmux drops what it knew of these folders: their HEAD names another branch of the same commit. */
  let side = 'a';
  const changed = async (not) => {
    side = side === 'a' ? 'b' : 'a';
    await Promise.all(all.filter((w) => w !== not && !w.committed).map((w) => h.run(GIT, ['symbolic-ref', 'HEAD', `refs/heads/w${w.k}-${side}`], { cwd: w.dir })));
  };
  /** The reads of the once-a-minute look, asked for now and all at once by the window's own call: the same cache, the same git. */
  const look = async (not) => {
    await changed(not);
    await sleep(900);
    const mark = Date.now();
    await evaluate(`(() => { for (const id of ${str(all.filter((w) => w !== not).map((w) => w.pty))}) void window.electronAPI.metadata.request(id).catch(() => {}); return true; })()`);
    if (!await waitFor('the reads have begun', () => going(badges()).length >= 2, 4000, 10)) log('           fewer than two of them ran at one time');
    return mark;
  };
  /** Notes in the window when `button` is pressed and when `done` is first true, every 10 ms. */
  const watch = (button, done) => evaluate(`(() => {
    clearInterval(window.__load?.timer);
    const s = window.__load = { t0: null, t1: null };
    const on = (e) => { if (s.t0 === null && e.target.closest?.(${str(button)})) { s.t0 = Date.now(); removeEventListener('click', on, true); } };
    addEventListener('click', on, true);
    s.timer = setInterval(() => { if (s.t0 !== null && (${done})) { s.t1 = Date.now(); clearInterval(s.timer); } }, 10);
    return true;
  })()`);
  const seen = () => evaluate('({ t0: window.__load.t0, t1: window.__load.t1 })');
  const DIFF = '[data-git-diff-current]';
  /** Opens the diff of a workspace by its button. `busy`: called right before the press. */
  async function diff(ws, busy) {
    await gitPage(ws);
    await quiet();
    const file = edited(ws.k, 0);
    await watch(DIFF, `[...document.querySelectorAll('button')].some((b) => b.title === ${str(file)} && b.checkVisibility() && b.textContent.includes('+1'))`);
    if (busy) await busy(ws);
    if (!await press(`document.querySelector('${DIFF}')`)) throw new Error('no Diff button');
    await waitFor('the diff', async () => (await seen()).t1, 25_000, 50);
    const { t0: at, t1 } = await seen();
    const till = t1 ?? Date.now();
    const runs = appRuns();
    const beside = runs.filter((r) => isOwn(r) && r.cwd !== ws.dir && r.s < till && (r.e ?? Infinity) > at);
    const mine = runs.filter((r) => r.cwd === ws.dir && r.s >= at - 5 && r.s <= till && !isOwn(r));
    return { ms: at && t1 ? t1 - at : NaN, first: mine.length ? Math.max(0, mine[0].s - at) : NaN, beside: new Set(beside.map((r) => r.cwd)).size, till };
  }

  // ---- the diff with nothing beside it, and with the look: one after the other
  await diff(all[19]); // the first one loads the view itself
  const alone = []; const during = [];
  for (let i = 0; i < 4; i++) {
    alone.push(await diff(all[2 * i]));
    during.push(await diff(all[2 * i + 1], look));
    if (i === 0) await h.shot('load-24-diff-during');
  }
  const [a, d] = [median(alone.map((r) => r.ms)), median(during.map((r) => r.ms))];
  const list = (v) => v.map((r) => `${ms(r.ms)} (${r.beside} folders read beside it)`).join(', ');
  // The entry: about three times as long before.
  const allowed = Math.max(2 * a, a + 200);
  expect('24 (#4086): a diff opened while wmux looks at every workspace is not held up', during.every((r) => Number.isFinite(r.ms)) && d <= allowed, `middle ${ms(a)} with nothing beside it, ${ms(d)} during the look (allowed ${ms(allowed)}). Alone: ${list(alone)}. During: ${list(during)}. Its first git started ${during.map((r) => ms(r.first)).join(', ')} after the press`);
  expect('24 (#4086): the test is one: git of the look really ran beside those diffs', during.filter((r) => r.beside >= 2).length >= 3, during.map((r) => r.beside).join(', '));

  // ---- the look itself, by its own clock
  const ws = all[8];
  let caught = 0;
  const own = await diff(ws, async () => {
    const until = Date.now() + 68_000;
    let next = 0; let from = 0; let last = 0;
    while (Date.now() < until && !caught) {
      if (Date.now() >= next) { next = Date.now() + 4000; void changed(ws).catch(() => {}); }
      const now = Date.now();
      const runs = badges().slice(-80);
      // The five-second poll reads one folder after the other; only the look has two and more at one time, again and again.
      if (new Set(going(runs).map((r) => r.cwd)).size >= 2) { if (now - last > 80) from = now; last = now; }
      if (last === now && new Set(runs.filter((r) => (r.e ?? now) >= from).map((r) => r.cwd)).size >= 5) caught = now;
      await sleep(10);
    }
    if (caught) log('           the once-a-minute look has begun');
  });
  if (expect('24 (#4086): the once-a-minute look was met at its own time', caught, caught ? `${own.beside} folders read beside the diff` : 'not seen in 68 s')) expect('24 (#4086): a diff opened just then is not held up', own.ms <= allowed, `${ms(own.ms)}, with nothing beside it ${ms(a)} (allowed ${ms(allowed)})`);

  // ---- with every turn taken for long: each read of a badge made to wait 1.5 s
  const hold = path.join(CTL, 'hold-status');
  const full = await diff(all[9], (w) => { fs.writeFileSync(hold, '1.5\n'); return look(w); });
  await sleep(4000);
  const later = new Set(badges().filter((r) => r.cwd !== all[9].dir && r.s > full.till).map((r) => r.cwd)).size;
  expect('24 (#4086): a diff does not queue behind them: every read of a badge takes 1.5 s longer here', full.ms <= allowed && full.beside > 0, `${ms(full.ms)}; ${full.beside} folders read beside it, ${later} folders begun only in the 4 s after it`);

  // ---- a commit
  const c = all[10];
  fs.rmSync(hold, { force: true });
  await gitPage(c);
  await waitFor('the button Commit', () => evaluate("document.querySelector('[data-git-ship]')?.dataset.gitShip === 'commit' && document.querySelector('[data-git-ship-primary]')?.disabled === false"), 20_000);
  await press("document.querySelector('[data-git-ship-primary]')");
  await waitFor('the dialog', () => evaluate("!!document.querySelector('[data-testid=\"git-ship-commit\"] [data-git-ship-text]')"), 5000, 100);
  await h.insert('under load');
  await quiet();
  const was = await h.git(c.dir, 'rev-parse', 'HEAD');
  const refused = () => evaluate("document.querySelector('[data-git-ship-failure]')?.textContent ?? null");
  await watch('[data-git-ship-submit]', `!document.querySelector('[data-testid="git-ship-commit"]')`);
  fs.writeFileSync(hold, '1.5\n');
  const mark = await look(c);
  c.committed = true;
  await press("document.querySelector('[data-git-ship-submit]')");
  const made = await waitFor('the commit', async () => await h.git(c.dir, 'rev-parse', 'HEAD') !== was, 30_000, 50);
  const closed = await waitFor('the dialog is closed', async () => (await seen()).t1, 15_000, 50);
  const press0 = (await seen()).t0;
  const runs = appRuns();
  const its = runs.filter((r) => r.cwd === c.dir && r.s >= press0 - 5 && !isOwn(r));
  const commit = its.find((r) => /(^| )commit -m /.test(r.args));
  const done = commit?.e ?? Infinity;
  const waiting = new Set(runs.filter((r) => isBadge(r) && r.cwd !== c.dir && r.s > done).map((r) => r.cwd)).size;
  const text = made ? await h.git(c.dir, 'show', '--name-only', '--format=%s', 'HEAD') : '';
  const left = await h.git(c.dir, 'status', '--porcelain');
  await h.shot('load-24-commit');
  expect('24 (#4086): a commit starts at once while they wait their turn', its.length > 0 && its[0].s - press0 <= 1000 && done - press0 <= 10_000, `its first git ${ms((its[0]?.s ?? Infinity) - press0)} after the press, committed after ${secs(done - press0)}, dialog closed: ${!!closed}; ${going(runs).filter(isBadge).length} reads running and ${waiting} folders read only after it; pressed ${ms(press0 - mark)} after the look began`);
  expect('24 (#4086): and it is whole', made && text.split('\n')[0] === 'under load' && text.split('\n').filter(Boolean).length === edits(c.k) + 2 && !left, `${short(text, 160)}; left: "${short(left, 100)}"; ${await refused() ?? ''}`);
  fs.rmSync(hold, { force: true });

  // ---- every badge comes, and is right
  await home();
  const badge = (id) => evaluate(`(() => {
    const line = document.querySelector('[data-sidebar-row="${id}"] [data-git-signal-line]'); if (!line) return null;
    const tip = line.querySelector('[data-git-signal]')?.title ?? '';
    const n = /(\\d+) ahead . (\\d+) behind . (\\d+) uncommitted/.exec(tip);
    const less = /\\+(\\d+) \\u2212(\\d+)$/.exec(tip);
    const part = (k, i) => Number((line.querySelector('[data-git-diff="' + k + '"]')?.textContent ?? '').replace(/\\D/g, '') || less?.[i] || 0);
    return { branch: (line.querySelector('span[title^="Git branch: "]')?.title ?? '').replace('Git branch: ', '').replace(/ \\(Linked worktree\\)$/, ''), files: n ? Number(n[3]) : null, added: part('added', 1), removed: part('removed', 2) };
  })()`);
  const truth = async (dir) => {
    const status = (await h.git(dir, '--no-optional-locks', 'status', '--porcelain')).split('\n').filter(Boolean);
    const stat = await h.git(dir, '--no-optional-locks', '-c', 'diff.autoRefreshIndex=false', 'diff', 'HEAD', '--shortstat');
    return { branch: await h.git(dir, 'symbolic-ref', '--short', 'HEAD'), files: status.length, added: Number(/(\d+) insertion/.exec(stat)?.[1] ?? 0), removed: Number(/(\d+) deletion/.exec(stat)?.[1] ?? 0) };
  };
  const want = new Map();
  for (const w of all) want.set(w, await truth(w.dir));
  let wrong = all;
  const since = Date.now();
  await waitFor('every badge is right', async () => { const out = []; for (const w of all) { w.badge = await badge(w.id); if (str(w.badge) !== str(want.get(w))) out.push(w); } wrong = out; return !out.length; }, 45_000, 500);
  await h.shot('load-24-badges');
  expect('24 (#4086): every badge comes and is right by git', !wrong.length, `${all.length - wrong.length} of ${all.length} after ${secs(Date.now() - since)}${wrong.length ? `; ${wrong.slice(0, 4).map((w) => `large ${w.k}: badge ${str(w.badge)}, git ${str(want.get(w))}`).join('; ')}` : `, such as ${str(all[0].badge)}`}`);

  // ---- the turns, by the log of the whole row
  const every = appRuns();
  const failed = every.filter((r) => isBadge(r) && r.e !== null && r.code !== 0);
  expect('24 (#4086): never more of wmux\'s own git at one time than its turns', peak(every.filter(isOwn)) <= SLOTS, `largest number at one time ${peak(every.filter(isOwn))}, turns on ${CORES} processors ${SLOTS}; ${every.filter(isOwn).length} such git of ${every.length} by the app; all together at one time ${peak(every)}; ${failed.length} reads of a badge failed`);
}

// ==== row 25

const fileOf = (pty, kind) => path.join(PANES, `${pty.replace(/[^\w-]/g, '_')}.${kind}`);

async function newWorktree(h, install) {
  const repo = path.join(ROOT, 'tasks');
  const git = new GitLog(path.join(CTL, 'git.log'));
  const claude = path.join(ROOT, 'bin', 'claude.mjs');
  fs.mkdirSync(path.dirname(claude), { recursive: true });
  // wmux names an agent after the script it runs.
  fs.writeFileSync(claude, `import ${str(path.join(HERE, 'agents-claude.mjs'))};\n`);
  install('claude', `#!/bin/sh\nexport AGENTS_DIR='${PANES}' AGENTS_RESOURCES='${h.resources}' AGENTS_HOOKS='${path.resolve(HERE, '../../../integrations/claude/bin/wmux-bridge.mjs')}'\nexec '${process.execPath}' '${claude}' "$@"\n`);

  // ---- the agent that starts the tasks
  const { pty } = await h.workspace('load tasks', repo);
  await h.type(pty, 'claude');
  if (!await h.waitFor('the agent', () => fs.existsSync(fileOf(pty, 'port')), 45_000)) throw new Error(`no agent: ${short((await h.screen(pty)).slice(-6))}`);
  if (!await h.waitFor('wmux names the agent', async () => (await h.daemon('daemon.deliveryPresence', { id: pty })).result?.tier === 'process', 60_000, 1000)) throw new Error('wmux does not see the agent');
  const ask = async (message) => {
    const r = await (await fetch(`http://127.0.0.1:${fs.readFileSync(fileOf(pty, 'port'), 'utf8')}`, { method: 'POST', body: JSON.stringify(message), signal: AbortSignal.timeout(70_000) })).json();
    if (r.error) throw new Error(r.error);
    return r.ok;
  };
  const mcp = await ask({ do: 'start', id: 'main' });
  if (mcp.error) throw new Error(`its MCP server: ${mcp.error}`);

  /** Starts one task; `run` is the checkout of its folder by the log, `up` whether its agent got the prompt there. */
  async function task(name, limit) {
    const args = { idempotency_key: `load-${name.replace(/\W/g, '-')}-${process.pid}`, titles: [name], prompt: 'KEEP-WORKING until told otherwise.' };
    const from = Date.now();
    let last = '';
    const poll = async () => {
      const r = await ask({ do: 'call', id: 'main', tool: 'fanout_start', args });
      last = r.text;
      let v = null;
      try { v = JSON.parse(r.text.slice(r.text.indexOf('{'), r.text.lastIndexOf('}') + 1)); } catch { /* words only */ }
      return v?.status === 'completed' || v?.ok === false || (r.isError && !v) ? v ?? { ok: false } : null;
    };
    const r = await h.waitFor(`the task "${name}" has started`, poll, limit, 1500);
    const t = r?.result?.tasks?.[0];
    const added = Date.now();
    const run = ofApp(h, git.read()).filter((x) => x.s >= from && / worktree add /.test(` ${x.args} `)).at(-1);
    const dir = t?.worktreePath;
    const good = !!dir && !t.error && fs.existsSync(dir);
    // Looked at before the agent has done anything; the stand-in writes nothing there.
    const state = good ? { ...await whole(h.git, dir), status: await h.git(dir, 'status', '--porcelain') } : null;
    const real = good ? fs.realpathSync(dir) : '';
    const up = good && await h.waitFor('its agent has the prompt', () => fs.readdirSync(PANES).filter((f) => f.endsWith('.log')).some((f) => { const e = jsonLines(path.join(PANES, f)); return e.some((x) => x.event === 'start' && x.cwd === real) && e.some((x) => x.event === 'prompt' && x.text.includes('KEEP-WORKING')); }), 45_000);
    if (!good) h.log(`           "${name}": ${short(last, 500)}`);
    const own = run && / -c checkout\.workers=(\d+) /.exec(` ${run.args} `)?.[1];
    return { good, up: !!up, ms: added - from, run, took: run?.e ? run.e - run.s : NaN, told: own ? +own : null, writers: run ? writers(CTL, run) : null, state, why: good ? '' : short(last, 260) };
  }
  const isWhole = (r) => r.good && r.state.files === FILES && !r.state.bad.length && !r.state.extra.length && r.state.status === '';
  const says = (r) => (r.state ? `${r.state.files} files of the commit, ${r.state.bad.length} missing or different ${short(r.state.bad.slice(0, 3), 160)}, ${r.state.extra.length} others ${short(r.state.extra.slice(0, 3), 160)}, git status "${short(r.state.status, 100)}"; checkout ${secs(r.took)}` : `no folder: ${r.why}`);
  const how = (r) => `wmux ${r.told === null ? 'gave no number' : `gave ${r.told}`}, git started ${r.writers ?? 'no'} writers (0: it wrote them itself); git ${r.run ? short(r.run.args, 200) : 'was not asked'}`;

  // The entry speaks of Windows; the code asks for as many writers on every system.
  const plain = await task('Large folder', 90_000);
  h.expect('25 (#4084): the folder of a new task in a large repository is whole and clean, by git\'s checksums', isWhole(plain), says(plain));
  h.expect('25 (#4084): on Linux too up to four writers are asked for (by the code; the entry says it of Windows)', plain.told === Math.min(4, CORES) && plain.writers === Math.min(4, CORES), how(plain));
  h.expect('25 (#4084): its agent starts there with its prompt', plain.up, plain.why);

  try {
    await h.git(ROOT, 'config', '--global', 'checkout.workers', '2');
    const mine = await task('My number', 90_000);
    h.expect('25 (#4084): checkout.workers=2 set with git config --global stands', isWhole(mine) && mine.told === null && mine.writers === 2, `${how(mine)}; ${says(mine)}`);
    await h.git(repo, 'config', 'checkout.workers', '3');
    const its = await task('Its number', 90_000);
    h.expect('25 (#4084): checkout.workers=3 set in the repository stands', isWhole(its) && its.told === null && its.writers === 3, `${how(its)}; ${says(its)}`);
  } finally {
    await h.git(ROOT, 'config', '--global', '--unset', 'checkout.workers').catch(() => {});
    await h.git(repo, 'config', '--unset', 'checkout.workers').catch(() => {});
  }

  fs.writeFileSync(path.join(CTL, 'hold-add'), '40\n');
  const slow = await task('Slow disk', 85_000);
  fs.rmSync(path.join(CTL, 'hold-add'), { force: true });
  h.expect('25 (#4084): a checkout that takes 40 seconds longer is not given up after 30: the task starts', isWhole(slow) && slow.up && slow.took >= 40_000, `the task was there after ${secs(slow.ms)}, its agent ${slow.up ? 'has the prompt' : 'has not started'}; ${slow.run && slow.run.e === null ? 'git was ended before it was done; ' : ''}${says(slow)}`);
  await h.shot('load-25-tasks');
}
