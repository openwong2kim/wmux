// The page rows 16 and 17 click on. It tells this server by itself what it
// received: a debugger on the tab would change what is measured.
import http from 'node:http';

const box = (id, name, style) => `<button id="${id}" style="position:absolute;width:150px;height:40px;${style}">${name}</button>`;
const html = `<!doctype html><meta charset="utf-8"><title>held keys</title>
<body style="margin:0;height:900px;font:14px sans-serif">
${box('source', 'Drag from here', 'left:40px;top:60px')}
${box('target', 'Drop it here', 'left:40px;top:300px')}
${box('plain', 'Plain button', 'left:220px;top:60px')}
${box('twice', 'Press me twice', 'left:220px;top:120px')}
${box('login', 'Log in', 'left:220px;top:180px;text-transform:uppercase')}
<div style="display:none"><label>Never shown field <input id="unseen"></label></div>
<label style="position:absolute;left:40px;top:120px"><input type="checkbox" id="news"> Send me the newsletter</label>
<label style="position:absolute;left:40px;top:160px">Your nickname <input id="field" style="width:90px"></label>
<label style="position:absolute;left:40px;top:200px">Colour <select id="colour"><option>Red</option><option>Green</option></select></label>
<div style="position:absolute;left:220px;top:300px"><button id="menuButton" aria-haspopup="menu" aria-expanded="false">Open the menu</button>
<div role="menu" id="menuList" style="display:none"><div role="menuitem" tabindex="-1">Duplicate row</div><div role="menuitem" tabindex="-1">Archive row</div></div></div>
<div id="many" style="position:absolute;top:400px"></div>
<script>
const q = new URLSearchParams(location.search), slow = Number(q.get('slow') || 0);
let n = 0, over = '';
const tell = (what, more) => { const b = JSON.stringify({ tab: q.get('tab'), load: performance.timeOrigin, n: ++n, what, ...more }); if (!navigator.sendBeacon('/event', b)) fetch('/event', { method: 'POST', body: b }); };
const held = (e) => ['shift', 'alt', 'meta', 'ctrl'].filter((k) => e[k + 'Key']);
for (const type of ['mousedown', 'mousemove', 'mouseup', 'click', 'dblclick', 'keydown', 'contextmenu']) addEventListener(type, (e) => {
  if (type === 'mousemove' && !e.buttons) return;
  tell(type, { on: e.target.id || e.target.nodeName, held: held(e), key: e.key, code: e.code });
  if (type === 'mousemove' && slow) for (const until = Date.now() + slow; Date.now() < until;);
  if (type === 'mouseup') tell('released', { on: document.elementFromPoint(e.clientX, e.clientY)?.id || 'nothing' });
}, true);
addEventListener('input', (e) => tell('input', { on: e.target.id, value: e.target.value }), true);
const byId = (id) => document.getElementById(id);
byId('menuButton').onclick = () => { const open = byId('menuList').style.display === 'none'; byId('menuList').style.display = open ? 'block' : 'none'; byId('menuButton').setAttribute('aria-expanded', open); };
for (let i = 0; i < Number(q.get('many') || 0); i++) byId('many').insertAdjacentHTML('beforeend', '<button>Item number ' + i + '</button>');
tell('load', { focus: document.hasFocus() });
</script>`;

/** Serves it on 127.0.0.1. `events(tab)` is what that tab has told so far. */
export async function servePage() {
  const all = [];
  const watchers = new Set();
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST') { res.setHeader('content-type', 'text/html'); res.end(html); return; }
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { try { const e = { at: Date.now(), ...JSON.parse(body) }; all.push(e); for (const w of watchers) w(e); } catch { /* not ours */ } res.statusCode = 204; res.end(); });
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    all,
    url: (tab, more = '') => `${origin}/?tab=${tab}${more}`,
    events: (tab) => all.filter((e) => e.tab === tab).sort((a, b) => a.load - b.load || a.n - b.n),
    /** Resolves with the first event `is` accepts; null after `ms`. */
    first: (is, ms) => new Promise((resolve) => {
      const done = (v) => { clearTimeout(timer); watchers.delete(w); resolve(v); };
      const w = (e) => { if (is(e)) done(e); };
      const timer = setTimeout(() => done(null), ms);
      watchers.add(w);
    }),
    close: () => server.close(),
  };
}
