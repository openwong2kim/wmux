// A scriptable stand-in for `claude -p` stream-json: a fake ChildProcess whose
// stdin lines are recorded and whose stdout the test writes. It answers the
// initialize handshake by itself and exits when its stdin closes.
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { ChildBackend } from '../childBackend';

let nextPid = 3_900_000;

export class FakeClaude {
  readonly stdin: Array<Record<string, unknown>> = [];
  args: string[] = [];
  env: Record<string, string> = {};
  cwd = '';
  spawns = 0;
  /** Process groups the backend reaped after an exit. */
  readonly reaped: number[] = [];
  /** Answer the initialize handshake (false: never answer). */
  handshake = true;
  /** How other control requests (set_model, apply_flag_settings) are answered; undefined = never. */
  controlAnswer: ((subtype: string) => 'success' | 'error' | 'unsupported' | undefined) | null = null;
  /** What `mcp_status` lists (status by server name); undefined = never answered, null = a CLI without that request. */
  mcpServers: Record<string, string> | null | undefined = {};
  /** Ignore stdin EOF and kills (a process that will not die). */
  stubborn = false;
  /** Ignore stdin EOF but die on a kill (a hung agent). */
  ignoresEof = false;
  /** How long a killed process takes to go (Windows kills at once, with no wait for the EOF). */
  killTakesMs = 0;
  /** Exit with code 1 right after spawning (an agent that fails to start). */
  exitOnSpawn = false;
  /** Tree kills the backend sent. */
  kills = 0;
  private child: (EventEmitter & { stdout: PassThrough; stderr: PassThrough; exitCode: number | null; pid: number }) | null = null;

  backend(): ChildBackend {
    return new ChildBackend(
      (_command, args, cwd, env) => this.spawn(args, cwd, env),
      () => {
        this.kills += 1;
        if (this.stubborn) return;
        if (this.killTakesMs) setTimeout(() => this.exit(null, 'SIGKILL'), this.killTakesMs);
        else this.exit(null, 'SIGKILL');
      },
      (pid) => this.reaped.push(pid),
    );
  }

  private spawn(args: string[], cwd: string, env: Record<string, string>): ChildProcessWithoutNullStreams {
    this.spawns += 1;
    this.args = args;
    this.cwd = cwd;
    this.env = env;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let buffer = '';
    const stdin = new Writable({
      write: (chunk: Buffer, _encoding, callback) => {
        buffer += chunk.toString('utf8');
        let index: number;
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = JSON.parse(buffer.slice(0, index)) as Record<string, unknown>;
          buffer = buffer.slice(index + 1);
          this.stdin.push(line);
          const request = line.request as Record<string, unknown> | undefined;
          if (line.type === 'control_request' && request?.subtype === 'initialize' && this.handshake) {
            this.out({ type: 'control_response', response: { subtype: 'success', request_id: line.request_id, response: {} } });
          }
          else if (line.type === 'control_request' && request?.subtype === 'mcp_status') this.answerMcpStatus(line.request_id);
          else if (line.type === 'control_request' && request && request.subtype !== 'initialize' && request.subtype !== 'interrupt') {
            const answer = this.controlAnswer?.(String(request.subtype));
            if (answer === 'success') this.out({ type: 'control_response', response: { subtype: 'success', request_id: line.request_id, response: {} } });
            else if (answer === 'error') this.out({ type: 'control_response', response: { subtype: 'error', request_id: line.request_id, error: 'set_model: refused', error_code: 'invalid_request' } });
            else if (answer === 'unsupported') this.out({ type: 'control_response', response: { subtype: 'error', request_id: line.request_id, error: `Unsupported control request subtype: ${String(request.subtype)}`, error_code: 'unsupported_request' } });
          }
        }
        callback();
      },
    });
    stdin.on('finish', () => { if (!this.stubborn && !this.ignoresEof) this.exit(0, null); });
    const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr, pid: nextPid++, exitCode: null as number | null, signalCode: null });
    this.child = child;
    setImmediate(() => { child.emit('spawn'); if (this.exitOnSpawn) this.exit(1, null); });
    return child as unknown as ChildProcessWithoutNullStreams;
  }

  private answerMcpStatus(requestId: unknown): void {
    if (this.mcpServers === undefined) return;
    const response = this.mcpServers === null
      ? { subtype: 'error', request_id: requestId, error: 'Unsupported control request subtype: mcp_status', error_code: 'unsupported_request' }
      : { subtype: 'success', request_id: requestId, response: { mcpServers: Object.entries(this.mcpServers).map(([name, status]) => ({ name, status })) } };
    this.out({ type: 'control_response', response });
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  out(record: Record<string, unknown>): void {
    this.raw(JSON.stringify(record));
  }

  /** One stdout line as it is. */
  raw(line: string): void {
    this.child?.stdout.write(`${line}\n`);
  }

  exit(code: number | null, signal: string | null): void {
    this.stubborn = false;
    const child = this.child;
    if (!child || child.exitCode !== null) return;
    child.exitCode = code ?? -1;
    setImmediate(() => {
      child.emit('exit', code, signal);
      child.stdout.end();
      setImmediate(() => child.emit('close', code, signal));
    });
  }

  /** Every control_response written for this request id. */
  responses(requestId: string): Array<Record<string, unknown>> {
    return this.stdin.flatMap((line) => {
      const response = line.response as Record<string, unknown> | undefined;
      return line.type === 'control_response' && response?.request_id === requestId ? [response.response as Record<string, unknown>] : [];
    });
  }

  canUseTool(requestId: string, toolName: string, input: Record<string, unknown>, toolUseId?: string): void {
    this.out({
      type: 'control_request',
      request_id: requestId,
      request: { subtype: 'can_use_tool', tool_name: toolName, input, ...(toolUseId ? { tool_use_id: toolUseId } : {}) },
    });
  }

  toolUse(id: string, name: string, input: Record<string, unknown>): void {
    this.out({ type: 'assistant', session_id: 's', message: { id: `m-${id}`, role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
  }

  result(subtype = 'success', extra: Record<string, unknown> = {}): void {
    this.out({ type: 'result', subtype, session_id: 's', usage: { input_tokens: 10, output_tokens: 5 }, ...extra });
  }
}

export const tick = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait until `check` holds, polling briefly. */
export async function until(check: () => boolean, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not reached');
    await tick(5);
  }
}
