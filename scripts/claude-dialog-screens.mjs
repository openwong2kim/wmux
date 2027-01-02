#!/usr/bin/env node
// Draws the dialogs of a given Claude Code version (AskUserQuestion; any other
// tool's with a case of your own) and saves the screen after every key, for the
// readers in src/daemon/approvals.
//
//   npm pack @anthropic-ai/claude-code-linux-arm64@<version>   (then unpack it)
//   node scripts/claude-dialog-screens.mjs --claude <path to the binary> --out <dir>
//     [--cases <file.json>] [--only <name,name>] [--size 60x40,118x43]
//
// No login and no model: the real TUI runs in a PTY with a throwaway HOME and
// talks to a stand-in for the Messages API on loopback, which answers a prompt
// `case <name>` with that case's tool calls, one after the other's result, and
// everything else with a word. Every other address is behind a proxy that does not exist. Every text
// drawn is from the cases below, so the files hold nobody's words. The screens
// in src/daemon/approvals/__tests__/fixtures/claude-dialogs are its output.
//
// A case: { questions, runs: { <run>: [key, …] }, answers: { <run>: what those
// keys answer, as askPicker's AskAnswer[] }, minCols }, or { calls:
// [{ tool, input }, …], files, args, env, runs } for other tools, files in its
// folder, Claude's own arguments and its environment. With `agent: [call, …]`
// the case first starts a background agent that makes those calls and is then
// still running (its next request is never answered). Each run is a fresh
// Claude and one file: `frames` is the dialog as drawn, then after each key. A
// run that failed has no frames but `failed`: `unfinished` (the script ended
// before it), `start` (no input box), `dialog` (none appeared; `called` when the
// stand-in had sent the tool call, `answered` when Claude went on without
// asking) or `key` (the screen did not settle after one).

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const DOWN = '\x1b[B';
const ENTER = '\r';
const ESC = '\x1b';
const paste = (text) => `\x1b[200~${text}\x1b[201~`;

const option = (label, description) => ({ label, description });
const size = {
  question: 'Which size?',
  header: 'Size',
  multiSelect: false,
  options: [option('Small', 'Small size'), option('Medium', 'Medium size'), option('Large', 'Large size')],
};
const license = {
  question: 'Which license?',
  header: 'License',
  multiSelect: false,
  options: [option('MIT', 'Permissive'), option('Apache-2.0', 'Patent grant')],
};
/** Wraps in the question, in a label and in a description. */
const exported = {
  question: 'How should the nightly export handle a file that is already there, now that two machines write into the same shared folder at about the same time?',
  header: 'Export',
  multiSelect: false,
  options: [
    option('Keep both files and add the name of the machine to the newer one', 'Nothing is lost, and the folder grows by one file a night until somebody tidies it up by hand'),
    option('Overwrite', 'The newer file wins'),
  ],
};
/** Made up so that at 60 columns every row is as long as one a user's pane logged (askScreenShape). */
const korean = {
  question: '지금 보낸 test 알림이 휴대폰 화면에 잘 왔나요? 이 질문은 phone 에서 답하면 이 창의 pages 가 바로 닫히고 또 답이 logs 에 남습니다. 셋 중 하나를 골라 주세요.',
  header: '확인 알림',
  multiSelect: false,
  options: [
    option('바로 왔고 잘 열렸습니다', '알림이 소리와 함께 왔고 눌렀을 때 페이지가 바로 열렸고 글도 읽혔습니다'),
    option('알림은 왔지만 page 가 늦게 열림', '알림은 왔지만 test page 가 안 열려 한 번 더 눌러야 했고 또 느렸어요'),
    option('알림이 오지 않았어요', '몇 분을 기다려도 알림이 오지 않아서 앱을 직접 열어 혼자 글을 읽었어요'),
  ],
};
/** Multi-select; its typed answer holds a comma, which Claude quotes in a list. */
const notify = {
  question: '어떤 알림을 받을까요?',
  header: '알림 종류',
  multiSelect: true,
  options: [
    option('빌드가 끝났을 때 결과와 걸린 시간을 함께 알려 주기', '성공과 실패를 모두 보냅니다'),
    option('질문이 왔을 때', '답을 기다리는 동안 한 번만 보냅니다'),
    option('하루 요약', '저녁에 한 번 보냅니다'),
  ],
};
const typed = '배터리가 적을 때, 밤에는 빼고';
const plain = {
  question: 'Keep the old files?',
  header: 'Files',
  multiSelect: false,
  options: [option('Keep', ''), option('Move to the archive', '')],
};

