// Throwaway. A pane on node-pty, as wmux had it: started detached, output ignored. Line JSON on a local port.
import net from 'node:net'; import fs from 'node:fs'; import { createRequire } from 'node:module';
const require = createRequire(import.meta.url); const pty = require('node-pty'); const { Terminal } = require('@xterm/headless');
const panes = new Map(); let next = 1;
const server = net.createServer((s) => { let buf = ''; s.on('error', () => undefined); s.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const q = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); let r = {}; try { r = act(q); } catch (e) { r = { error: String(e.message ?? e) }; } s.write(`${JSON.stringify(r)}\n`); } }); });
function act(q) {
  if (q.op === 'open') {
    const p = pty.spawn(q.file, q.args ?? [], { name: 'xterm-256color', cols: 120, rows: 30, cwd: q.cwd, env: q.env ?? process.env, useConptyDll: true }); const t = new Terminal({ cols: 120, rows: 30, scrollback: 500, allowProposedApi: true });
    const pane = { p, t, exit: null }; p.onData((d) => t.write(d)); t.onData((d) => { if (pane.exit === null) p.write(d); }); p.onExit((e) => { pane.exit = e.exitCode; }); panes.set(next, pane); return { id: next++, pid: p.pid };
  }
  if (q.op === 'quit') { setTimeout(() => process.exit(0), 100); return {}; }
  const pane = panes.get(q.id); if (q.op === 'write') pane.p.write(q.data); if (q.op === 'kill') pane.p.kill();
  if (q.op === 'read') { const b = pane.t.buffer.active; const out = []; for (let y = Math.max(0, b.length - 45); y < b.length; y++) out.push(b.getLine(y)?.translateToString(true) ?? ''); return { text: out.join('\n').trimEnd(), exit: pane.exit }; }
  return { exit: pane.exit };
}
server.listen(0, '127.0.0.1', () => fs.writeFileSync(process.argv[2], String(server.address().port)));
