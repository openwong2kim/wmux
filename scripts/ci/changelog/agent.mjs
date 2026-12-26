// Runs INSIDE a wmux pane: starts the packaged MCP server as an agent would and
// passes calls to it from the test script outside, so that they carry this
// pane's identity.
//   node agent.mjs <file for its port> <the app's resources folder>
// Keys that reach this terminal are kept too: nothing meant for a page may.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const [portFile, resources] = process.argv.slice(2);
const servers = new Map();
let keys = '';
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.on('data', (c) => { keys += c; if (String(c) === '\x03') process.exit(0); });

/** The entry the app registered for an agent; the packaged file itself without one. */
function entry() {
  try {
    const e = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8')).mcpServers.wmux;
    if (e?.command) return { from: 'registered', command: e.command, args: e.args ?? [], env: e.env ?? {} };
  } catch { /* none */ }
  return { from: 'package', command: process.execPath, args: [path.join(resources, 'mcp-bundle', 'index.js')], env: {} };
}
function start(id) {
  const e = entry();
  const child = spawn(e.command, e.args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...e.env } });
  const s = { child, waiting: new Map(), next: 1, stderr: '', exited: null };
  servers.set(id, s);
  let text = '';
  child.stdout.on('data', (c) => {
    text += c;
    for (let at; (at = text.indexOf('\n')) >= 0; text = text.slice(at + 1)) {
      let m = null;
      try { m = JSON.parse(text.slice(0, at)); } catch { continue; }
      if (m.id !== undefined && !m.method) { s.waiting.get(m.id)?.(m); s.waiting.delete(m.id); }
    }
  });
  child.stderr.on('data', (c) => { s.stderr += c; });
  child.stdin.on('error', () => {});
  const end = (why) => { s.exited = why; for (const f of s.waiting.values()) f({ error: { message: `the server ended (${why})` } }); s.waiting.clear(); };
  child.on('error', (err) => end(String(err)));
  child.on('exit', (code) => end(`exit ${code}`));
  const say = (m) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
  s.ask = (method, params, ms = 60_000) => new Promise((resolve) => {
    if (s.exited) { resolve({ error: { message: `the server ended (${s.exited})` } }); return; }
    const n = s.next++;
    const timer = setTimeout(() => { s.waiting.delete(n); resolve({ error: { message: `no answer to ${method} in ${ms / 1000} s` } }); }, ms);
    s.waiting.set(n, (m) => { clearTimeout(timer); resolve(m); });
    say({ id: n, method, params });
  });
  return s.ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '2.1.340' } }, 30_000)
    .then((r) => { say({ method: 'notifications/initialized' }); return { from: e.from, command: e.command, args: e.args, error: r.error?.message }; });
}
const ACTS = {
  start: ({ id }) => start(id),
  async call({ id, tool, args, ms }) {
    const r = await servers.get(id).ask('tools/call', { name: tool, arguments: args ?? {} }, ms);
    if (r.error) return { text: r.error.message, isError: true };
    return { text: (r.result.content ?? []).map((c) => c.text ?? `(${c.type})`).join('\n'), isError: r.result.isError === true };
  },
  tools: async ({ id }) => (await servers.get(id).ask('tools/list', {})).result?.tools?.map((t) => t.name) ?? [],
  keys: () => { const k = keys; keys = ''; return { hex: Buffer.from(k).toString('hex'), text: k }; },
  stderr: ({ id }) => servers.get(id)?.stderr ?? '',
};
http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', async () => {
    let out;
    try { const m = JSON.parse(body); out = { ok: await ACTS[m.do](m) }; } catch (err) { out = { error: String(err?.stack ?? err) }; }
    res.end(JSON.stringify(out));
  });
}).listen(0, '127.0.0.1', function () {
  fs.writeFileSync(`${portFile}.tmp`, String(this.address().port));
  fs.renameSync(`${portFile}.tmp`, portFile);
  console.log('the stand-in agent waits for calls');
});
