// The calls Claude's subagents wait for, read from their own transcripts.
//
// A subagent's permission dialog is drawn on the lead's pane, but its call is
// not in the lead's transcript: Claude Code writes it next to that one, in
// `<transcript without .jsonl>/subagents/agent-<id>.jsonl`, where <id> is the
// `agent_id` the subagent's hooks carry (measured on 2.1.358: the call is there
// within a second of its PermissionRequest, not yet when that hook runs).
//
// Only a transcript's LAST assistant message can hold a call that waits: the
// next one is not asked for before each call of the one before has its result.
// So a file is read back from its end to where that message starts, and one
// whose message start was not reached says nothing at all.

import fs from 'node:fs';
import path from 'node:path';
import { contentBlocks, isObject, type PendingToolUse } from './pendingToolUse';

/** What a Claude session's transcripts say about one of its subagents. */
export interface AgentToolUses {
  /** That subagent's own waiting calls, all of them. */
  own: PendingToolUse[];
  /** The waiting calls of the lead and of every other subagent; null when one of them could not be read. */
  others: () => PendingToolUse[] | null;
}

/** How much of a transcript's end is read: more only while its last message starts before it. */
const TAIL_BYTES = [64 * 1024, 1024 * 1024, 16 * 1024 * 1024];
/** More subagents than this are not read at once, and then nobody is known to be the only one. */
const AGENTS_MAX = 500;

/** The calls of a transcript's last assistant message without a result, oldest first; null when that is not certain. */
export function waitingToolUses(transcriptPath: string, subagent: boolean): PendingToolUse[] | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(transcriptPath, 'r');
    const size = fs.fstatSync(fd).size;
    for (const bytes of TAIL_BYTES) {
      const start = Math.max(0, size - bytes);
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      const lines = buf.toString('utf8').split('\n');
      // A read that starts mid-file starts mid-line.
      if (start > 0) lines.shift();
      const found = lastMessageCalls(lines, subagent, start === 0);
      if (found || start === 0) return found;
    }
    return null;
  } catch {
    // Not there, or a line that is being written.
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* already gone */ }
    }
  }
}

/** `whole`: the lines are the whole file. Throws on a line that is no JSON. */
function lastMessageCalls(lines: readonly string[], subagent: boolean, whole: boolean): PendingToolUse[] | null {
  const calls: PendingToolUse[] = [];
  const answered = new Set<unknown>();
  let message: unknown;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i]!.trim()) continue;
    const entry: unknown = JSON.parse(lines[i]!);
    // Older versions wrote a subagent's entries, marked so, into the lead's transcript.
    if (!isObject(entry) || (entry['isSidechain'] === true) !== subagent) continue;
    if (entry['type'] === 'user') {
      for (const block of contentBlocks(entry)) if (block['type'] === 'tool_result') answered.add(block['tool_use_id']);
    } else if (entry['type'] === 'assistant') {
      const id = isObject(entry['message']) ? entry['message']['id'] : undefined;
      if (message !== undefined && id !== message) return calls;
      message = id;
      for (const block of contentBlocks(entry).reverse()) {
        const { id: callId, name, input } = block;
        if (block['type'] !== 'tool_use' || typeof callId !== 'string' || typeof name !== 'string' || answered.has(callId)) continue;
        calls.unshift({ id: callId, name, input: isObject(input) ? input : {} });
      }
    }
  }
  return whole ? calls : null;
}

/**
 * The waiting calls of the subagent `agentId` of the session this lead
 * transcript is of. Null when it has no transcript there, or one that does not
 * say for certain.
 */
export function readAgentToolUses(leadTranscriptPath: string, agentId: string): AgentToolUses | null {
  if (!/^[\w-]{1,128}$/.test(agentId) || !leadTranscriptPath.endsWith('.jsonl')) return null;
  const dir = path.join(leadTranscriptPath.slice(0, -'.jsonl'.length), 'subagents');
  let files: string[];
  try {
    files = (fs.readdirSync(dir, { recursive: true }) as string[])
      .filter((file) => /^agent-.*\.jsonl$/.test(path.basename(file)))
      .map((file) => path.join(dir, file));
  } catch {
    return null;
  }
  const mine = files.filter((file) => path.basename(file) === `agent-${agentId}.jsonl`);
  const own = mine.length === 1 ? waitingToolUses(mine[0]!, true) : null;
  if (!own) return null;
  return {
    own,
    others: () => {
      if (files.length > AGENTS_MAX) return null;
      const all = [waitingToolUses(leadTranscriptPath, false), ...files.filter((file) => file !== mine[0]).map((file) => waitingToolUses(file, true))];
      return all.every((calls) => calls !== null) ? all.flat() as PendingToolUse[] : null;
    },
  };
}
