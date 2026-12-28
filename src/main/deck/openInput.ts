// ─── A turn that takes a message while it runs (Add now) ─────────────────
//
// The turn's prompt is a stream that stays open until its raw `result`. The
// CLI takes a message written to it in with the next model request, or, when
// the turn ends first, starts a turn of its own for it. That second turn must
// not run: the message is the bot's next wake then. Closing the SDK's handle
// leaves the CLI up to 2 s, in which such a turn can still call wmux tools
// without asking, and killing it at once can lose the answer from the saved
// session. So from the result on every tool is refused by a hook, and with a
// message still waiting the process is killed after a moment and its exit
// awaited, before the turn is reported ended.
//
// What the CLI says of a message (`command_lifecycle`) needs msg_lifecycle_v1
// in its `init`: without it the turn takes none.
import { spawn, type ChildProcess } from 'node:child_process';
import type { SdkUserMessage } from './ClaudeSdkAdapter';

/** How long the CLI has to save the session before it is killed. */
export const INPUT_SAVE_MS = 500;
/** How long its exit is waited for after that. */
const EXIT_WAIT_MS = 2_000;

type Frame = { type?: unknown; subtype?: unknown; uuid?: unknown; isReplay?: unknown; parent_tool_use_id?: unknown; capabilities?: unknown; command_uuid?: unknown; state?: unknown };
type SpawnOptions = { command: string; args: string[]; cwd?: string; env: Record<string, string | undefined>; signal: AbortSignal };

const later = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms).unref?.(); });

export class OpenInput {
  /** The CLI reports what it does with a message. */
  ready = false;
  private over = false;
  private readonly unread: SdkUserMessage[];
  private wake: (() => void) | null = null;
  private child: ChildProcess | null = null;
  private ending: Promise<void> | null = null;
  /** Messages written and not taken in. */
  private readonly waiting = new Set<string>();
  /** The last message of the conversation before the result. */
  private last: string | null = null;

  /** The turn has a message one that comes too late can be cut after. */
  get begun(): boolean {
    return this.last !== null;
  }

  constructor(first: SdkUserMessage, private readonly saveMs = INPUT_SAVE_MS) {
    this.unread = [first];
  }

  /** The turn's prompt. */
  async *messages(): AsyncIterable<SdkUserMessage> {
    for (;;) {
      const next = this.unread.shift();
      if (next) yield next;
      else if (this.over) return;
      else await new Promise<void>((r) => { this.wake = r; });
    }
  }

  /** The SDK's own spawn, with the process kept to end it. */
  readonly startProcess = (o: SpawnOptions): ChildProcess => {
    this.child = spawn(o.command, o.args, { cwd: o.cwd, env: o.env as NodeJS.ProcessEnv, signal: o.signal, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    return this.child;
  };

  /** PreToolUse: nothing runs once the turn is over. */
  readonly gate = async (): Promise<Record<string, unknown>> => (this.over
    ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'wmux: this turn has ended' } }
    : {});

  /** Write a message into the running turn. `id` is a UUID. */
  add(id: string, text: string): boolean {
    if (!this.ready || this.over) return false;
    this.waiting.add(id);
    this.unread.push({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] }, parent_tool_use_id: null, session_id: '', uuid: id, priority: 'next' });
    this.wake?.();
    return true;
  }

  /** Read one frame; the id of a message it says was taken in, or null. */
  observe(raw: unknown): string | null {
    const m = raw as Frame;
    if (m.type === 'system' && m.subtype === 'init') this.ready = Array.isArray(m.capabilities) && m.capabilities.includes('msg_lifecycle_v1');
    else if ((m.type === 'assistant' || (m.type === 'user' && m.isReplay !== true)) && !m.parent_tool_use_id && typeof m.uuid === 'string') this.last = m.uuid;
    else if (m.type === 'command_lifecycle' && m.state === 'started' && typeof m.command_uuid === 'string' && this.waiting.delete(m.command_uuid)) return m.command_uuid;
    return null;
  }

  /** The turn is over (its raw result, or its stream ended without one).
   *  Resolves once nothing of it can run any more. Idempotent. */
  end(): Promise<void> {
    this.over = true;
    this.ending ??= this.stop();
    return this.ending;
  }

  /** The bot's session is ended: with a message waiting its process goes at
   *  once, before it can start a turn of its own for it. */
  kill(): void {
    this.over = true;
    if (this.waiting.size > 0) this.child?.kill('SIGKILL');
    this.wake?.();
  }

  /** Where the next turn resumes: before a message that came too late, which
   *  the CLI may have saved already. Null: at the end, as always. */
  resumeAt(): string | null {
    return this.waiting.size > 0 ? this.last : null;
  }

  private async stop(): Promise<void> {
    if (this.waiting.size > 0) {
      await later(this.saveMs);
      const child = this.child;
      if (child && child.exitCode === null && child.signalCode === null) {
        const gone = new Promise<void>((r) => { child.once('exit', () => r()); });
        child.kill('SIGKILL');
        await Promise.race([gone, later(EXIT_WAIT_MS)]);
      }
    }
    this.wake?.();
  }
}
