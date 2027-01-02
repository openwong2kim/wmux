// The tool call a Claude pane is waiting on, read from its own transcript.
//
// A `terminal_prompt` record may be answered from a phone only when the dialog
// on screen is bound to the call the agent actually made: the transcript's
// latest `tool_use` that has no `tool_result` yet, with the same tool and the
// same full command. Screen text alone is not enough — a dialog can be printed
// by anything running in the pane, and a row inside a command can be read as
// the dialog's frame. The transcript is written by the agent itself.

import fs from 'node:fs';
import path from 'node:path';

export interface PendingToolUse {
  /** The `tool_use` block's id — one dialog instance. */
  id: string;
  name: string;
  input: Record<string, unknown>;
  /**
   * How many `tool_use` blocks in the read window have no `tool_result` yet,
   * this one included. More than one means parallel calls: their dialogs come
   * one at a time, so the latest call is not necessarily the dialog on screen.
   * ABSENT when the count cannot be trusted: the read window was cut and no
   * `user` entry precedes the earliest unanswered call inside it, so another
   * call of the same batch may lie before the window.
   */
  unanswered?: number;
}

/** How much of the transcript's end is read. A permission wait is at the tail. */
export const PENDING_TOOL_USE_TAIL_BYTES = 256 * 1024;

export type Json = Record<string, unknown>;
export const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

export function contentBlocks(entry: Json): Json[] {
  const message = entry['message'];
  if (!isObject(message)) return [];
  const content = message['content'];
  return Array.isArray(content) ? content.filter(isObject) : [];
}

/**
 * The latest `tool_use` in these transcript entries (oldest first) if no
 * `tool_result` answers it; null otherwise. Sidechain (subagent) entries are
 * not the pane's own dialog and are skipped.
 */
export function latestPendingToolUse(
  entries: readonly unknown[],
  opts: { windowCut?: boolean } = {},
): PendingToolUse | null {
  const { open, latestId, whole } = openToolUses(entries, opts);
  const found = open[open.length - 1];
  if (!found || found.id !== latestId) return null;
  return whole ? { ...found, unanswered: open.length } : found;
}

/** The unanswered calls of one transcript's window, oldest first. */
interface OpenToolUses {
  open: PendingToolUse[];
  /** The window's last call, answered or not. */
  latestId?: string;
  /** No unanswered call can lie before the window (see PendingToolUse.unanswered). */
  whole: boolean;
}

/** `sidechain`: the entries are a subagent's own, which Claude Code marks so. */
function openToolUses(entries: readonly unknown[], opts: { windowCut?: boolean; sidechain?: boolean } = {}): OpenToolUses {
  const answered = new Set<string>();
  const called = new Map<string, { call: PendingToolUse; at: number }>();
  let latestId: string | undefined;
  let firstUser = -1;
  entries.forEach((entry, index) => {
    if (!isObject(entry) || (entry['isSidechain'] === true) !== (opts.sidechain === true)) return;
    const type = entry['type'];
    if (type === 'user' && firstUser < 0) firstUser = index;
    for (const block of contentBlocks(entry)) {
      if (type === 'assistant' && block['type'] === 'tool_use') {
        const id = block['id'];
        const name = block['name'];
        if (typeof id === 'string' && id && typeof name === 'string' && name) {
          const at = called.get(id)?.at ?? index;
          called.delete(id); // written twice: the order is of the last one
          called.set(id, { call: { id, name, input: isObject(block['input']) ? block['input'] : {} }, at });
          latestId = id;
        }
      } else if (type === 'user' && block['type'] === 'tool_result' && typeof block['tool_use_id'] === 'string') {
        answered.add(block['tool_use_id']);
      }
    }
  });
  const open = [...called.values()].filter((c) => !answered.has(c.call.id));
  // A cut window may hide an earlier call of the same batch: the count is
  // trusted only when a `user` entry (a prompt or a result) comes before the
  // earliest unanswered call, i.e. the batch started inside the window.
  const whole = !opts.windowCut || (firstUser >= 0 && open.every((c) => firstUser < c.at));
  return { open: open.map((c) => c.call), ...(latestId !== undefined ? { latestId } : {}), whole };
}

/**
 * Read the transcript's tail and find its pending tool call. Null when the file
 * cannot be read or nothing is pending. Synchronous and bounded.
 */
