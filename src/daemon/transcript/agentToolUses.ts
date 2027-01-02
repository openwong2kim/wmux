// The calls a Claude session waits for, the lead's and every subagent's, read
// from their own transcripts.
//
// A subagent's permission dialog is drawn on the lead's pane, but its call is
// not in the lead's transcript: Claude Code writes it next to that one, in
// `<transcript without .jsonl>/subagents/agent-<id>.jsonl`, where <id> is the
// `agent_id` the subagent's hooks carry (measured on 2.1.358: the call is there
// within a second of its PermissionRequest, not yet when that hook runs).
//
// Only a transcript's LAST assistant message can hold a call that waits: the
// next one is not asked for before each call of the one before has its result.
// So a file is read back from its end to where that message starts.
//
// What an Allow rests on is that NOBODY ELSE waits with a call that fits. So
// whatever could hide a call is `unreadable`, never an empty list: a line that
// is no JSON, a message longer than is read, a link or a pipe in a file's
// place, a folder that could not be walked. Only a file that is not there is
// missing.
//
// The daemon that runs every terminal does this, so no read waits on its
// thread, a file is read again only when it changed (an agent that ended costs
// one `lstat`), and one look reads no more than READ_BYTES_MAX.

import fs from 'node:fs';
import path from 'node:path';
import { contentBlocks, isObject, type PendingToolUse } from './pendingToolUse';

/** The calls of one transcript's last assistant message: those before it all have their results. */
export interface LastCalls {
  /** Without a result yet, oldest first. A call is written a moment after its PermissionRequest: one that is not here may still wait. */
  waiting: readonly PendingToolUse[];
  /** With one, and when it came (ms; absent when the entry does not say). */
  done: ReadonlyArray<PendingToolUse & { at?: number }>;
  /** When the message began (ms): what was asked before is over. Absent with no message, or no time. */
  since?: number;
}
export type TranscriptCalls = LastCalls | 'unreadable';

export interface SessionToolUses {
  lead: TranscriptCalls;
  /** Every subagent's, by its id; `unreadable` when not all of them are known. */
  agents: ReadonlyMap<string, TranscriptCalls> | 'unreadable';
}

/** How much of a transcript's end is read: more only while its last message starts before it. */
const TAIL_BYTES = [16 * 1024, 256 * 1024, 4 * 1024 * 1024];
/** Most bytes one look reads. What it read is kept, so the next look gets further. */
export const READ_BYTES_MAX = 32 * 1024 * 1024;
const ENTRIES_MAX = 20_000;
const DEPTH_MAX = 6;
/** Files looked at side by side. */
const PARALLEL = 16;
/** A line is being written: look again this much later, this many times. */
const HALF_LINE_GAP_MS = 60;
const HALF_LINE_LOOKS = 4;
/** How far a process start, or a file's time, may be off. */
const START_SLACK_MS = 2_000;
/** Files remembered, over all sessions. */
const CACHE_MAX = 20_000;

/** One file as it was read. The same size and times: the same text, as transcripts are only added to. */
interface Read { key: string; calls: TranscriptCalls }

