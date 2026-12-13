#!/usr/bin/env node
// Measures index clicks (left, right, double and triple) on a covered
// Chromium window (Chrome, Edge) on a real Windows desktop, the way main sends them: `foreground: 'refuse'` first and,
// only when that answers needs_foreground, again with `allow` (main's
// foreground lease). For each click it records what the page saw and what
// the user would have felt:
//
//   landed      the page counted the click (its title holds the counters)
//   wrong       the page gave the click to the overlay over the element instead
//   real input  the click went the real way (delivery: foreground, or allow)
//   front taken the browser had the foreground at any moment after the click
//   front back  the covering window had the foreground again 900 ms later
//   cursor      the cursor moved at all after the click
//   popup       a new window of the browser, other than the page's, showed
//               above the cover (its menu)
//
// The covering window is tools/CoverWatch: it takes the front before each
// click and samples the foreground window and the cursor every millisecond.
//
//   node measure-background-click.mjs <exe> --limited <RunLimited.exe> --cover <CoverWatch.exe>
//       [--browsers chrome,edge] [--trials 6] [--json out.json]
//
// Hosted runners run jobs as an elevated administrator, so the helper, the
// browsers and the cover all start through tools/RunLimited at Medium
// integrity. CI only; prints a markdown table to $GITHUB_STEP_SUMMARY.

import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const argv = process.argv.slice(2);
let exe = null;
let launcher = null;
let coverExe = null;
let browsers = ['chrome', 'edge'];
let trials = 6;
let jsonOut = null;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--limited') launcher = resolve(argv[++i]);
  else if (argv[i] === '--cover') coverExe = resolve(argv[++i]);
  else if (argv[i] === '--browsers') browsers = argv[++i].split(',').filter(Boolean);
  else if (argv[i] === '--trials') trials = Number.parseInt(argv[++i], 10);
  else if (argv[i] === '--json') jsonOut = resolve(argv[++i]);
  else if (!exe) exe = resolve(argv[i]);
  else { console.error(`unknown argument ${argv[i]}`); process.exit(2); }
}
if (!exe || !launcher || !coverExe) {
  console.error('usage: node measure-background-click.mjs <exe> --limited <RunLimited.exe> --cover <CoverWatch.exe> [--browsers chrome,edge] [--trials 6] [--json out.json]');
  process.exit(2);
}
if (process.platform !== 'win32') {
  console.log('measure-background-click: Windows only; skipped');
  process.exit(0);
}

const BROWSERS = {
  chrome: ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'],
  edge: ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'],
};