export function readPendingToolUse(
  transcriptPath: string,
  maxBytes = PENDING_TOOL_USE_TAIL_BYTES,
): PendingToolUse | null {
  const tail = readEntries(transcriptPath, maxBytes);
  return tail ? latestPendingToolUse(tail.entries, tail) : null;
}

/** The entries in the last `maxBytes` of a transcript, or null when it cannot be read. */
function readEntries(transcriptPath: string, maxBytes: number): { entries: unknown[]; windowCut: boolean } | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(transcriptPath, 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    // A read that starts mid-file starts mid-line.
    if (start > 0) lines.shift();
    const entries: unknown[] = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        entries.push(JSON.parse(line));
      } catch {
        // A half-written last line, or a line cut by the window: skipped.
      }
    }
    return { entries, windowCut: start > 0 };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* already gone */ }
    }
  }
}

/** What a Claude session's transcripts say about one of its subagents (see readAgentToolUses). */
export interface AgentToolUses {
  /** That subagent's own unanswered calls. */
  own: PendingToolUse[];
  /** `own` is all of them: none can lie before the window that was read. */
  whole: boolean;
  /** The unanswered calls of the lead and of every other subagent. */
  others: () => PendingToolUse[];
}

/** How many other subagents' transcripts are read, the last written first. */
const OTHER_AGENTS_MAX = 64;

/**
 * A subagent's calls are not in the lead's transcript: Claude Code writes them
 * next to it, in `<transcript without .jsonl>/subagents/agent-<id>.jsonl`, where
 * <id> is the `agent_id` its hooks carry (measured on 2.1.358: the waiting call
 * is there within a second of its PermissionRequest). Null when that subagent
 * has no readable transcript.
 */
export function readAgentToolUses(
  leadTranscriptPath: string,
  agentId: string,
  maxBytes = PENDING_TOOL_USE_TAIL_BYTES,
): AgentToolUses | null {
  if (!/^[\w-]{1,128}$/.test(agentId) || !leadTranscriptPath.endsWith('.jsonl')) return null;
  const dir = path.join(leadTranscriptPath.slice(0, -'.jsonl'.length), 'subagents');
  const file = `agent-${agentId}.jsonl`;
  const openIn = (transcriptPath: string, sidechain: boolean): OpenToolUses | null => {
    const tail = readEntries(transcriptPath, maxBytes);
    return tail ? openToolUses(tail.entries, { windowCut: tail.windowCut, sidechain }) : null;
  };
  const own = openIn(path.join(dir, file), true);
  if (!own) return null;
  return {
    own: own.open,
    whole: own.whole,
    others: () => {
      const written = (name: string): number => {
        try { return fs.statSync(path.join(dir, name)).mtimeMs; } catch { return 0; }
      };
      const names = fs.readdirSync(dir)
        .filter((name) => name.startsWith('agent-') && name.endsWith('.jsonl') && name !== file)
        .map((name) => ({ name, at: written(name) }))
        .sort((a, b) => b.at - a.at)
        .slice(0, OTHER_AGENTS_MAX);
      return [openIn(leadTranscriptPath, false), ...names.map(({ name }) => openIn(path.join(dir, name), true))]
        .flatMap((found) => found?.open ?? []);
    },
  };
}

/**
 * Claude Code's shell tools. Their input is `{ command, description }` and
 * their permission dialog is titled "<Tool> command". On Windows Claude often
 * picks its PowerShell tool over Bash (#1936). Listed by name: another tool's
 * `command` field is not what its dialog shows.
 */
const SHELL_TOOLS: ReadonlySet<string> = new Set(['Bash', 'PowerShell']);

/**
 * The text a tool's permission dialog shows as "the command": a shell tool's
 * `command`, WebSearch's `query` (by name: another tool's `query`, such as
 * ToolSearch's, is not a dialog's), otherwise the path / url / pattern the
 * call acts on.
 */
export function commandOfToolInput(name: string, input: Record<string, unknown>): string | undefined {
  const fields = SHELL_TOOLS.has(name)
    ? ['command']
    : name === 'WebSearch' ? ['query'] : ['file_path', 'notebook_path', 'path', 'url', 'pattern'];
  for (const field of fields) {
    const value = input[field];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return undefined;
}