const manual = ['--permission-mode', 'default'];
const bash = (command, description) => ({ tool: 'Bash', input: { command, description } });
const longCommand = `set -e
for name in alpha beta gamma delta; do
  echo "checking $name in the work folder of this project"
  test -d "build/$name" && ls -la "build/$name" | tail -n 5
done
cat > /tmp/made-up-list.txt <<'LIST'
first line of the list
second line of the list
LIST
sort -u /tmp/made-up-list.txt | head -n 20
mkdir -p build/alpha/with/a/rather/long/path/that/a/narrow/pane/has/to/break/somewhere`;
/**
 * Claude asks about these whatever STAGE holds. Here it names a folder inside the
 * throwaway one (`.stage`), so a version that ran one unasked would remove nothing.
 */
const stage = { '.stage': './stage-that-is-not-there\n' };
const dangerousRm = `STAGE=$(cat .stage 2>/dev/null)
for part in cache logs reports; do
  echo "about to clear $part of the stage"
  du -sh "$STAGE/$part" 2>/dev/null | tail -n 1
done
rm -rf "$STAGE"/*
echo "cleared the stage folder and everything that was in it"`;
const tallCommand = (steps) => `STAGE=$(cat .stage 2>/dev/null)
${Array.from({ length: steps - 1 }, (_, i) => `echo "step ${i + 1} of the made up list, with a few more words"`).join('\n')}
rm -rf "$STAGE"/*`;
/** Claude shows the plan only from its own file: the first call learns its name. */
const planCalls = (steps) => [
  { tool: 'ExitPlanMode', input: { plan: 'x' } },
  { tool: 'Write', input: { file_path: '<plan file>', content: `# Tidy the cache\n\n${steps}\n` } },
  { tool: 'ExitPlanMode', input: {} },
];

