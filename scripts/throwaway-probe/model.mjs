// Throwaway: a stand-in for the model. Streams "tick 1" .. "tick 40", one a second, then "turn complete N".
import http from 'node:http'; import fs from 'node:fs';
const [portFile, log] = process.argv.slice(2); let n = 0; const note = (t) => fs.appendFileSync(log, `${new Date().toISOString()} ${t}\n`);
http.createServer((req, res) => {
  let body = ''; req.on('data', (d) => { body += d; }); req.on('end', () => {
    note(`${req.method} ${req.url} ${body.length}`); if (req.method !== 'POST' || !/responses/.test(req.url)) { res.writeHead(404); res.end('{}'); return; }
    const id = ++n; const quick = /answer at once/.test(body.slice(-4000)); let i = 0; let text = ''; let over = false; res.writeHead(200, { 'content-type': 'text/event-stream' });
    const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`); const item = (t) => ({ type: 'message', id: `m${id}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: t, annotations: [] }] });
    res.on('close', () => { if (!over) note(`turn ${id} CUT OFF by the client after tick ${i}`); clearInterval(timer); });
    ev('response.created', { response: { id: `r${id}` } }); ev('response.output_item.added', { output_index: 0, item: { type: 'message', id: `m${id}`, role: 'assistant', status: 'in_progress', content: [] } });
    const say = (t) => { text += t; ev('response.output_text.delta', { item_id: `m${id}`, output_index: 0, content_index: 0, delta: t }); };
    const timer = setInterval(() => { i++; say(quick ? '' : `tick ${i}\n`); if (i < (quick ? 1 : 40)) return; clearInterval(timer); say(`turn complete ${id}`); ev('response.output_item.done', { output_index: 0, item: item(text) }); ev('response.completed', { response: { id: `r${id}`, usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } }); over = true; note(`turn ${id} complete`); res.end(); }, 1000);
  });
}).listen(0, '127.0.0.1', function () { fs.writeFileSync(portFile, String(this.address().port)); });
