// Row 26: a pane watched from a browser (#4085), in the machine's own Chrome.
// What reaches the browser is read from Chrome's network events, so it is what
// went over the wire, and it is put together again and compared with the file.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';

export const title = 'Row 26: a pane watched from a browser';
export const minutes = 8;

const LINES = 12_000;
const chromePath = () => ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((f) => fs.existsSync(f));

async function openChrome(h) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-chrome-'));
  const child = spawn(chromePath(), ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--use-mock-keychain', '--window-size=1400,900', 'about:blank'], { env: h.env, stdio: 'ignore' });
  const file = path.join(profile, 'DevToolsActivePort');
  const where = await h.waitFor('Chrome', () => { const [port, p] = fs.readFileSync(file, 'utf8').split('\n'); return p ? `ws://127.0.0.1:${port}${p}` : null; }, 60_000);
  if (!where) throw new Error('Chrome did not start');
  const ws = new WebSocket(where);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = () => j(new Error('no connection to Chrome')); });
  let id = 0; const waiting = new Map(); const listeners = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id) { const w = waiting.get(m.id); waiting.delete(m.id); if (m.error) w?.reject(new Error(m.error.message)); else w?.resolve(m.result); return; }
    listeners.get(m.sessionId)?.(m.method, m.params);
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const n = ++id; const t = setTimeout(() => { waiting.delete(n); reject(new Error(`Chrome: ${method} timed out`)); }, 20_000);
    waiting.set(n, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (v) => { clearTimeout(t); reject(v); } });
    ws.send(JSON.stringify({ id: n, method, params, sessionId }));
  });
  return { send, on: (s, fn) => listeners.set(s, fn), end: () => { ws.close(); child.kill('SIGTERM'); } };
}