// What is clicked, by the name its UIA element shows, how, and the counter
// the page keeps for it in its title ("wmux a=0 b=0 ..."). wmuxEpsilon sits
// under an overlay (wmuxShield, counter s) that takes a real click at its
// point: a click there that the page gives the overlay counts as wrong.
// wmuxZeta handles its context menu (as an Electron app with its own menu
// does); wmuxIota does not, so the browser shows its own menu, which the
// trial then tries to close. A menu left open takes the next clicks, so
// wmuxIota runs last, after both covers. wmuxTheta counts only a click whose
// detail is 3.
const LEFT = { button: 'left', clickCount: 1 };
const ELEMENTS = [
  { key: 'a', name: 'wmuxAlpha', kind: 'button', click: LEFT },
  { key: 'b', name: 'wmuxBeta', kind: 'link', click: LEFT },
  { key: 'c', name: 'wmuxGamma', kind: 'div with onclick', click: LEFT },
  { key: 'd', name: 'wmuxDelta', kind: 'check box', click: LEFT },
  { key: 'e', name: 'wmuxEpsilon', kind: 'button under an overlay', wrong: 's', click: LEFT },
  { key: 'f', name: 'wmuxZeta', kind: 'right click, page menu', click: { button: 'right', clickCount: 1 } },
  { key: 'g', name: 'wmuxEta', kind: 'double click', click: { button: 'left', clickCount: 2 } },
  { key: 't', name: 'wmuxTheta', kind: 'triple click', click: { button: 'left', clickCount: 3 } },
  { key: 'i', name: 'wmuxIota', kind: 'right click, browser menu', click: { button: 'right', clickCount: 1 }, closeMenu: true },
];

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>wmux a=0 b=0 c=0 d=0 e=0 s=0 f=0 g=0 t=0 i=0</title>
<style>body{margin:16px;font:16px sans-serif;user-select:none} .row{margin:0 0 10px} button,a,.div,label{display:inline-block;width:220px;height:40px;line-height:40px;text-align:center}
.div{background:#ddd;cursor:pointer} a{background:#eef}
.over{position:relative} .shield{position:absolute;left:0;top:0;width:220px;height:40px;background:rgba(200,60,60,.35)}</style></head><body>
<div class="row"><button id="a">wmuxAlpha</button></div>
<div class="row"><a id="b" href="#">wmuxBeta</a></div>
<div class="row"><div class="div" id="c">wmuxGamma</div></div>
<div class="row"><label><input type="checkbox" id="d">wmuxDelta</label></div>
<div class="row over"><button id="e">wmuxEpsilon</button><div class="shield" id="s" role="button" aria-label="wmuxShield"></div></div>
<div class="row"><div class="div" id="f">wmuxZeta</div></div>
<div class="row"><div class="div" id="g">wmuxEta</div></div>
<div class="row"><div class="div" id="t">wmuxTheta</div></div>
<div class="row"><div class="div" id="i">wmuxIota</div></div>
<script>
const n = { a: 0, b: 0, c: 0, d: 0, e: 0, s: 0, f: 0, g: 0, t: 0, i: 0 };
const show = () => { document.title = 'wmux ' + Object.keys(n).map((k) => k + '=' + n[k]).join(' '); };
const on = (id, type, f) => document.getElementById(id).addEventListener(type, (e) => { if (f(e) !== false) { n[id]++; show(); } });
on('a', 'click', () => {});
on('b', 'click', (e) => { e.preventDefault(); });
on('c', 'click', () => {});
on('d', 'change', () => {});
on('e', 'click', () => {});
on('s', 'click', () => {});
on('f', 'contextmenu', (e) => { e.preventDefault(); });
on('g', 'dblclick', () => {});
on('t', 'click', (e) => e.detail === 3);
on('i', 'contextmenu', () => {});
</script></body></html>`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const work = mkdtempSync(join(tmpdir(), 'wmux-measure-'));
const children = [];
// Read by fail(), which can run before the helper starts.
let stderrTail = '';
let helper = null;

function fail(message) {
  console.error(`measure-background-click: FAILED: ${message}`);
  if (stderrTail) console.error(`helper stderr (tail):\n${stderrTail}`);
  cleanup();
  process.exit(1);
}

function cleanup() {
  try { helper?.kill(); } catch { /* gone */ }
  for (const pid of children) {
    try { process.kill(pid); } catch { /* gone */ }
  }
}

const launcherCommand = (args) => (/\.dll$/i.test(launcher) ? ['dotnet', [launcher, ...args]] : [launcher, args]);

/** Starts a GUI app at Medium integrity; returns its pid. */
function startLimited(app, args) {
  const [cmd, cargs] = launcherCommand(['--no-wait', app, ...args]);
  const r = spawnSync(cmd, cargs, { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  const pid = Number.parseInt(String(r.stdout).trim(), 10);
  if (r.status !== 0 || !Number.isInteger(pid)) fail(`RunLimited could not start ${app}: ${r.stderr || r.error?.message}`);
  children.push(pid);
  return pid;
}

// --- the cover window ------------------------------------------------------

const coverLog = join(work, 'cover.log');
const coverCmd = join(work, 'cover.cmd');
writeFileSync(coverCmd, '0 none');
let coverSeq = 0;
startLimited(coverExe, [coverLog, coverCmd]);

function coverLines() {
  try {
    return readFileSync(coverLog, 'utf8').split(/\r?\n/).filter(Boolean);
  } catch {
    return [];
  }
}

async function cover(...words) {
  const seq = ++coverSeq;
  const tmp = `${coverCmd}.tmp`;
  writeFileSync(tmp, `${seq} ${words.join(' ')}`);
  // The cover may be reading the file at that moment (EPERM on Windows).
  for (let i = 0; ; i++) {
    try {
      renameSync(tmp, coverCmd);
      break;
    } catch (e) {
      if (i >= 100) fail(`could not write the cover's command: ${e.message}`);
      await sleep(5);
    }
  }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const ack = coverLines().find((l) => l.startsWith(`ack ${seq} `));
    if (ack) return ack.slice(`ack ${seq} `.length);
    await sleep(10);
  }
  fail(`the cover window did not apply "${words.join(' ')}"`);
}

