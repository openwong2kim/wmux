// The real program in the real daemon: what a look at a tall dialog does to the pane.
// node real-look.mjs --claude <binary> --repo <wmux with dist/> --out <dir>
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs'; import net from 'node:net'; import os from 'node:os'; import path from 'node:path'; import tty from 'node:tty';
import { pathToFileURL } from 'node:url';
const arg = (f) => process.argv[process.argv.indexOf(f) + 1];
const claude = arg('--claude'); const repo = path.resolve(arg('--repo')); const out = path.resolve(arg('--out')); const only = process.argv.includes('--only') ? arg('--only').split(',') : null;
fs.mkdirSync(out, { recursive: true });
const require = createRequire(path.join(repo, 'package.json'));
const { Terminal } = require('@xterm/headless'); const { Unicode11Addon } = require('@xterm/addon-unicode11');
const { startStandIn } = await import(pathToFileURL(path.join(out, 'smoke-lib.mjs')));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (...x) => console.log('REAL', ...x.map((y) => (typeof y === 'string' ? y : JSON.stringify(y))));
const until = async (what, read, ms = 40_000) => {
  const end = Date.now() + ms; let v;
  for (;;) { try { v = await read(); if (v) return v; } catch (e) { v = e.message; } if (Date.now() > end) throw new Error(`timed out: ${what} (${JSON.stringify(v)?.slice(0, 300)})`); await sleep(50); }
};
const ROWS = 40, COLS = 60, SUFFIX = '-look';
const list = (n, tag) => Array.from({ length: n }, (_, i) => `echo "${tag} step ${i + 1} of the made up list, with a few more words"`).join('\n');
const call = (tag) => ({ tool: 'Bash', input: { command: `STAGE=${tag}\n${list(100, tag)}\ntouch made-${tag}`, description: 'Work through the list' } });
const tags = ['a', 'b', 'c', 'd', 'e'];
const cases = {
  lead: { calls: tags.map(call) },
  agent: { agent: tags.map(call), calls: [] },
  // The agent asks only after a while.
  late: { agent: [{ tool: 'Bash', input: { command: 'sleep 12', description: 'Wait' } }, call('a')], calls: [] },
};