/** A page, and the newest pane stream it has open. */
async function openPage(h, chrome, url) {
  const { targetId } = await chrome.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await chrome.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params) => chrome.send(method, params, sessionId);
  const s = { streams: 0, requestId: null, pty: null, asksCompressed: false, text: '', raw: 0, wire: 0, kinds: {} };
  chrome.on(sessionId, (method, p) => {
    if (method === 'Network.requestWillBeSent' && p.request.url.includes('/api/stream?')) {
      const q = new URL(p.request.url).searchParams;
      Object.assign(s, { streams: s.streams + 1, requestId: p.requestId, pty: q.get('session'), asksCompressed: q.get('z') === '1', text: '', raw: 0, wire: 0, kinds: {} });
    } else if (p?.requestId !== s.requestId || !s.requestId) { /* another request */ } else if (method === 'Network.dataReceived') s.wire += p.encodedDataLength || p.dataLength;
    else if (method === 'Network.eventSourceMessageReceived') {
      s.kinds[p.eventName] = (s.kinds[p.eventName] ?? 0) + 1;
      if (!/^z?(data|snapshot)$/.test(p.eventName)) return;
      const bytes = Buffer.from(p.data, 'base64');
      const plain = p.eventName.startsWith('z') ? inflateRawSync(bytes) : bytes;
      s.raw += plain.length; s.text += plain.toString('latin1');
    }
  });
  await send('Network.enable'); await send('Page.enable');
  await send('Page.navigate', { url });
  const evaluate = async (expression) => (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result?.value;
  return {
    s, send, evaluate,
    /** The rows as the page has them in its DOM; empty where they are painted on a canvas. */
    rows: () => evaluate("[...document.querySelectorAll('.xterm-rows > div')].map((d) => d.textContent.replace(/\\u00a0/g, ' ').trimEnd()).filter(Boolean)"),
    shot: async (name) => fs.writeFileSync(path.join(h.dir, `${name}.png`), Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64')),
    async type(text) {
      const at = await evaluate("(() => { const r = document.querySelector('.xterm').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()");
      for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount: 1 });
      for (const c of text) {
        await send('Input.dispatchKeyEvent', c === '\n' ? { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' } : { type: 'keyDown', key: c, text: c });
        await send('Input.dispatchKeyEvent', { type: 'keyUp', key: c === '\n' ? 'Enter' : c });
      }
    },
    close: () => chrome.send('Target.closeTarget', { targetId }),
  };
}

/** Which of the numbered lines are missing from `text`, and whether the rest stand in order. */
function missing(text) {
  const seen = [...text.matchAll(/#(\d{5})#/g)].map((m) => +m[1]);
  const have = new Set(seen);
  let gone = 0; for (let i = 1; i <= LINES; i++) if (!have.has(i)) gone++;
  return { gone, inOrder: seen.every((n, i) => i === 0 || n > seen[i - 1]), last: seen.at(-1) };
}

export default async function web(h) {
  const { expect, log, sleep, waitFor } = h;
  const E = (what, ok, detail) => expect(`26 (#4085): ${what}`, ok, detail);
  if (!chromePath()) { E('(set up) this machine has a Chrome', false); return; }

  // A diff in colour, every line with a number of its own.
  const file = path.join(os.tmpdir(), 'watched-diff.txt');
  const words = ['const', 'return', 'await', 'session', 'stream', 'buffer', 'client', 'offset', 'render', 'false', 'null', 'width'];
  let seed = 7; const word = () => words[(seed = (seed * 1103515245 + 12345) % 2147483648) % words.length];
  fs.writeFileSync(file, Array.from({ length: LINES }, (_, i) => {
    const sign = i % 3 === 0 ? '\x1b[32m+' : i % 3 === 1 ? '\x1b[31m-' : ' ';
    return `${sign}#${String(i + 1).padStart(5, '0')}# \x1b[1m${word()}\x1b[22m ${word()} = ${word()}(${word()}, ${seed % 9973}); // ${word()} ${word()}\x1b[0m\n`;
  }).join(''));
  const size = fs.statSync(file).size;

  const started = await h.cli('web', '--allow-input', '--port', '7799', '--show-token', '--json');
  let info; try { const v = JSON.parse(started.out); info = v.result ?? v; } catch { /* below */ }
  if (!E('(set up) `wmux web --allow-input` runs', !!info?.token, info ? `port ${info.port}, input ${info.allowInput}` : started.err.slice(0, 300))) return;
  const chrome = await openChrome(h);
  try {
    for (const where of ['/', '/classic']) {
      try { await onePage(where); } catch (err) { E(`${where}: went to its end`, false, String(err.stack)); }
    }
  } finally {
    chrome.end();
    await h.cli('web', '--stop');
  }

  async function onePage(where) {
    const name = where === '/' ? 'main' : 'classic';
    const page = await openPage(h, chrome, `http://127.0.0.1:${info.port}${where}?token=${encodeURIComponent(info.token)}`);
    const { s } = page;
    try {
      const shown = await waitFor(`${where} shows a pane`, () => s.pty && (s.kinds.snapshot || s.kinds.zsnapshot), 45_000);
      if (!shown) await page.shot(`${name}-nothing`);
      if (!E(`${where}: the page shows a pane`, shown, `pane ${s.pty}, asks for compressed frames: ${s.asksCompressed}`)) return;
      await sleep(3000);

      // Typing first: a short echo, and the command arrives in the real pane.
      const proof = path.join(os.tmpdir(), `typed-${name}`);
      fs.rmSync(proof, { force: true });
      await page.type(`echo ok-${name} > ${proof}\n`);
      E(`${where}: what is typed in the browser runs in the pane`, await waitFor('the typed command', () => fs.existsSync(proof), 15_000), (await h.screen(s.pty, 4)).join(' | '));

      // The large output, in one go.
      const before = { raw: s.raw, wire: s.wire, at: s.text.length, streams: s.streams };
      const t0 = Date.now();
      await h.type(s.pty, `clear; cat ${file}; echo END-$((40+2))-${name}`);
      const end = await waitFor('the last line', () => s.text.includes(`END-42-${name}`), 60_000, 100);
      const ms = Date.now() - t0;
      await sleep(2000);
      const raw = s.raw - before.raw; const wire = s.wire - before.wire;
      const m = missing(s.text.slice(before.at));
      E(`${where}: a coloured diff of ${(size / 1e6).toFixed(2)} MB arrives to its last line, whole and in order`, end && m.gone === 0 && m.inOrder, `${ms} ms; lines missing ${m.gone}, in order ${m.inOrder}, last ${m.last}; streams ${before.streams} -> ${s.streams}; frames ${JSON.stringify(s.kinds)}`);
      E(`${where}: it takes less than half the data it took before (as base64, one third more than the output)`, wire > 0 && wire < raw * 4 / 3 / 2, `output ${raw} bytes, before at least ${Math.round(raw * 4 / 3)}, now ${wire} on the wire: ${(wire / (raw * 4 / 3) * 100).toFixed(0)} %`);
      const theirs = (await h.screen(s.pty, 12)).filter((l) => /#\d{5}#|END-/.test(l));
      const rows = await page.rows();
      if (rows?.length) E(`${where}: the page's last lines are the pane's`, theirs.length > 3 && theirs.every((l) => rows.some((r) => r.trim() === l.trim())), `pane: ${theirs.slice(-3).join(' | ')}; page: ${rows.slice(-4).join(' | ')}`);
      else log(`           ${where} paints on a canvas: its screen is for the eye, ${name}-large.png; the pane's last lines: ${theirs.slice(-3).join(' | ')}`);
      await page.shot(`${name}-large`);
      await page.type(`echo again-${name} >> ${proof}\n`);
      E(`${where}: typing still works after it`, await waitFor('the second command', () => fs.readFileSync(proof, 'utf8').includes(`again-${name}`), 15_000));

      // A reload in the middle of an output that takes some seconds.
      const streams = s.streams;
      await h.type(s.pty, `clear; for i in 1 2 3 4 5 6 7 8; do cat ${file}; sleep 1; done; echo DONE-$((40+2))-${name}`);
      await sleep(3500);
      const cutAt = missing(s.text).last;
      await page.send('Page.reload');
      const again = await waitFor('the page has a new stream', () => s.streams > streams && (s.kinds.snapshot || s.kinds.zsnapshot), 30_000, 100);
      const done = await waitFor('the output ends', () => s.text.includes(`DONE-42-${name}`), 60_000, 100);
      await sleep(2000);
      E(`${where}: reloaded in the middle, the page goes on to the last line`, again && done, `reloaded near line ${cutAt}; streams ${streams} -> ${s.streams}; frames since ${JSON.stringify(s.kinds)}`);
      const after = await page.rows();
      if (after?.length) E(`${where}: and shows the pane's end`, after.some((r) => r.includes(`DONE-42-${name}`)), after.slice(-3).join(' | '));
      await page.shot(`${name}-after-reload`);
      await page.type(`echo third-${name} >> ${proof}\n`);
      E(`${where}: typing works after the reload`, await waitFor('the third command', () => fs.readFileSync(proof, 'utf8').includes(`third-${name}`), 15_000));
    } finally { await page.close().catch(() => {}); }
  }
}