let coverHwnd = null;
for (let i = 0; i < 200 && !coverHwnd; i++) {
  const line = coverLines().find((l) => l.startsWith('hwnd '));
  if (line) coverHwnd = line.slice(5).trim().toLowerCase();
  else await sleep(50);
}
if (!coverHwnd) fail('the cover window never showed');

// --- the helper ------------------------------------------------------------

const lines = [];
let lineWaiter = null;
let buffer = '';
let exited = null;
const [helperCmd, helperArgs] = launcherCommand([exe]);
helper = spawn(helperCmd, helperArgs, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
helper.on('error', (e) => fail(`could not start the helper: ${e.message}`));
helper.on('exit', (code) => { exited = code; if (lineWaiter) lineWaiter(null); });
helper.stderr.setEncoding('utf8');
helper.stderr.on('data', (d) => {
  stderrTail = (stderrTail + d).slice(-8192);
  process.stderr.write(d);
});
helper.stdout.setEncoding('utf8');
helper.stdout.on('data', (d) => {
  buffer += d;
  let nl;
  while ((nl = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, nl);
    buffer = buffer.slice(nl + 1);
    if (lineWaiter) lineWaiter(line); else lines.push(line);
  }
});

function nextLine(timeoutMs) {
  if (lines.length) return Promise.resolve(lines.shift());
  return new Promise((res, rej) => {
    const t = setTimeout(() => { lineWaiter = null; rej(new Error(`no line within ${timeoutMs} ms`)); }, timeoutMs);
    lineWaiter = (line) => { clearTimeout(t); lineWaiter = null; res(line); };
  });
}

let nextId = 1;
async function call(method, params = {}, timeoutMs = 20_000) {
  const id = nextId++;
  helper.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
  const line = await nextLine(timeoutMs).catch((e) => fail(`${method}: ${e.message}`));
  if (line === null) fail(`${method}: the helper exited (${exited})`);
  return JSON.parse(line);
}

const hello = await nextLine(15_000).catch((e) => fail(`hello: ${e.message}`));
if (hello === null) fail(`no hello (exit ${exited})`);

// --- one browser -----------------------------------------------------------

const pagePath = join(work, 'page.html');
writeFileSync(pagePath, PAGE);
const pageUrl = pathToFileURL(pagePath).href;

// The page's window, by its title, in any process: a browser may hand the
// URL to another process of its own than the one started.
async function windowOf(pid) {
  let last = null;
  for (let i = 0; i < 80; i++) {
    const r = await call('listWindows', {});
    last = r;
    const w = r.ok && r.result.windows.find((x) => /^wmux a=/.test(x.title) && !x.minimized);
    if (w) return w;
    await sleep(250);
  }
  const titles = last?.ok ? last.result.windows.map((x) => `${x.pid} ${x.className ?? ''} "${x.title}"`).join('\n  ') : JSON.stringify(last?.error);
  console.error(`[measure] started pid ${pid}; no page window. Windows:\n  ${titles}`);
  return null;
}

async function title(pid, windowId) {
  const r = await call('listWindows', { app: `pid:${pid}` });
  return r.ok ? (r.result.windows.find((x) => x.id === windowId)?.title ?? '') : '';
}

// "above <ms> <hex>:<pid> ..." -> ["<hex>:<pid>", ...]
const aboveOf = (line) => (line ? line.split(' ').slice(2) : []);

const counter = (text, key) => Number((new RegExp(`\\b${key}=(\\d+)`).exec(text) ?? [])[1] ?? NaN);

async function snapshot(pid, windowId) {
  for (let i = 0; i < 6; i++) {
    const r = await call('getAppState', { app: `pid:${pid}`, window: windowId, mode: 'ax', maxNodes: 1500, maxDepth: 60 });
    if (r.ok) {
      const index = {};
      for (const line of r.result.tree.split('\n')) {
        const m = /^\s*(\d+) (.*)$/.exec(line);
        if (!m) continue;
        for (const el of ELEMENTS) {
          if (index[el.key] === undefined && m[2].includes(el.name)) index[el.key] = { index: Number(m[1]), line: m[2] };
        }
      }
      if (ELEMENTS.every((el) => index[el.key])) return { snapshotId: r.result.snapshotId, index };
    }
    await sleep(500);
  }
  return null;
}

const rows = [];

async function measure(browser, pid, win, coverName, elements) {
  const target = { pid: win.pid, windowId: win.id };
  const b = win.bounds;
  // partial: the page's left part, where the elements are, with a strip of the
  // window left showing (Chromium does not count the window as occluded);
  // full: the whole window and a margin.
  const rect = coverName === 'full'
    ? [b.x - 20, b.y - 20, b.width + 40, b.height + 40]
    : [b.x - 20, b.y - 20, Math.round(b.width * 0.7) + 20, b.height + 40];
  await cover('cover', ...rect);
  await cover('front');
  await sleep(1500); // Chromium's occlusion tracking settles
  let snap = null;
  const pageHex = Number(win.id).toString(16);
  for (const el of elements) {
    const row = { browser, cover: coverName, element: el.kind, trials: 0, landed: 0, wrong: 0, realInput: 0, frontTaken: 0, frontBack: 0, cursorMoved: 0, popup: 0, paths: {} };
    for (let t = 0; t < trials; t++) {
      const front = await cover('front');
      if (front !== 'front') {
        // The trial counts only from a known start: the cover in front, so
        // "front taken" and "front back" read changes from that state.
        row.paths['cover not in front; skipped'] = (row.paths['cover not in front; skipped'] ?? 0) + 1;
        console.error(`[measure] ${browser} ${coverName} ${el.kind} #${t + 1}: cover not in front (${front}); skipped`);
        continue;
      }
      await cover('park', 8, 8);
      await sleep(150);
      if (!snap) {
        snap = await snapshot(win.pid, win.id);
        if (!snap) { row.paths['no snapshot'] = (row.paths['no snapshot'] ?? 0) + 1; row.trials++; continue; }
        // getAppState reads the page; the front stays the cover's. The trial
        // counts only from the cover in front, as above.
        const again = await cover('front');
        await sleep(100);
        if (again !== 'front') {
          row.paths['cover not in front; skipped'] = (row.paths['cover not in front; skipped'] ?? 0) + 1;
          console.error(`[measure] ${browser} ${coverName} ${el.kind} #${t + 1}: cover not in front after the snapshot (${again}); skipped`);
          continue;
        }
      }
      const titleBefore = await title(win.pid, win.id);
      const before = counter(titleBefore, el.key);
      const wrongBefore = el.wrong ? counter(titleBefore, el.wrong) : 0;
      const mark = coverLines().length;
      // The foreground and the windows above the cover as they stood at the
      // mark: the baseline the events after it change.
      const lastBefore = (prefix) => coverLines().slice(0, mark).filter((l) => l.startsWith(prefix)).pop();
      const fgAtMark = lastBefore('fg ')?.split(' ') ?? ['fg', '0', coverHwnd, '0'];
      const aboveAtMark = new Set(aboveOf(lastBefore('above ')));
      const params = { snapshotId: snap.snapshotId, target, index: snap.index[el.key].index, ...el.click, modifiers: [] };
      let r = await call('click', { ...params, foreground: 'refuse' });
      let path;
      let real = false;
      if (r.ok) {
        path = `refuse: ${r.result.delivery}${r.result.note ? ` (${r.result.note.slice(0, 70)})` : ''}`;
        real = r.result.delivery === 'foreground';
      } else if (r.error?.code === 'needs_foreground') {
        const r2 = await call('click', { ...params, foreground: 'allow' });
        real = true;
        path = r2.ok ? `needs_foreground, then allow: ${r2.result.method ?? ''} ${r2.result.delivery}` : `needs_foreground, then allow: ${r2.error?.code}`;
        r = r2;
      } else {
        path = `refuse: ${r.error?.code}`;
      }
      if (!r.ok && /stale|snapshot/.test(r.error?.code ?? '')) snap = null;
      await sleep(900); // the helper's posted watch (500 ms) and one re-check (300 ms)
      const titleAfter = await title(win.pid, win.id);
      const after = counter(titleAfter, el.key);
      const wrong = el.wrong ? counter(titleAfter, el.wrong) > wrongBefore : false;
      const events = coverLines().slice(mark);
      const fg = events.filter((l) => l.startsWith('fg '));
      const seenFg = [fgAtMark, ...fg.map((l) => l.split(' '))];
      const frontTaken = seenFg.some((f) => Number(f[3]) === win.pid || f[2] !== coverHwnd);
      const lastFg = seenFg[seenFg.length - 1][2];
      // A window of the browser that showed above the cover (its menu).
      const popupOf = (l) => aboveOf(l).filter((w) => !aboveAtMark.has(w) && Number(w.split(':')[1]) === win.pid && w.split(':')[0] !== pageHex);
      const popup = events.filter((l) => l.startsWith('above ')).some((l) => popupOf(l).length > 0);
      row.trials++;
      if (after > before) row.landed++;
      if (wrong) row.wrong++;
      if (real) row.realInput++;
      if (frontTaken) row.frontTaken++;
      if (lastFg === coverHwnd) row.frontBack++;
      if (events.some((l) => l.startsWith('cur '))) row.cursorMoved++;
      if (popup) row.popup++;
      row.paths[path] = (row.paths[path] ?? 0) + 1;
      console.error(`[measure] ${browser} ${coverName} ${el.kind} #${t + 1}: ${path}; landed ${after > before}; wrong ${wrong}; front taken ${frontTaken}; popup ${popup}`);
      if (el.closeMenu) {
        // Close the browser's own menu: Escape posted to its other windows
        // and WM_CANCELMODE to the page's, then Escape to whatever has the
        // front. Whether one is still up is logged for the next trial.
        await cover('dismiss', win.pid, pageHex);
        await cover('esc');
        await sleep(400);
        const still = coverLines().filter((l) => l.startsWith('above ')).pop();
        // Not popupOf: a menu left over from the trial before is in this
        // trial's baseline, and it must still count as open here.
        const left = aboveOf(still).filter((w) => Number(w.split(':')[1]) === win.pid && w.split(':')[0] !== pageHex);
        if (left.length) {
          row.paths['menu still open after the trial'] = (row.paths['menu still open after the trial'] ?? 0) + 1;
          console.error(`[measure] ${browser} ${coverName} ${el.kind} #${t + 1}: menu still open (${left.join(' ')})`);
        }
      }
    }
    row.line = snap?.index[el.key]?.line;
    rows.push(row);
  }
}

for (const browser of browsers) {
  const path = BROWSERS[browser]?.find((p) => existsSync(p));
  if (!path) { console.error(`[measure] ${browser}: not installed; skipped`); continue; }
  const profile = join(work, `profile-${browser}`);
  const pid = startLimited(path, [
    // --no-sandbox: the browser does not start under RunLimited's restricted
    // token otherwise (its sandbox cannot restrict that token further). It
    // changes neither input handling nor accessibility.
    `--user-data-dir=${profile}`, '--no-sandbox', '--enable-logging', '--no-first-run', '--no-default-browser-check', '--disable-sync',
    '--window-position=160,120', '--window-size=1000,720', '--new-window', pageUrl,
  ]);
  const win = await windowOf(pid);
  if (!win) {
    try { console.error(readFileSync(join(profile, 'chrome_debug.log'), 'utf8').slice(-3000)); } catch { console.error('[measure] no chrome_debug.log'); }
    console.error(`[measure] ${browser}: no page window; skipped`);
    continue;
  }
  for (const coverName of ['partial', 'full']) await measure(browser, pid, win, coverName, ELEMENTS.filter((el) => !el.closeMenu));
  for (const coverName of ['partial', 'full']) await measure(browser, pid, win, coverName, ELEMENTS.filter((el) => el.closeMenu));
  for (const p of new Set([pid, win.pid])) {
    try { process.kill(p); } catch { /* gone */ }
  }
}

await cover('quit');
helper.stdin.end();
await sleep(500);

const fmt = (n, d) => `${n}/${d}`;
const table = [
  '| Browser | Cover | Element | Landed | Wrong element | Real input | Front taken | Front back | Cursor moved | Popup | Paths |',
  '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ...rows.map((r) => `| ${r.browser} | ${r.cover} | ${r.element} | ${fmt(r.landed, r.trials)} | ${fmt(r.wrong, r.trials)} | ${fmt(r.realInput, r.trials)} | ${fmt(r.frontTaken, r.trials)} | ${fmt(r.frontBack, r.trials)} | ${fmt(r.cursorMoved, r.trials)} | ${fmt(r.popup, r.trials)} | ${Object.entries(r.paths).map(([k, v]) => `${v}× ${k}`).join('<br>')} |`),
];
console.log(table.join('\n'));
if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ rows }, null, 2));
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, ['### Background clicks on a covered Chromium window', '', ...table, ''].join('\n'));
cleanup();
process.exit(rows.length ? 0 : 1);