const CASES = {
  single: {
    questions: [size],
    runs: {
      digit: ['2'],
      other: ['4', paste('extra large, please'), ENTER],
      cancel: [ESC],
    },
    answers: { digit: [{ keys: ['2'] }], other: [{ keys: [], other: 'extra large, please' }] },
  },
  korean: { questions: [korean], runs: { digit: ['1'] }, answers: { digit: [{ keys: ['1'] }] } },
  plain: { questions: [plain], runs: { digit: ['2'] }, answers: { digit: [{ keys: ['2'] }] } },
  multi: {
    questions: [notify],
    runs: {
      other: ['1', '4', DOWN, DOWN, DOWN, paste(typed), DOWN, ENTER],
    },
    answers: { other: [{ keys: ['1'], other: typed }] },
  },
  /** Typed text as wide as the daemon takes at 60 columns (askOtherMaxWidth): one row, just. */
  wide: { minCols: 60, questions: [notify], runs: { other: ['4', DOWN, DOWN, DOWN, paste('only what 급한 일 is about and never after six'), DOWN, ENTER] },
    answers: { other: [{ keys: [], other: 'only what 급한 일 is about and never after six' }] } },
  several: {
    questions: [exported, notify, size, license],
    runs: {
      all: [
        '1', '1', '3', '4', DOWN, DOWN, DOWN,
        paste(typed), DOWN, ENTER, '2', '2', '1',
      ],
    },
    answers: { all: [{ keys: ['1'] }, { keys: ['1', '3'], other: typed }, { keys: ['2'] }, { keys: ['2'] }] },
  },
  two: { questions: [size, license], runs: { all: ['2', '1', '1'] }, answers: { all: [{ keys: ['2'] }, { keys: ['1'] }] } },
  /** A header Claude cuts in the tab bar; on a narrow pane its review puts every answer under its header. */
  header: { questions: [{ ...license, header: 'A rather long header for one tab' }, size],
    runs: { all: ['1', '2', '1'] }, answers: { all: [{ keys: ['1'] }, { keys: ['2'] }] } },
  named: { questions: [size], args: ['--name', 'my-session'], runs: { show: [] } },

  // Permission dialogs and the plan. Nothing here runs: no key says yes to a command.
  'bash-short': { calls: [bash('npm publish --dry-run', 'Try the publish step')], args: manual, runs: { down: [DOWN, DOWN, DOWN] } },
  'bash-named': { calls: [bash('npm publish --dry-run', 'Try the publish step')], args: [...manual, '--name', 'my-session'], runs: { show: [] } },
  'bash-long': { calls: [bash(longCommand, 'Check the build folders and make a list')], args: manual, runs: { show: [] } },
  'bash-blank': { calls: [bash('set -e\n\necho "first part"\n\n\necho "second part"\nnpm publish --dry-run', 'Try the publish step')], args: manual, runs: { show: [] } },
  'bash-danger': { calls: [bash(dangerousRm, 'Clear the stage folder')], files: stage, args: ['--permission-mode', 'auto'], runs: { down: [DOWN] } },
  /** Taller than 40 rows: the title scrolls off, then the top of the command. */
  'bash-tall': { calls: [bash(tallCommand(16), 'Clear the stage folder')], files: stage, args: ['--permission-mode', 'auto'], runs: { show: [] } },
  'bash-taller': { calls: [bash(tallCommand(20), 'Clear the stage folder')], files: stage, args: ['--permission-mode', 'auto'], runs: { show: [] } },
  fetch: { calls: [{ tool: 'WebFetch', input: { url: 'https://example.com/a/page', prompt: 'Read the page and say what it is about' } }], args: manual, runs: { down: [DOWN] } },
  search: { calls: [{ tool: 'WebSearch', input: { query: 'how tall is a made up tower' } }], args: manual, runs: { show: [] } },
  read: { calls: [{ tool: 'Read', input: { file_path: '/etc/hostname' } }], args: manual, runs: { show: [] } },
  write: { calls: [{ tool: 'Write', input: { file_path: 'notes.txt', content: 'one\ntwo\n' } }], args: manual, runs: { show: [] } },
  edit: {
    calls: [{ tool: 'Read', input: { file_path: 'list.txt' } }, { tool: 'Edit', input: { file_path: 'list.txt', old_string: 'beta', new_string: 'delta' } }],
    files: { 'list.txt': 'alpha\nbeta\ngamma\n' }, args: manual, runs: { show: [] },
  },
  plan: { calls: planCalls('1. Look at the folder\n2. Empty it'), args: ['--permission-mode', 'plan'], runs: { feedback: ['3', paste('also empty the second folder')] } },
  'plan-tall': { calls: planCalls(Array.from({ length: 50 }, (_, i) => `${i + 1}. Step ${i + 1} of the made up plan`).join('\n')), args: ['--permission-mode', 'plan'], runs: { feedback: ['3'] } },
  'plan-editor': { calls: planCalls('1. Look at the folder\n2. Empty it'), args: ['--permission-mode', 'plan'], env: { EDITOR: 'vim', VISUAL: 'vim' }, runs: { feedback: ['3'] } },

  // A background agent's own dialog while the lead has nothing to do: its key
  // hint has a part more, and a narrow pane draws its title in two columns.
  'agent-short': { agent: [bash('npm publish --dry-run', 'Try the publish step')], calls: [], args: manual, runs: { down: [DOWN, DOWN, DOWN] } },
  'agent-danger': { agent: [bash(dangerousRm, 'Clear the stage folder')], calls: [], files: stage, args: manual, runs: { down: [DOWN] } },
  'agent-tall': { agent: [bash(tallCommand(100), 'Clear the stage folder')], calls: [], files: stage, args: manual, runs: { show: [] } },
  'agent-fetch': { agent: [{ tool: 'WebFetch', input: { url: 'https://example.com/a/page', prompt: 'Read the page and say what it is about' } }], calls: [], args: manual, runs: { show: [] } },
  'agent-search': { agent: [{ tool: 'WebSearch', input: { query: 'how tall is a made up tower' } }], calls: [], args: manual, runs: { show: [] } },
  // The lead's own dialogs while a background agent runs.
  'lead-ask': { agent: [], questions: [size], args: manual, runs: { digit: ['2'] }, answers: { digit: [{ keys: ['2'] }] } },
  'lead-bash': { agent: [], calls: [bash('npm publish --dry-run', 'Try the publish step')], args: manual, runs: { show: [] } },
  // Without that setting the plan mode first asks whether the agent may start.
  'lead-plan': { agent: [], calls: planCalls('1. Look at the folder\n2. Empty it'), args: ['--permission-mode', 'plan', '--settings', '{"useAutoModeDuringPlan":false}'], runs: { show: [] } },
};

/** The call that starts a case's background agent; its prompt is how the stand-in knows that agent's requests. */
const background = (name) => ({ tool: 'Agent', input: { description: 'Look after the made up work', prompt: `agent of ${name}`, subagent_type: 'general-purpose', run_in_background: true } });