const keyOf = (s: fs.Stats): string => `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
const pause = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });
const missing = (err: unknown): boolean => (err as NodeJS.ErrnoException | null)?.code === 'ENOENT';

export class AgentToolUsesReader {
  private readonly cache = new Map<string, Read>();

  /**
   * The last calls of everybody in the session this lead transcript is of.
   * `startedAt`: when the Claude that runs it now started (ms). A subagent lives
   * in that process, so one whose transcript was last written before then waits
   * for nothing, whatever its last line says. Not one of `asking`: the ids of
   * those whose request is pending, which outweighs any clock. Never throws.
   */
  async read(leadTranscriptPath: string, { startedAt, asking }: { startedAt?: number; asking?: ReadonlySet<string> } = {}): Promise<SessionToolUses> {
    const budget = { bytes: READ_BYTES_MAX };
    const lead = await this.waiting(leadTranscriptPath, false, budget);
    if (!leadTranscriptPath.endsWith('.jsonl')) return { lead, agents: 'unreadable' };
    const files = await agentFiles(leadTranscriptPath.slice(0, -'.jsonl'.length));
    if (!files) return { lead, agents: 'unreadable' };
    const agents = new Map<string, TranscriptCalls>();
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(PARALLEL, files.length) }, async () => {
      while (next < files.length) {
        const file = files[next++]!;
        const id = /^agent-(.*)\.jsonl$/.exec(path.basename(file))![1]!;
        const calls = await this.waiting(file, true, budget, asking?.has(id) ? undefined : startedAt);
        // Two files of one agent: which one goes on is not known.
        agents.set(id, agents.has(id) ? 'unreadable' : calls);
      }
    }));
    return { lead, agents };
  }

  private async waiting(file: string, subagent: boolean, budget: { bytes: number }, startedAt?: number): Promise<TranscriptCalls> {
    for (let look = 1; ; look++) {
      const read = await this.readOnce(file, subagent, budget, startedAt);
      if (read !== 'half' || look === HALF_LINE_LOOKS) return read === 'half' ? 'unreadable' : read;
      await pause(HALF_LINE_GAP_MS);
    }
  }

  private async readOnce(file: string, subagent: boolean, budget: { bytes: number }, startedAt?: number): Promise<TranscriptCalls | 'half'> {
    let handle: fs.promises.FileHandle | null = null;
    try {
      const known = this.cache.get(file);
      // The lead's path was checked where it came from; a subagent's must be a file of its own.
      const seen = await (subagent ? fs.promises.lstat(file) : fs.promises.stat(file));
      if (!seen.isFile()) return 'unreadable';
      if (startedAt !== undefined && seen.mtimeMs < startedAt - START_SLACK_MS) return { waiting: [], done: [] };
      if (known?.key === keyOf(seen)) return known.calls;
      // A pipe or a link put there since: neither waited for nor followed.
      const { O_RDONLY, O_NONBLOCK = 0, O_NOFOLLOW = 0 } = fs.constants;
      handle = await fs.promises.open(file, O_RDONLY | O_NONBLOCK | (subagent ? O_NOFOLLOW : 0));
      const stat = await handle.stat();
      if (!stat.isFile()) return 'unreadable';
      let calls: TranscriptCalls | 'half' | 'more' = 'more';
      for (const bytes of TAIL_BYTES) {
        const start = Math.max(0, stat.size - bytes);
        const length = stat.size - start;
        budget.bytes -= length;
        if (budget.bytes < 0) return 'unreadable';
        const buf = Buffer.alloc(length);
        let filled = 0;
        while (filled < length) {
          const { bytesRead } = await handle.read(buf, filled, length - filled, start + filled);
          if (bytesRead === 0) return 'unreadable';
          filled += bytesRead;
        }
        const lines = buf.toString('utf8').split('\n');
        // A read that starts mid-file starts mid-line.
        if (start > 0) lines.shift();
        calls = lastMessageCalls(lines, subagent, start === 0);
        if (calls !== 'more') break;
      }
      if (calls === 'half') return 'half';
      const certain = calls === 'more' ? 'unreadable' : calls;
      this.remember(file, { key: keyOf(stat), calls: certain });
      return certain;
    } catch {
      return 'unreadable';
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  private remember(file: string, read: Read): void {
    this.cache.delete(file);
    this.cache.set(file, read);
    if (this.cache.size > CACHE_MAX) this.cache.delete(this.cache.keys().next().value as string);
  }
}

/** Every `agent-*.jsonl` under the session's `subagents`; null when that is not certain. */
async function agentFiles(sessionDir: string): Promise<string[] | null> {
  const root = path.join(sessionDir, 'subagents');
  for (const dir of [sessionDir, root]) {
    try {
      if (!(await fs.promises.lstat(dir)).isDirectory()) return null;
    } catch (err) {
      return missing(err) ? [] : null;
    }
  }
  const files: string[] = [];
  let entries = 0;
  const walk = async (dir: string, depth: number): Promise<boolean> => {
    const folder = await fs.promises.opendir(dir);
    for await (const entry of folder) {
      if (++entries > ENTRIES_MAX) return false;
      const file = path.join(dir, entry.name);
      if (/^agent-.*\.jsonl$/.test(entry.name)) {
        files.push(file); // looked at once more, as a file, before it is opened
      } else if (!entry.isFile()) {
        // A link, or a kind the file system does not tell: it may lead to more of them.
        if (!entry.isDirectory() && !(await fs.promises.lstat(file)).isDirectory()) return false;
        if (depth >= DEPTH_MAX || !(await walk(file, depth + 1))) return false;
      }
    }
    return true;
  };
  try {
    return await walk(root, 1) ? files : null;
  } catch {
    return null;
  }
}

const timeOf = (entry: Record<string, unknown>): number => (typeof entry['timestamp'] === 'string' ? Date.parse(entry['timestamp']) : NaN);

/** `more`: the last message starts before these lines. `half`: the last line is not written whole. */
function lastMessageCalls(lines: readonly string[], subagent: boolean, whole: boolean): TranscriptCalls | 'half' | 'more' {
  const waiting: PendingToolUse[] = [];
  const done: Array<PendingToolUse & { at?: number }> = [];
  const answered = new Map<unknown, number>();
  let message: unknown;
  let since = NaN;
  const found = (): LastCalls => ({ waiting, done, ...(Number.isNaN(since) ? {} : { since }) });
  let last = true;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i]!.trim()) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(lines[i]!);
    } catch {
      return last ? 'half' : 'unreadable';
    }
    last = false;
    // Older versions wrote a subagent's entries, marked so, into the lead's transcript.
    if (!isObject(entry) || (!subagent && entry['isSidechain'] === true)) continue;
    if (entry['type'] === 'user') {
      for (const block of contentBlocks(entry)) if (block['type'] === 'tool_result') answered.set(block['tool_use_id'], timeOf(entry));
    } else if (entry['type'] === 'assistant') {
      const id = isObject(entry['message']) ? entry['message']['id'] : undefined;
      if (message !== undefined && id !== message) return found();
      message = id;
      since = timeOf(entry);
      for (const block of contentBlocks(entry).reverse()) {
        const { id: callId, name, input } = block;
        if (block['type'] !== 'tool_use') continue;
        if (typeof callId !== 'string' || typeof name !== 'string') return 'unreadable';
        const call = { id: callId, name, input: isObject(input) ? input : {} };
        const at = answered.get(callId);
        if (at === undefined) waiting.unshift(call);
        else done.unshift({ ...call, ...(Number.isNaN(at) ? {} : { at }) });
      }
    }
  }
  return whole ? found() : 'more';
}
