// The tool gate of a worker with a signed-in connection: the generated hook
// script, run as claude runs it (its command through a shell, the call as
// JSON on stdin, exit 2 refuses).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { browserWorkerGateScript, workerToolGateCommand, workerToolGateScript } from '../workerToolGate';
import { BROWSER_WORKER_REFUSED_TOOLS, BROWSER_WORKER_TOOLS } from '../../../shared/botBrowser';

// Signed-in connections reach workers on macOS and Linux only.
const WIN = process.platform === 'win32';
let base: string;
let command: string;

function run(call: unknown): { code: number | null; err: string } {
  const r = spawnSync('/bin/sh', ['-c', command], { input: typeof call === 'string' ? call : JSON.stringify(call), encoding: 'utf8' });
  return { code: r.status, err: r.stderr };
}
const passes = (tool_name: string) => run({ tool_name, tool_input: {} }).code === 0;

beforeAll(() => {
  if (WIN) return;
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-tool-gate-')));
  const gate = path.join(base, 'gate.cjs');
  fs.writeFileSync(gate, workerToolGateScript(['notion']));
  command = workerToolGateCommand(process.execPath, gate)!;
});
afterAll(() => {
  if (WIN) return;
  fs.rmSync(base, { recursive: true, force: true });
});

describe.skipIf(WIN)('the tool allowlist', () => {
  it('passes Bash, TodoWrite, the task\'s gateway tools and ledger_update', () => {
    for (const t of ['Bash', 'TodoWrite', 'mcp__notion__read_page', 'mcp__wmux__ledger_update']) expect(passes(t), t).toBe(true);
  });

  it('refuses every built-in file tool: they run outside the command sandbox', () => {
    for (const t of ['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Glob', 'Grep']) expect(passes(t), t).toBe(false);
  });

  it('refuses any other tool, known or not', () => {
    for (const t of ['ToolSearch', 'Task', 'Agent', 'WebFetch', 'WebSearch', 'KillShell', 'Frobnicate', 'mcp__wmux__channel_post', 'mcp__wmux__task_push', 'mcp__other__x', 'mcp__notionx__y', 'mcp__notion__', '']) {
      expect(passes(t), t).toBe(false);
    }
  });

  it('refuses with exit 2 and a reason on stderr, and refuses a call it cannot read', () => {
    const r = run({ tool_name: 'Read', tool_input: { file_path: 'x' } });
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/^wmux: Read is not available .*use Bash for files/);
    expect(run('not json').code).toBe(2);
    expect(run('').code).toBe(2);
  });

  it('refuses when its runtime cannot run it', () => {
    const missing = workerToolGateCommand('/nonexistent/wmux', path.join(base, 'gate.cjs'))!;
    const r = spawnSync('/bin/sh', ['-c', missing], { input: JSON.stringify({ tool_name: 'Bash' }), encoding: 'utf8' });
    expect(r.status).toBe(2);
  });
});

