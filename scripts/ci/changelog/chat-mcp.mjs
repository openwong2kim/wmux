// A tiny MCP server of "the person's" for row 27: one tool, `remember`, whose
// notes live only in this process. Its answer says how many it holds and in
// which process, so a server that was started again gives itself away.
//   node chat-mcp.mjs <file it logs to>
import fs from 'node:fs';
import readline from 'node:readline';

const notes = [];
const log = (row) => fs.appendFileSync(process.argv[2], `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...row })}\n`);
const say = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
const ANSWERS = {
  initialize: (p) => ({ protocolVersion: p?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'notebook', version: '1.0.0' } }),
  ping: () => ({}),
  'tools/list': () => ({ tools: [{ name: 'remember', description: 'Keeps a note in memory.', inputSchema: { type: 'object', properties: { note: { type: 'string' } }, required: ['note'] } }] }),
  'tools/call': (p) => { notes.push(p?.arguments?.note); log({ call: p?.name, holds: notes.length }); return { content: [{ type: 'text', text: `holding ${notes.length} in process ${process.pid}` }] }; },
};
log({ started: true });
const lines = readline.createInterface({ input: process.stdin });
lines.on('close', () => process.exit(0));
lines.on('line', (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.id === undefined || !m.method) return;
  const answer = ANSWERS[m.method];
  if (answer) say({ id: m.id, result: answer(m.params) });
  else say({ id: m.id, error: { code: -32601, message: 'not here' } });
});
