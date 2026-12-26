// A stand-in for the model behind the managed chats of row 27: a small server on
// 127.0.0.1 that speaks the Messages API (Claude Code, by ANTHROPIC_BASE_URL)
// and the Responses API (Codex, by a model provider of its own), with streaming.
// A prompt names its chat and its number, "[A-1] ...", and that decides the
// answer, "(answer A-1)". Every request is kept, with its whole message list.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';

const MARK = /\[([A-Z])-(\d+)\]/g;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cut = (s, n = 600) => (s.length > n ? `${s.slice(0, n)}…` : s);

const textOf = (content) => (typeof content === 'string' ? content : (content ?? []).map((b) => b.text
  ?? (b.type === 'tool_use' ? `<tool_use ${b.name}>` : b.type === 'tool_result' ? `<tool_result ${textOf(b.content)}>` : '')).join('\n'));
/** Both APIs' message lists as [{ role, text, result }]. */
function messagesOf(body) {
  if (Array.isArray(body.messages)) return body.messages.map((m) => ({ role: m.role, text: textOf(m.content), result: Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result') }));
  return (Array.isArray(body.input) ? body.input : []).filter((m) => m.role).map((m) => ({ role: m.role, text: textOf(m.content), result: false }));
}
/** The newest prompt of a chat in the list, and whether a tool has answered since. */
function asked(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role !== 'user') continue;
    const m = [...messages[i].text.matchAll(MARK)].at(-1);
    if (m) return { chat: m[1], n: Number(m[2]), results: messages.slice(i + 1).filter((x) => x.result).map((x) => x.text) };
  }
  return null;
}

/**
 * `tools`: by the letter of a chat, the call it answers a prompt with:
 * { name: RegExp, input }. `hold`: the letters whose answer is begun and then
 * held open until release().
 */
export async function startModel({ file, tools = {}, hold = [] }) {
  const requests = [];
  const held = new Set();
  let released = false;
  const note = (row) => fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...row })}\n`);

  function plan(body) {
    const messages = messagesOf(body);
    const offered = (body.tools ?? []).map((t) => t.name).filter(Boolean);
    const who = asked(messages);
    const r = { t: Date.now(), n: requests.length + 1, chat: who?.chat ?? null, prompt: who?.n ?? null, main: (body.tools ?? []).length > 0, offered, messages, kind: 'text', text: 'Nothing to do.' };
    if (who) {
      const name = `(answer ${who.chat}-${who.n})`;
      r.text = `${name} The stand-in has read this.${who.results.length ? ` The tool said: ${cut(who.results.at(-1), 200)}` : ''}`;
      const call = r.main && !who.results.length && tools[who.chat];
      if (call) {
        const tool = offered.find((t) => call.name.test(t));
        if (tool) Object.assign(r, { kind: 'tool', tool, input: call.input });
        else r.text = `${name} The tool is not on offer.`;
      } else if (r.main && hold.includes(who.chat) && !released) r.kind = 'hold';
    }
    requests.push(r);
    return r;
  }

  async function wait(r, res, beat) {
    held.add(r.chat);
    for (let i = 0; !released && !res.destroyed; i++) { if (i % 20 === 19) beat(); await sleep(500); }
    r.gone = res.destroyed; // the agent hung up while it waited
    note({ answers: r.n, held: true, gone: r.gone });
  }

  async function claude(r, body, res) {
    const id = `msg_${crypto.randomUUID().replaceAll('-', '').slice(0, 24)}`;
    const usage = { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 5 };
    const block = r.kind === 'tool' ? { type: 'tool_use', id: `toolu_${crypto.randomUUID().replaceAll('-', '').slice(0, 24)}`, name: r.tool, input: r.input } : { type: 'text', text: r.text };
    const stop = r.kind === 'tool' ? 'tool_use' : 'end_turn';
    const message = { id, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage };
    if (!body.stream) {
      if (r.kind === 'hold') await wait(r, res, () => {});
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ...message, content: [block], stop_reason: stop }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'request-id': `req_${r.n}` });
    const say = (type, more = {}) => { if (!res.destroyed) res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...more })}\n\n`); };
    say('message_start', { message });
    if (block.type === 'tool_use') {
      say('content_block_start', { index: 0, content_block: { ...block, input: {} } });
      say('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
    } else {
      say('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      if (r.kind === 'hold') {
        say('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Still thinking about it. ' } });
        // Pings alone: more text would be something happening in the chat.
        await wait(r, res, () => say('ping'));
      }
      say('content_block_delta', { index: 0, delta: { type: 'text_delta', text: block.text } });
    }
    say('content_block_stop', { index: 0 });
    say('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } });
    say('message_stop');
    res.end();
  }

  function codex(r, res) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const say = (type, more) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...more })}\n\n`);
    const item = (text) => ({ type: 'message', role: 'assistant', id: `msg_${r.n}`, content: text ? [{ type: 'output_text', text }] : [] });
    say('response.created', { response: { id: `resp_${r.n}` } });
    say('response.output_item.added', { output_index: 0, item: item('') });
    say('response.output_text.delta', { item_id: `msg_${r.n}`, output_index: 0, content_index: 0, delta: r.text });
    say('response.output_item.done', { output_index: 0, item: item(r.text) });
    say('response.completed', { response: { id: `resp_${r.n}`, usage: { input_tokens: 10, input_tokens_details: null, output_tokens: 5, output_tokens_details: null, total_tokens: 15 } } });
    res.end();
  }

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const path = req.url.split('?')[0];
      try {
        const json = (code, v) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
        if (req.method !== 'POST') { note({ method: req.method, path }); json(req.method === 'HEAD' ? 200 : 404, { type: 'error', error: { type: 'not_found_error', message: 'not here' } }); return; }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (path === '/v1/messages/count_tokens') { json(200, { input_tokens: 100 }); return; }
        if (path !== '/v1/messages' && path !== '/v1/responses') { note({ method: 'POST', path }); json(404, { type: 'error', error: { type: 'not_found_error', message: 'not here' } }); return; }
        const r = plan(body);
        note({ n: r.n, path, model: body.model, stream: body.stream === true, chat: r.chat, prompt: r.prompt, answer: r.kind, tool: r.tool, tools: r.offered.length, mcp: r.offered.filter((t) => t.startsWith('mcp__') && !t.startsWith('mcp__wmux__')), messages: r.messages.map((m) => `${m.role}: ${cut(m.text)}`) });
        if (path === '/v1/responses') codex(r, res);
        else await claude(r, body, res);
        r.done = !r.gone;
      } catch (err) {
        note({ path, error: String(err?.stack ?? err) });
        if (!res.headersSent) res.statusCode = 500;
        res.end();
      }
    });
  });
  server.requestTimeout = 0;
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    /** The agent's own requests (they offer tools) for prompt `n` of a chat. */
    of: (chat, n) => requests.filter((r) => r.main && r.chat === chat && (n === undefined || r.prompt === n)),
    held: (chat) => held.has(chat),
    release: () => { released = true; },
    close: () => { released = true; server.close(); server.closeAllConnections(); },
  };
}