async function world(name, act) {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'look-'));
  const wmux = path.join(home, `.wmux${SUFFIX}`); const proj = path.join(home, 'proj'); const conf = path.join(home, '.claude');
  fs.mkdirSync(proj); fs.mkdirSync(conf); fs.mkdirSync(wmux);
  const key = 'sk-ant-stand-in-key-for-screens-only';
  fs.writeFileSync(path.join(conf, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, theme: 'dark', customApiKeyResponses: { approved: [key.slice(-20)], rejected: [] }, projects: { [proj]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } } }));
  const plugin = path.join(repo, 'integrations', 'claude');
  const hooks = JSON.parse(fs.readFileSync(path.join(plugin, 'hooks', 'hooks.json'), 'utf8').replaceAll('${CLAUDE_PLUGIN_ROOT}', plugin)).hooks;
  delete hooks.PreToolUse; // the gate for phones asks before the dialog, and is a thing of its own
  fs.writeFileSync(path.join(conf, 'settings.json'), JSON.stringify({ hooks, permissions: { allow: ['Bash(sleep *)'] } }));
  const talk = {}; const seen = []; const server = await startStandIn(cases, seen, talk);
  const start = path.join(home, 'start.sh');
  fs.writeFileSync(start, `#!/bin/sh\nexport HOME='${home}' CLAUDE_CONFIG_DIR='${conf}' ANTHROPIC_BASE_URL=http://127.0.0.1:${server.address().port} ANTHROPIC_API_KEY=${key} CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_TELEMETRY=1 DISABLE_ERROR_REPORTING=1 DISABLE_AUTOUPDATER=1 EDITOR='${home}/editor.sh' VISUAL='${home}/editor.sh' HTTPS_PROXY=http://127.0.0.1:9 HTTP_PROXY=http://127.0.0.1:9 NO_PROXY=127.0.0.1\nexec '${path.join(home, 'claude')}' --permission-mode default\n`, { mode: 0o755 });
  fs.symlinkSync(claude, path.join(home, 'claude'));
  const bundle = path.join(repo, 'dist', 'daemon-bundle', 'index.js');
  const env = { PATH: process.env.PATH, HOME: home, LANG: 'C.UTF-8', SHELL: '/bin/sh', TMPDIR: home, WMUX_DATA_SUFFIX: SUFFIX };
  const daemons = []; const sockets = []; const views = [];
  const read = (f) => fs.readFileSync(path.join(wmux, f), 'utf8').trim();
  const rpc = async (method, params = {}) => {
    const s = net.connect(read('daemon-pipe'));
    try {
      return await new Promise((res, rej) => {
        let t = ''; s.on('error', rej); s.on('close', () => rej(new Error(`${method}: closed`)));
        s.on('data', (d) => { t += d; const l = t.split('\n').slice(0, -1).find((x) => x.includes('"id":"t"')); if (l) { const r = JSON.parse(l); if (r.ok) res(r.result); else rej(new Error(`${method}: ${JSON.stringify(r.error)}`)); } });
        s.write(`${JSON.stringify({ id: 'app', method: 'daemon.client.identify', params: { role: 'main' }, token: read('daemon-auth-token') })}\n${JSON.stringify({ id: 't', method, params, token: read('daemon-auth-token') })}\n`);
      });
    } finally { s.destroy(); }
  };
  const daemon = async () => {
    const d = spawn(process.execPath, [bundle], { env, stdio: 'ignore' }); daemons.push(d);
    await until('daemon', async () => (await rpc('daemon.ping')).pid === d.pid); return d;
  };
  /** A viewer as the app has it: the attach replay, then what comes live. */
  const viewer = async (rows = ROWS) => {
    await rpc('daemon.attachSession', { id: 'pane' });
    const term = new Terminal({ cols: COLS, rows, scrollback: 5000, allowProposedApi: true }); term.loadAddon(new Unicode11Addon()); term.unicode.activeVersion = '11';
    const s = net.connect(path.join(wmux, 'session-pane.sock')); sockets.push(s);
    const v = { term, s, live: '' }; views.push(v);
    await new Promise((r, j) => { s.once('connect', r); s.once('error', j); });
    s.on('data', (d) => { const t = d.toString('latin1').replace(/WMUX_FLUSH_DONE:[0-9a-f]+(?:\r?\n)?/, ''); v.live += t; term.write(Buffer.from(t, 'latin1')); });
    s.write(`${read('daemon-auth-token')}\n`);
    return looks(v, term);
  };
  /** The phone's own stream of the pane. */
  const phoneView = async () => {
    const { body } = await phone('POST', '/api/stream-ticket'); const stop = new AbortController();
    const term = new Terminal({ cols: COLS, rows: ROWS, scrollback: 5000, allowProposedApi: true }); term.loadAddon(new Unicode11Addon()); term.unicode.activeVersion = '11';
    const v = { term, live: '', events: {} };
    const res = await fetch(`${base}/api/stream?session=pane&ticket=${encodeURIComponent(body.ticket)}`, { headers: { accept: 'text/event-stream' }, signal: stop.signal });
    (async () => {
      let t = ''; const d = new TextDecoder();
      for await (const c of res.body) {
        t += d.decode(c, { stream: true });
        for (let i; (i = t.indexOf('\n\n')) >= 0; t = t.slice(i + 2)) {
          const e = /^event: (.*)$/m.exec(t.slice(0, i))?.[1]; const data = /^data: (.*)$/m.exec(t.slice(0, i))?.[1];
          v.events[e] = (v.events[e] ?? 0) + 1;
          if (e === 'snapshot' || e === 'data') { const b = Buffer.from(data, 'base64'); v.live += b.toString('latin1'); term.write(b); }
        }
      }
    })().catch(() => null);
    sockets.push({ destroy: () => stop.abort() });
    return looks(v, term);
  };
  const looks = (v, term) => {
    // Every painted state: a flicker would be a state that is neither the one before nor the one after.
    v.states = []; term.onWriteParsed(() => { if (term.modes.synchronizedOutputMode) return; const x = v.grid().join('\n'); if (x !== v.states.at(-1)) v.states.push(x); });
    v.cells = () => { const b = term.buffer.active; const o = []; for (let y = 0; y < term.rows; y++) { const l = b.getLine(b.baseY + y); for (let x = 0; x < COLS; x++) { const c = l?.getCell(x); o.push(c ? [c.getChars(), c.getFgColor(), c.getBgColor(), c.isBold(), c.isDim(), c.isInverse()].join() : ''); } } return o.join('|'); };
    v.grid = () => { const b = term.buffer.active; return Array.from({ length: term.rows }, (_, i) => b.getLine(b.baseY + i)?.translateToString(true) ?? ''); };
    v.history = () => { const n = term.buffer.normal; const lines = Array.from({ length: n.length }, (_, i) => n.getLine(i)?.translateToString(true) ?? ''); return { type: term.buffer.active.type, normal: n.length, alternate: term.buffer.alternate.length, baseY: term.buffer.active.baseY, lines: lines.join('\n') }; };
    return v;
  };
  const first = await daemon();
  const port = await new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  await rpc('daemon.web.start', { port, allowInput: true, allowTranscript: true });
  const base = `http://127.0.0.1:${port}`;
  const paired = await rpc('daemon.web.pairStart', { name: 'trial', allowInput: true });
  const device = await (await fetch(`${base}/api/pair?code=${encodeURIComponent(paired.code)}`)).json();
  const phone = async (method, route, body) => {
    const r = await fetch(base + route, { method, headers: { Authorization: `Bearer ${device.token}`, 'x-wmux-client-caps': 'terminal-prompt-answer,terminal-prompt-decline', ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const card = async () => { const b = (await phone('GET', '/api/approvals')).body; const all = b?.pending ?? b?.approvals ?? b; return (Array.isArray(all) ? all : []).find((a) => a.kind === 'terminal_prompt' && a.state !== 'resolved'); };
  const log = () => { try { return fs.readdirSync(wmux, { recursive: true }).filter((f) => /\.log$/.test(f)).map((f) => fs.readFileSync(path.join(wmux, f), 'utf8')).join('\n'); } catch { return ''; } };
  try {
    await act({ phoneView, home, wmux, proj, rpc, daemon, first, viewer, phone, card, log, start, bundle, env, daemons, base });
  } catch (e) {
    say(name, 'FAILED', e.message, '\n' + (views.at(-1)?.grid().join('\n') ?? '') + '\n' + log().split('\n').filter((l) => /approval|error|warn/i.test(l)).slice(-25).join('\n'));
    process.exitCode = 1;
  } finally {
    fs.writeFileSync(path.join(out, `${name}.daemon.log`), log());
    for (const s of sockets) s.destroy();
    for (const d of daemons) if (d.exitCode === null && d.signalCode === null) { d.kill('SIGKILL'); }
    try { execFileSync('pkill', ['-9', '-f', home]); } catch { /* none left */ }
    server.close(); server.closeAllConnections(); await sleep(300);
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10 });
  }
}

function diff(name, what, a, b) { const x = a.split('\n'); const y = (b ?? '').split('\n'); const o = []; for (let i = 0; i < Math.max(x.length, y.length) && o.length < 6; i++) if (x[i] !== y[i]) o.push([i, x[i], y[i]]); say(name, 'diff', what, x.length, y.length, o); }
const pidOf = (home) => Number(execFileSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' }).split('\n').find((l) => l.includes(path.join(home, 'claude')) && !/ps -axo|hooks/.test(l))?.trim().split(/\s+/)[0]);
/** The size the program sees, read from its terminal every millisecond or so. */
function sizes(pid) {
  const dev = `/dev/${execFileSync('ps', ['-o', 'tty=', '-p', String(pid)], { encoding: 'utf8' }).trim().replace(/^(?=s\d)/, 'tty')}`;
  const fd = fs.openSync(dev, fs.constants.O_RDWR | fs.constants.O_NOCTTY | fs.constants.O_NONBLOCK);
  const w = new tty.WriteStream(fd); const seen = []; let on = true; const waiters = [];
  const now = () => { const s = []; const e = w._handle.getWindowSize(s); return e ? null : s; };
  (async () => { while (on) { const s = now(); if (s && s.join('x') !== seen.at(-1)?.size) { seen.push({ size: s.join('x'), at: performance.now() }); for (const f of waiters.splice(0)) f(s); } await new Promise((r) => setImmediate(r)); } })();
  return { seen, now, next: () => new Promise((r) => waiters.push(r)), stop: () => { on = false; w.destroy(); } };
}
const looksOf = (seen) => seen.flatMap((s, i) => (s.size === `${COLS}x1000` && seen[i + 1] ? [Math.round(seen[i + 1].at - s.at)] : []));

async function begin(w, name, exec = 'exec ', wait = true) {
  await w.rpc('daemon.createSession', { id: 'pane', cmd: '/bin/sh', cwd: w.proj, cols: COLS, rows: ROWS });
  const v = await w.viewer();
  await until('shell', () => v.grid().some((r) => r.trim()));
  // A history of its own, so that a line more or less shows.
  v.s.write(`i=0; while [ $i -lt 120 ]; do echo "history line $i"; i=$((i+1)); done\r`);
  await until('history', () => v.grid().some((r) => r.includes('history line 119')));
  v.s.write(`${exec}'${w.start}'\r`);
  await until('box', () => v.grid().some((r) => /^[❯>]/.test(r)) && v.grid().some((r) => /Claude Code/.test(r)));
  await sleep(1500);
  v.s.write(`case ${name}`); await until('typed', () => v.grid().some((r) => r.includes(`case ${name}`))); await sleep(1000); v.s.write('\r');
  if (wait) await until('dialog', () => v.grid().some((r) => /esc to cancel/i.test(r)));
  return { v, pid: await until('pid', () => pidOf(w.home)) };
}
const offered = (w) => until('card with Allow', async () => { const c = await w.card(); return c?.choices ? c : null; });
const allow = async (w, c) => { await sleep(Math.max(0, 1700 - (Date.now() - (c.createdAt ?? 0)))); return w.phone('POST', `/api/approvals/${c.id}`, { decision: 'approve', choiceKey: '1', promptFingerprint: c.promptFingerprint }); };

async function move(w, name, before) {
    const { v, pid } = await begin(w, 'agent'); const s = sizes(pid); const shown = v.grid().join('\n');
    if (!before) for (;;) { const x = await Promise.race([s.next(), sleep(30_000).then(() => null)]); if (!x) throw new Error('no look'); if (x[1] === 1000) break; }
    const next = { file: process.execPath, args: [w.bundle], env: { WMUX_SPAWNED_BY_VERSION: '99.0.0' } };
    const r = await w.rpc('daemon.handOver', { next });
    await until('next daemon', async () => (await w.rpc('daemon.ping')).spawnedByVersion === '99.0.0');
    await sleep(1500);
    const again = await w.viewer(); await sleep(1500);
    say(name, { status: r.status, reason: r.reason, panes: r.panes }, 'sizes', s.seen.map((x) => x.size), 'ends at', s.now()?.join('x'), 'same screen', again.grid().join('\n') === shown, 'program lives', (() => { try { process.kill(pid, 0); return true; } catch { return false; } })());
    say(name, 'normal buffer', v.history().normal, again.history().normal); s.stop();
  
    // The next daemon goes on with the card.
    const c = await until('card in the next daemon', async () => (await w.card())?.choices, 8_000).catch(() => null); say(name, 'card in the next daemon', !!c);
}

const trials = {
  /** Five tall dialogs allowed one after the other: ten looks. */
  ...Object.fromEntries(['lead', 'agent'].map((name) => [name, async (w) => {
    const { v, pid } = await begin(w, name);
    const ph = await w.phoneView(); await sleep(1500); const phBefore = ph.history(); say(name, 'phone at first: same cells as the app', ph.cells() === v.cells());
    const before = v.history(); const s = sizes(pid); const all = [];
    for (const tag of tags) {
      await until(`dialog ${tag}`, () => v.grid().some((r) => r.includes(`${tag} step 99`)) && v.grid().some((r) => /esc to cancel/i.test(r)));
      const shown = v.grid().join('\n'); v.states.length = 0; await sleep(50); const phShown = ph.grid().join('\n'); ph.states.length = 0;
      const c = await offered(w); await sleep(300);
      const same = v.grid().join('\n') === shown; const states = v.states.filter((x) => x !== shown).length;
      if (ph.grid().join('\n') !== shown) diff(name, `phone while ${tag} waits`, shown, ph.grid().join('\n'));
      const phStates = ph.states.filter((x) => x !== phShown).length;
      if (states) diff(name, `state while ${tag} waits`, shown, v.states.find((x) => x !== shown));
      const r = await allow(w, c);
      all.push({ tag, same, otherStates: states, phoneSame: ph.grid().join('\n') === phShown && phShown === shown, phoneOther: phStates, status: r.status, body: r.body?.error });
      await until(`ran ${tag}`, () => fs.existsSync(path.join(w.proj, `made-${tag}`)));
    }
    await sleep(1500); s.stop();
    const after = v.history();
    say(name, 'answers', all); say(name, 'ms at the tall size', looksOf(s.seen), 'sizes', [...new Set(s.seen.map((x) => x.size))]);
    say(name, 'history before/after', { ...before, lines: undefined }, { ...after, lines: undefined }, 'same lines', before.lines === after.lines);
    const phAfter = ph.history();
    say(name, 'phone: history before/after', phBefore.normal, phAfter.normal, 'same lines', phBefore.lines === phAfter.lines, 'same cells as the app', ph.cells() === v.cells(), 'tall text', ph.live.includes('\x1b[1000;1H'), ph.events);
    const ph2 = await w.phoneView(); await sleep(1500); say(name, 'phone opened anew: history', ph2.history().normal, 'same screen', ph2.grid().join('\n') === v.grid().join('\n'));
    const again = await w.viewer(); await sleep(1500);
    say(name, 'a new viewer: same screen', again.grid().join('\n') === v.grid().join('\n'), 'same cells', again.cells() === v.cells(), 'normal buffer', again.history().normal, 'same lines', again.history().lines === after.lines);
    fs.writeFileSync(path.join(out, `${name}.live`), v.live, 'latin1'); fs.writeFileSync(path.join(out, `${name}.again`), again.live, 'latin1');
    diff(name, 'new viewer screen', v.grid().join('\n'), again.grid().join('\n')); diff(name, 'new viewer history', after.lines, again.history().lines);
    say(name, 'tall text in what viewers got', v.live.includes('\x1b[1000;1H') || again.live.includes('\x1b[1000;1H'));
  }])),
  resize: async (w) => {
    const { v, pid } = await begin(w, 'agent'); const s = sizes(pid);
    for (;;) { const x = await Promise.race([s.next(), sleep(30_000).then(() => null)]); if (!x) throw new Error('no look'); if (x[1] === 1000) break; }
    await w.rpc('daemon.resizeSession', { id: 'pane', cols: COLS, rows: 30 }); v.term.resize(COLS, 30);
    await sleep(1500);
    say('resize', 'sizes', s.seen.map((x) => x.size), 'ends at', s.now()?.join('x'), 'footer at the bottom', /esc to cancel/i.test(v.grid().slice(-2).join()));
    const c = await offered(w); const r = await allow(w, c);
    await until('ran', () => fs.existsSync(path.join(w.proj, 'made-a')));
    say('resize', 'allowed after it', r.status); s.stop();
  },
  move: (w) => move(w, 'move', false),
  /** The handover asked for just before the look would begin. */
  movebefore: (w) => move(w, 'movebefore', true),
  crash: async (w) => {
    const { pid } = await begin(w, 'agent'); const s = sizes(pid);
    for (;;) { const x = await Promise.race([s.next(), sleep(30_000).then(() => null)]); if (!x) throw new Error('no look'); if (x[1] === 1000) break; }
    w.first.kill('SIGKILL'); await sleep(1500);
    say('crash', 'program lives on', (() => { try { process.kill(pid, 0); return true; } catch { return false; } })()); s.stop();
    await w.daemon(); await sleep(1000); await w.viewer().catch(() => null); await sleep(1500);
    const meta = (await w.rpc('daemon.listSessions')).find((x) => x.id === 'pane');
    say('crash', 'pane after the restart', meta && { state: meta.state, cols: meta.cols, rows: meta.rows });
  },
  /** A restart that restores the pane from disk, after looks. */
  restart: async (w) => {
    const { v, pid } = await begin(w, 'agent'); const s = sizes(pid);
    for (const tag of ['a', 'b']) { await until(`dialog ${tag}`, () => v.grid().some((r) => r.includes(`${tag} step 99`)) && v.grid().some((r) => /esc to cancel/i.test(r))); await allow(w, await offered(w)); await until(`ran ${tag}`, () => fs.existsSync(path.join(w.proj, `made-${tag}`))); }
    await until('dialog c', () => v.grid().some((r) => r.includes('c step 99'))); await offered(w); await sleep(500); s.stop();
    const before = v.history(); const screen = v.grid().join('\n');
    await w.rpc('daemon.shutdown').catch(() => null); await until('end', () => w.first.exitCode !== null || w.first.signalCode !== null);
    await w.daemon(); await sleep(1000); const again = await w.viewer(); await sleep(3000);
    const all = again.history(); const lines = all.lines.split('\n'); const count = (re) => lines.filter((l) => re.test(l)).length;
    say('restart', 'looks', looksOf(s.seen).length, 'history before', before.normal, 'after', all.normal, all.type, 'each old line once', Array.from({ length: 119 }, (_, i) => count(new RegExp(`^history line ${i}$`))).every((n) => n === 1), 'dialog rows in it', count(/step 99/), 'titles in it', count(/Bash command/), 'header rows', count(/Claude Code v/), 'screen had', screen.split('\n').filter((l) => /step 99/.test(l)).length);
    fs.writeFileSync(path.join(out, 'restart.txt'), all.lines);
  },
  /** Programs that listen to their size, one with a permission dialog's very text and a hook that names the pane. */
  /** An editor Claude itself opens (Ctrl+G), in its own process group, with the very screen of the dialog in it when the agent asks. */
  ctrlg: async (w) => {
    const text = path.join(w.home, 'dialog.txt'); const ed = ['vim', 'vi'].find((x) => { try { execFileSync('/bin/sh', ['-c', `command -v ${x}`]); return true; } catch { return false; } });
    const node = path.join(w.home, 'show.cjs'); const heard = path.join(w.home, 'heard');
    // Stands for the worst editor: it shows the dialog row by row, on the alternate screen, and notes each size it hears of.
    fs.writeFileSync(node, `const fs=require('fs');process.stdin.setRawMode?.(true);process.stdin.resume();process.stdin.on('data',d=>{if(String(d).includes('Q')){process.stdout.write('\\x1b[?1049l');process.exit()}});process.stdout.write('\\x1b[?1049h\\x1b[2J\\x1b[H'+fs.readFileSync('${text}','utf8').split('\\n').join('\\r\\n'));process.stdout.on('resize',()=>fs.appendFileSync('${heard}',process.stdout.rows+'\\n'));setInterval(()=>{},1000);`);
    // The very screen the agent's dialog will have.
    { const { v } = await begin(w, 'agent'); await sleep(1000); fs.writeFileSync(text, v.grid().join('\n')); }
    for (const mode of ['plain', 'shows the dialog']) {
      if (mode === 'plain' && !ed) { say('ctrlg', 'no vim here'); continue; }
      fs.writeFileSync(path.join(w.home, 'editor.sh'), mode === 'plain' ? `#!/bin/sh\nexec ${ed} "$@"\n` : `#!/bin/sh\nexec '${process.execPath}' '${node}'\n`, { mode: 0o755 });
      await w.rpc('daemon.destroySession', { id: 'pane' }).catch(() => null); await sleep(500); for (const f of fs.readdirSync(w.proj)) fs.rmSync(path.join(w.proj, f), { force: true });
      const { v, pid } = await begin(w, 'late', 'exec ', false); await sleep(500); await until('at rest', () => v.grid().some((r) => /Waiting for 1 background|background agent/.test(r))); await sleep(500);
      const s = sizes(pid); v.s.write('some words'); await sleep(300); v.s.write('\x07'); await sleep(3000);
      const opened = v.grid().slice(0, 3).join(' / '); await sleep(16_000); const screen = v.grid().join('\n'); const c = await w.card();
      const group = execFileSync('ps', ['-axo', 'pid=,pgid=,tpgid=,command='], { encoding: 'utf8' }).split('\n').filter((l) => / (vim?|.*show\.cjs)/.test(l) && !/start\.sh|ps -ax/.test(l)).map((l) => l.trim().split(/\s+/).slice(0, 3).join(':'));
      say('ctrlg', mode, 'claude', pid, 'editor pid:pgid:tpgid', group, 'screen', opened, 'ends', screen.split('\n').slice(-3), 'asked', (w.log().match(/terminal prompt screen shape[^\n]{0,80}/g) ?? []).length, 'card', c ? c.choices?.length ?? 0 : null, 'sizes', s.seen.map((x) => x.size), 'heard', fs.existsSync(heard) ? fs.readFileSync(heard, 'utf8') : '');
      v.s.write(mode === 'plain' ? '\x1b:q!\r' : 'Q'); await sleep(1500); await until('dialog after it', () => v.grid().some((r) => /esc to cancel/i.test(r)), 15_000).catch(() => null);
      if (!v.grid().some((r) => /esc to cancel/i.test(r))) say('ctrlg', 'screen', v.grid().filter((r) => r.trim()));
      const later = await until('its card', async () => (await w.card())?.choices, 20_000).catch(() => null); say('ctrlg', mode, 'after the editor: dialog', v.grid().some((r) => /esc to cancel/i.test(r)), 'Allow', !!later, 'sizes', s.seen.map((x) => x.size)); s.stop();
    }
  },
  /** Claude drawing in the main buffer: nothing is resized, and the lead's dialog goes by the part on screen. */
  mainbuffer: async (w0) => {
    const start = path.join(w0.home, 'start-main.sh');
    fs.writeFileSync(start, fs.readFileSync(w0.start, 'utf8').replace('export HOME', 'export CLAUDE_CODE_NO_FLICKER=0 HOME'), { mode: 0o755 });
    const w = Object.create(w0, { start: { value: start } });
    for (const name of ['lead', 'agent']) {
      await w.rpc('daemon.destroySession', { id: 'pane' }).catch(() => null); await sleep(500); for (const f of fs.readdirSync(w.proj)) fs.rmSync(path.join(w.proj, f), { force: true });
      const { v, pid } = await begin(w, name); const s = sizes(pid);
      const c = await until('card with Allow', async () => { const x = await w.card(); return x?.choices ? x : null; }, name === 'lead' ? 20_000 : 12_000).catch(() => null);
      say('mainbuffer', name, 'buffer', v.history().type, 'Allow', !!c, 'card', !!(await w.card()), 'sizes', s.seen.map((x) => x.size), 'log', [...new Set(w.log().match(/screen shape outcome=\S+/g) ?? [])]);
      if (c) { const r = await allow(w, c); await until('ran', () => fs.existsSync(path.join(w.proj, 'made-a')), 10_000).catch(() => null); say('mainbuffer', name, 'allowed', r.status, 'ran', fs.existsSync(path.join(w.proj, 'made-a')), 'sizes', s.seen.map((x) => x.size)); await until('dialog b', () => v.grid().some((r) => /b step 99/.test(r)), 10_000).catch(() => null); await sleep(1500); }
      // What a look would do there: the same two sizes, by hand.
      const before = v.history(); await w.rpc('daemon.resizeSession', { id: 'pane', cols: COLS, rows: 1000 }); await sleep(400); await w.rpc('daemon.resizeSession', { id: 'pane', cols: COLS, rows: ROWS }); await sleep(1500);
      const after = v.history(); const times = (h) => h.lines.split('\n').filter((l) => l.includes('history line 119')).length; const steps = (h) => h.lines.split('\n').filter((l) => /step 99/.test(l)).length;
      say('mainbuffer', name, 'by hand: lines of history', before.normal, after.normal, 'history line 119', times(before), times(after), 'step 99', steps(before), steps(after), 'dialog', v.grid().some((r) => /esc to cancel/i.test(r))); s.stop();
    }
  },
  /** The request waits behind a typed message, and the editor is opened for that message (Ctrl+G). */
  ctrlgasked: async (w) => {
    const text = path.join(w.home, 'dialog.txt'); const ed = ['vim', 'vi'].find((x) => { try { execFileSync('/bin/sh', ['-c', `command -v ${x}`]); return true; } catch { return false; } });
    const node = path.join(w.home, 'show.cjs'); const heard = path.join(w.home, 'heard');
    const show = (body) => fs.writeFileSync(node, `const fs=require('fs');process.stdin.setRawMode?.(true);process.stdin.resume();process.stdin.on('data',d=>{if(String(d).includes('Q')){process.stdout.write('\\x1b[?1049l');process.exit()}});process.stdout.write('\\x1b[?1049h\\x1b[2J\\x1b[H'+${body}.split('\\n').join('\\r\\n'));process.stdout.on('resize',()=>fs.appendFileSync('${heard}',process.stdout.rows+'\\n'));setInterval(()=>{},1000);`);
    { const { v } = await begin(w, 'agent'); await sleep(1000); fs.writeFileSync(text, v.grid().join('\n')); }
    for (const mode of [...(ed ? [ed] : []), 'an editor with the message', 'an editor that shows the very dialog']) {
      if (mode !== ed) show(mode.endsWith('dialog') ? `fs.readFileSync('${text}','utf8')` : `fs.readFileSync(process.argv[2],'utf8')`);
      fs.writeFileSync(path.join(w.home, 'editor.sh'), mode === ed ? `#!/bin/sh\nexec ${ed} "$@"\n` : `#!/bin/sh\nexec '${process.execPath}' '${node}' "$@"\n`, { mode: 0o755 });
      await w.rpc('daemon.destroySession', { id: 'pane' }).catch(() => null); await sleep(500); for (const f of fs.readdirSync(w.proj)) fs.rmSync(path.join(w.proj, f), { force: true }); fs.writeFileSync(heard, '');
      const { v, pid } = await begin(w, 'late', 'exec ', false); await sleep(1500); const s = sizes(pid); v.s.write('some words');
      await until('the request behind the message', () => v.grid().some((r) => /Send or clear your message/i.test(r)), 40_000); await sleep(1500);
      const c0 = await w.card(); const n0 = s.seen.length; const key = v.grid().join('\n');
      v.s.write('\x07'); await sleep(15_000); const c = await w.card();
      say('ctrlgasked', mode, 'before: card', !!c0, 'Allow', !!c0?.choices, 'opened', v.grid().join('\n') !== key, 'screen', v.grid().filter((r) => r.trim()).slice(0, 2), 'with it open: card', !!c, 'Allow', !!c?.choices, 'sizes before', s.seen.slice(0, n0).map((x) => x.size), 'since', s.seen.slice(n0).map((x) => x.size), 'the editor heard', fs.readFileSync(heard, 'utf8').split('\n').filter(Boolean));
      v.s.write(mode === ed ? '\x1b:q!\r' : 'Q'); await sleep(1500); s.stop();
    }
  },
  /** An editor in the pane beside, and one opened over Claude's dialog while the request is pending. */
  over: async (w) => {
    const have = ['vim', 'vi', 'less'].filter((x) => { try { execFileSync('/bin/sh', ['-c', `command -v ${x}`]); return true; } catch { return false; } });
    const text = path.join(w.home, 'dialog.txt'); fs.writeFileSync(text, JSON.parse(fs.readFileSync(path.join(out, 'agent-60.json'), 'utf8')).small.slice(2).map((x) => x.trimEnd()).join('\n'));
    const beside = [];
    for (const prog of have) { await w.rpc('daemon.createSession', { id: `side-${prog}`, cmd: '/bin/sh', cwd: w.proj, cols: COLS, rows: ROWS, exec: { command: `${prog} '${text}'` } }); const p = (await w.rpc('daemon.listSessions')).find((x) => x.id === `side-${prog}`).pid; beside.push([prog, sizes(p)]); }
    const { v, pid } = await begin(w, 'agent', ''); const s = sizes(pid); await allow(w, await offered(w)); await until('dialog b', () => v.grid().some((r) => /b step 99/.test(r)));
    // Over the dialog at once, before its look: the program is stopped and an editor takes the terminal.
    v.s.write('\x1a'); await sleep(700); const stopped = execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim();
    const at = s.seen.length;
    for (const prog of have) { v.s.write(`${prog} '${text}'\r`); await sleep(9_000); say('over', prog, 'claude is', stopped, 'shows the dialog', v.grid().some((r) => /step 99/.test(r)), 'sizes since', s.seen.slice(at).map((x) => x.size)); v.s.write(prog === 'less' ? 'q' : '\x1b:q!\r'); await sleep(700); }
    for (const [prog, x] of beside) { x.stop(); say('over', 'beside', prog, x.seen.map((y) => y.size)); }
    v.s.write('fg\r'); await sleep(4_000); const c = await w.card(); say('over', 'back: dialog', v.grid().some((r) => /esc to cancel/i.test(r)), 'card', c ? c.choices?.length ?? 0 : null, 'all sizes', s.seen.map((x) => x.size)); s.stop();
  },
  editors: async (w) => {
    await w.rpc('daemon.createSession', { id: 'pane', cmd: '/bin/sh', cwd: w.proj, cols: COLS, rows: ROWS });
    const v = await w.viewer(); await until('shell', () => v.grid().some((r) => r.trim()));
    const text = path.join(w.home, 'dialog.txt'); fs.writeFileSync(text, JSON.parse(fs.readFileSync(path.join(out, 'agent-60.json'), 'utf8')).small.slice(2).map((x) => x.trimEnd()).join('\n'));
    const input = JSON.parse(fs.readFileSync(path.join(out, 'agent-60.json'), 'utf8')).call.input; const pid = (await w.rpc('daemon.listSessions')).find((x) => x.id === 'pane').pid;
    for (const prog of ['vim', 'less', 'nano', 'top', 'tmux'].filter((x) => { try { execFileSync('/bin/sh', ['-c', `command -v ${x}`]); return true; } catch { return false; } })) {
      v.s.write(`${prog}${/top|tmux/.test(prog) ? '' : ` '${text}'`}\r`); await sleep(1500); const s = sizes(pid);
      for (const kind of ['agent.session_start', 'agent.user_prompt_submit', 'agent.awaiting_input']) await w.rpc('daemon.hooks.signal', { kind, agent: 'claude', ptyId: 'pane', cwd: w.proj, ts: Date.now(), agentSessionId: '3d0c9b8e-5a41-4f7e-9b2d-6c1e8f0a7b25', payload: { hook_event_name: kind === 'agent.awaiting_input' ? 'PermissionRequest' : 'x', tool_name: 'Bash', tool_input: input, session_id: '3d0c9b8e-5a41-4f7e-9b2d-6c1e8f0a7b25', agent_id: 'a1b2c3d4e5f6a7b8c', permission_mode: 'default' } });
      await sleep(8_000); s.stop(); say('editors', prog, 'sizes', s.seen.map((x) => x.size), 'shows the dialog', v.grid().some((r) => /step 99/.test(r)));
      v.s.write({ vim: '\x1b:q!\r', less: 'q', nano: '\x18', top: 'q', tmux: 'exit\r' }[prog]); await sleep(800);
    }
  },
  others: async (w) => {
    const prog = path.join(w.home, 'listens.cjs'); const heard = path.join(w.home, 'heard');
    fs.writeFileSync(prog, `const fs=require('fs');const d=JSON.parse(fs.readFileSync('${path.join(out, 'agent-60.json')}','utf8'));process.stdout.write('\\x1b[?1049h\\x1b[2J\\x1b[H'+d.small.map(x=>x.trimEnd()).join('\\r\\n'));process.stdout.on('resize',()=>fs.appendFileSync('${heard}',process.stdout.rows+'\\n'));setInterval(()=>{},1000);`);
    await w.rpc('daemon.createSession', { id: 'pane', cmd: '/bin/sh', cwd: w.proj, cols: COLS, rows: ROWS });
    const v = await w.viewer(); await until('shell', () => v.grid().some((r) => r.trim()));
    v.s.write(`exec '${process.execPath}' '${prog}'\r`); await until('its dialog', () => v.grid().some((r) => /esc to cancel/i.test(r)));
    const input = JSON.parse(fs.readFileSync(path.join(out, 'agent-60.json'), 'utf8')).call.input;
    for (const kind of ['agent.session_start', 'agent.user_prompt_submit', 'agent.awaiting_input']) await w.rpc('daemon.hooks.signal', { kind, agent: 'claude', ptyId: 'pane', cwd: w.proj, ts: Date.now(), agentSessionId: '3d0c9b8e-5a41-4f7e-9b2d-6c1e8f0a7b25', payload: { hook_event_name: kind === 'agent.awaiting_input' ? 'PermissionRequest' : 'x', tool_name: 'Bash', tool_input: input, session_id: '3d0c9b8e-5a41-4f7e-9b2d-6c1e8f0a7b25', agent_id: 'a1b2c3d4e5f6a7b8c', permission_mode: 'default' } });
    await sleep(15_000); const c = await w.card();
    say('others', 'sizes it heard of', fs.existsSync(heard) ? fs.readFileSync(heard, 'utf8').trim().split('\n') : [], 'card', c ? { choices: c.choices?.length ?? 0 } : null);
  },
};
for (const [name, trial] of Object.entries(trials)) if (!only || only.includes(name)) await world(name, trial);
process.exit();
