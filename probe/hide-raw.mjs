// #3757 probe without Playwright's page setup (its focus emulation keeps a page "visible"):
// launch the packaged app through control-wmux, then speak raw CDP to the page.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';

const APP = process.argv[2];
const STATE = '.claude/skills/verify-wmux/.run/state.json';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ctl = (...args) => {
  const r = spawnSync('node', ['scripts/control-wmux.mjs', ...args], { encoding: 'utf8', timeout: 180_000 });
  console.log(`control-wmux ${args[0]}:`, (r.stdout || '').slice(0, 400), (r.stderr || '').slice(-400));
};
const cg = (pid) => execFileSync('probe/windows', [String(pid)], { encoding: 'utf8' }).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));

ctl('launch', '--app', APP, '--suffix', '-proberaw', '--timeout', '150000');
const state = JSON.parse(fs.readFileSync(STATE, 'utf8'));
try {
  const targets = await (await fetch(`http://127.0.0.1:${state.cdpPort}/json/list`)).json();
  const t = targets.find((x) => x.type === 'page' && /index\.html$/.test(new URL(x.url).pathname));
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const pending = new Map();
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); } };
  const evalJs = (expression) => new Promise((r) => { const n = ++id; pending.set(n, r); ws.send(JSON.stringify({ id: n, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } })); }).then((d) => d.result?.result?.value ?? d);
  const frames = `new Promise((r) => { let n = 0; const t0 = performance.now(); const f = () => { n++; if (performance.now() - t0 < 1000) requestAnimationFrame(f); }; requestAnimationFrame(f); setTimeout(() => r({ frames: n, vis: document.visibilityState, hidden: document.hidden }), 1200); })`;
  await sleep(3000);
  await evalJs(`globalThis.__vis = []; document.addEventListener('visibilitychange', () => globalThis.__vis.push(document.visibilityState)); 1`);
  console.log('before', JSON.stringify({ page: await evalJs(frames), cg: cg(state.pid) }));
  await evalJs('window.electronAPI.window.hide(), 1');
  await sleep(3000);
  console.log('after hide', JSON.stringify({ page: await evalJs(frames), changes: await evalJs('globalThis.__vis'), cg: cg(state.pid) }));
  ws.close();
} catch (e) {
  console.log('ERROR', e?.stack ?? e);
} finally {
  ctl('stop', '--purge');
}