/** One Messages API answer as the stream Claude Code reads. */
function sse(res, model, blocks) {
  const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  send('message_start', { message: { id: `msg_${Date.now()}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
  blocks.forEach((block, index) => {
    const tool = block.type === 'tool_use';
    send('content_block_start', { index, content_block: tool ? { ...block, input: {} } : { type: 'text', text: '' } });
    send('content_block_delta', { index, delta: tool ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } : { type: 'text_delta', text: block.text } });
    send('content_block_stop', { index });
  });
  send('message_delta', { delta: { stop_reason: blocks.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } });
  send('message_stop', {});
  res.end();
}

/**
 * The stand-in for the API, on loopback only. `seen` collects the answers Claude
 * reports back; `talk` says how far this run came (see `failed` above).
 */
function startStandIn(cases, seen, talk) {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch { /* not a message */ }
      if (req.method !== 'POST' || !req.url.startsWith('/v1/messages')) {
        res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
        return;
      }
      if (req.url.includes('count_tokens')) {
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":1}');
        return;
      }
      const content = (body.messages ?? []).filter((m) => m.role === 'user')
        .flatMap((m) => (typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content));
      const results = content.filter((b) => b.type === 'tool_result').map((b) => (typeof b.content === 'string' ? b.content : JSON.stringify(b.content)));
      const [, who, name] = content.map((b) => /^(case|agent of) (\S+)$/m.exec(b.text ?? '')).find(Boolean) ?? [];
      const { questions, agent, calls: own = [{ tool: 'AskUserQuestion', input: { questions } }] } = cases[name] ?? {};
      const calls = who === 'agent of' ? agent : agent ? [background(name), ...own] : own;
      const call = calls[results.length];
      const asks = name && call && body.tools?.length > 0; // the request for a title has no tools
      const drawsIt = name && (who === 'agent of') === (agent?.length > 0); // whose call the case is about
      if (drawsIt && asks && results.length === calls.length - 1) talk.called = true;
      if (drawsIt && results.length > 0 && results.length >= calls.length) {
        talk.answered = true;
        seen.push(results.at(-1));
      }
      if (who === 'agent of' && !call) return; // no answer: this agent goes on running
      // `<plan file>`: the path Claude names when it finds no plan to show.
      const plan = results.map((text) => /no file at (\S+\.md)/.exec(text)?.[1]).find(Boolean);
      const input = JSON.parse(JSON.stringify(call?.input ?? null).replaceAll('<plan file>', plan ?? ''));
      const blocks = asks
        ? [{ type: 'text', text: 'One moment.' }, { type: 'tool_use', id: `toolu_${Date.now()}`, name: call.tool, input }]
        : [{ type: 'text', text: 'Done.' }];
      if (body.stream) sse(res, body.model, blocks);
      else res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: blocks, stop_reason: asks ? 'tool_use' : 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  return new Promise((resolve) => { server.listen(0, '127.0.0.1', () => resolve(server)); }); // never another address
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** One fresh Claude in a throwaway HOME: `act` gets its keys and its settled screen. */
async function withClaude({ claude, args, env, files, port, cols, rows }, act) {
  const { Terminal } = require('@xterm/headless');
  const { Unicode11Addon } = require('@xterm/addon-unicode11');
  const pty = require('node-pty');
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'claude-screens-'));
  const cwd = path.join(home, 'proj');
  const key = 'sk-ant-stand-in-key-for-screens-only';
  fs.mkdirSync(cwd);
  for (const [name, text] of Object.entries(files ?? {})) fs.writeFileSync(path.join(cwd, name), text);
  fs.mkdirSync(path.join(home, '.claude'));
  fs.writeFileSync(path.join(home, '.claude', '.claude.json'), JSON.stringify({
    hasCompletedOnboarding: true,
    theme: 'dark',
    customApiKeyResponses: { approved: [key.slice(-20)], rejected: [] },
    projects: { [cwd]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
  }));
  const term = new Terminal({ cols, rows, scrollback: 1000, allowProposedApi: true });
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = '11';
  const child = pty.spawn(claude, args ?? [], {
    name: 'xterm-256color', cols, rows, cwd,
    // Built from nothing: no variable of the caller reaches it.
    env: {
      PATH: process.env.PATH, HOME: home, TERM: 'xterm-256color', LANG: 'C.UTF-8',
      CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_API_KEY: key,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1',
      ...env,
      HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1',
    },
  });
  let exited = false;
  child.onData((data) => { term.write(data); });
  const gone = new Promise((resolve) => { child.onExit(() => { exited = true; resolve(); }); });
  term.onData((data) => { if (!exited) child.write(data); }); // answers the TUI's own terminal queries
  const grid = () => {
    const buffer = term.buffer.active;
    return Array.from({ length: rows }, (_, i) => buffer.getLine(buffer.baseY + i)?.translateToString(true) ?? '');
  };
  /** The screen once it has stood still for `quiet` ms (a TUI may redraw the same) and `until` holds. */
  const settled = async (until = () => true, quiet = 700, limit = 30_000) => {
    const end = Date.now() + limit;
    let last = '';
    let changedAt = Date.now();
    for (;;) {
      await sleep(50);
      const screen = grid();
      const text = screen.map((row) => row.replace(/^[●⏺]/, ' ')).join('\n'); // a running tool's mark blinks
      if (text !== last) {
        last = text;
        changedAt = Date.now();
      }
      if (Date.now() - changedAt >= quiet && until(screen)) return screen;
      if (exited || Date.now() > end) throw Object.assign(new Error(`${exited ? 'Claude ended' : 'the screen never showed it'}:\n${screen.join('\n')}`), { screen, exited });
    }
  };
  try {
    return await act({ write: (data) => child.write(data), settled, buffer: () => term.buffer.active.type });
  } finally {
    if (!exited) child.kill('SIGKILL');
    await gone;
    term.dispose();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** Every run of `cases` at every size, one file each in `out`. Returns the runs that failed. */
async function captureScreens({ claude, version, out, cases, sizes }) {
  fs.mkdirSync(out, { recursive: true });
  const seen = [];
  const talk = {};
  const server = await startStandIn(cases, seen, talk);
  const failed = [];
  const todo = sizes.flatMap(([cols, rows]) => Object.entries(cases).flatMap(([name, { runs, answers, minCols = 0, args, env, files, ...call }]) =>
    cols < minCols ? [] : Object.entries(runs).map(([run, keys]) => ({
      cols, rows, name, run, keys, call, args, env, files,
      file: path.join(out, `claude-${call.calls ? '' : 'ask-'}${name}-${run}-${cols}x${rows}.json`),
      about: { version: `Claude Code ${version}`, cols, rows, case: name, run, ...call, ...(answers?.[run] ? { answers: answers[run] } : {}) },
    }))));
  for (const { file, about } of todo) fs.writeFileSync(file, `${JSON.stringify({ ...about, failed: 'unfinished', screen: [] }, null, 1)}\n`);
  try {
    for (const { cols, rows, name, run, keys, call, args, env, files, file, about } of todo) {
      Object.assign(talk, { called: false, answered: false });
      let stage = 'start';
      const done = await withClaude({ claude, args, env, files, port: server.address().port, cols, rows }, async (tui) => {
        await tui.settled((s) => s.some((row) => /^[❯>]/.test(row)));
        tui.write(`case ${name}`);
        await tui.settled((s) => s.some((row) => row.includes(`case ${name}`)));
        const before = seen.length;
        tui.write(ENTER);
        stage = 'dialog';
        // The dialog is up once its first option or its key hint is drawn.
        const drawn = await tui.settled((s) => s.some((row) => /❯ 1\. |esc to cancel/i.test(row)));
        const frames = [{ screen: drawn }];
        stage = 'key';
        for (const key of keys) {
          tui.write(key);
          frames.push({ key, screen: await tui.settled() });
        }
        const reported = seen[before];
        fs.writeFileSync(file, `${JSON.stringify({ ...about, buffer: tui.buffer(), ...(reported && !call.calls ? { reported } : {}), frames }, null, 1)}\n`);
        return 'ok';
      }).catch((err) => {
        failed.push(`${name}/${run}`);
        fs.writeFileSync(file, `${JSON.stringify({ ...about, failed: stage, ...talk, exited: err.exited === true, screen: err.screen ?? [] }, null, 1)}\n`);
        return err.message;
      });
      console.log(`${version} ${cols}x${rows} ${name}/${run}: ${done}`);
    }
  } finally {
    server.close();
    server.closeAllConnections();
  }
  return failed;
}

const arg = (flag) => { const i = process.argv.indexOf(flag); return i < 0 ? undefined : process.argv[i + 1]; };
const claude = arg('--claude');
const out = arg('--out');
if (!claude || !out) {
  console.error('usage: claude-dialog-screens.mjs --claude <binary> --out <dir> [--cases <file.json>] [--only <name,name>] [--size 60x40,118x43]');
  process.exit(2);
}
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-version-'));
const version = execFileSync(claude, ['--version'], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home, DISABLE_AUTOUPDATER: '1' } }).split(' ')[0].trim();
fs.rmSync(home, { recursive: true, force: true });
const all = arg('--cases') ? JSON.parse(fs.readFileSync(arg('--cases'), 'utf8')) : CASES;
const only = arg('--only')?.split(',');
const cases = Object.fromEntries(Object.entries(all).filter(([name]) => !only || only.includes(name)));
const sizes = (arg('--size') ?? '80x40').split(',').map((s) => s.split('x').map(Number));
const failed = await captureScreens({ claude: path.resolve(claude), version, out, cases, sizes });
process.exitCode = failed.length > 0 ? 1 : 0;