// Run by node itself, so it holds on Windows as well.
describe('a browser worker\'s gate', () => {
  let script: string;
  let folder: string;
  beforeAll(() => {
    folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-browser-gate-')));
    script = path.join(folder, 'gate.cjs');
    fs.writeFileSync(script, browserWorkerGateScript());
  });
  afterAll(() => { fs.rmSync(folder, { recursive: true, force: true }); });
  const ask = (call: unknown) => {
    const r = spawnSync(process.execPath, [script], { input: typeof call === 'string' ? call : JSON.stringify(call), encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
    return { code: r.status, err: r.stderr };
  };
  const tool = (name: string, tool_input: unknown = {}) => ask({ tool_name: name, tool_input });

  it('passes its own tools and nothing else: no shell, file, web, pane or message tool', () => {
    for (const t of ['TodoWrite', 'ToolSearch', 'mcp__wmux__ledger_update', ...BROWSER_WORKER_TOOLS.map((n) => `mcp__wmux__${n}`)]) expect(tool(t).code, t).toBe(0);
    for (const t of ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'Task', 'Skill', '', 'browser_open', 'mcp__other__browser_open',
      'mcp__wmux__terminal_send', 'mcp__wmux__repl_run', 'mcp__wmux__computer', 'mcp__wmux__send_message', 'mcp__wmux__task_push', ...BROWSER_WORKER_REFUSED_TOOLS.map((n) => `mcp__wmux__${n}`)]) {
      expect(tool(t).code, t).toBe(2);
    }
  });

  it('reads the arguments: no page script, no private tab, no borrowed tab', () => {
    const refused: Array<[string, unknown]> = [
      ['browser_wait', { fn: 'return true' }], ['browser_wait', { selector: '#a', fn: '' }],
      ['browser_open', { private: true }], ['browser_open', { private: 'true' }],
      ['browser_tabs', { action: 'borrow', surfaceId: 's' }], ['browser_tabs', { action: 'return', surfaceId: 's' }], ['browser_tabs', { action: ['list'] }],
    ];
    for (const [name, input] of refused) {
      const r = tool(`mcp__wmux__${name}`, input);
      expect(r.code, JSON.stringify(input)).toBe(2);
      expect(r.err).toMatch(/^wmux: mcp__wmux__browser_\w+ with \w+ is not available to a browser task: /);
    }
    const passed: Array<[string, unknown]> = [
      ['browser_wait', { selector: '#a', fn: null }], ['browser_open', { url: 'https://a.example', private: false }],
      ['browser_tabs', {}], ['browser_tabs', { action: 'new', url: 'https://a.example' }], ['browser_type', { ref: '1', text: 'fn' }],
    ];
    for (const [name, input] of passed) expect(tool(`mcp__wmux__${name}`, input).code, JSON.stringify(input)).toBe(0);
  });

  it('refuses a call it cannot read', () => {
    for (const call of ['', 'not json', { tool_name: 'mcp__wmux__browser_open', tool_input: 'x' }, { tool_name: 'mcp__wmux__browser_open', tool_input: [] }]) expect(ask(call).code).toBe(2);
  });
});

describe('the gate command', () => {
  it('runs the given runtime by its absolute path, as node, each path single-quoted', () => {
    expect(workerToolGateCommand('/Applications/wmux.app/Contents/MacOS/wmux', '/Users/me/.wmux/factory/worker-hooks/0123456789ab.cjs'))
      .toBe("ELECTRON_RUN_AS_NODE=1 '/Applications/wmux.app/Contents/MacOS/wmux' '/Users/me/.wmux/factory/worker-hooks/0123456789ab.cjs' || exit 2");
    expect(workerToolGateCommand("/opt/it's/wmux", '/w/gate.cjs')).toBe("ELECTRON_RUN_AS_NODE=1 '/opt/it'\\''s/wmux' '/w/gate.cjs' || exit 2");
  });

  it('refuses a runtime from PATH, a relative gate, and a control character (NUL, a newline)', () => {
    expect(workerToolGateCommand('node', '/w/gate.cjs')).toBeNull();
    expect(workerToolGateCommand('/opt/wmux', 'gate.cjs')).toBeNull();
    expect(workerToolGateCommand('/opt/wm\nux', '/w/gate.cjs')).toBeNull();
    expect(workerToolGateCommand('/opt/wmux', '/w/ga\u0000te.cjs')).toBeNull();
    expect(workerToolGateCommand('/opt/wmux', '/w/ga\rte.cjs')).toBeNull();
  });

  // #3269: a home with `@` (directory-service logins), an app copy named `wmux (1).app`, non-ASCII.
  it.skipIf(WIN)('carries @, parentheses, a quote, spaces, non-ASCII and shell syntax to the exact argv through /bin/sh', () => {
    const odd = fs.realpathSync(fs.mkdtempSync(path.join('/tmp', 'wg-')));
    try {
      const dir = path.join(odd, "user@example.com (1) it's 작업 $(x) `y` \"z\"");
      fs.mkdirSync(dir);
      const runtime = path.join(dir, 'wmux (1)');
      // A runtime that prints what it was given: its own path, its arguments, and the node switch.
      fs.writeFileSync(runtime, '#!/bin/sh\nprintf \'%s\\n\' "$0" "$@" "E=$ELECTRON_RUN_AS_NODE"\nexit 0\n', { mode: 0o755 });
      const gate = path.join(dir, 'gate @(x).cjs');
      const command = workerToolGateCommand(runtime, gate);
      expect(command).not.toBeNull();
      const r = spawnSync('/bin/sh', ['-c', command!], { encoding: 'utf8' });
      expect(r.status).toBe(0);
      expect(r.stdout.split('\n').slice(0, 3)).toEqual([runtime, gate, 'E=1']);
    } finally {
      fs.rmSync(odd, { recursive: true, force: true });
    }
  });
});
