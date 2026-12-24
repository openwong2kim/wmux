// What a Codex turn said last, for its run history entry (the Inbox's Catch
// up quotes it). The Codex bridges forward metadata only, so the text is read
// from the thread's own rollout, once checkNativeTranscriptPath accepts it.
//
//   - The turn is matched by id. The text is taken only when the rollout
//     records THAT turn's completion, from the records between the turn
//     boundary before it and the completion. An older turn, an aborted one, a
//     sub-agent's thread and a reasoning item are never quoted.
//   - The Stop hook runs before Codex records the completion, so the read
//     waits for it, a few seconds at most, then gives up without a word.
//   - Reads are asynchronous and bounded: the rollout's last TAIL_BYTES once,
//     then only what was appended, up to MAX_READ_BYTES in all (plus its first line).

import fs from 'node:fs';
import path from 'node:path';
import type { ResumeBinding } from '../../shared/agentResume';
import type { AgentSlug } from '../../shared/agentIdentity';
import type { AgentSignal } from '../../shared/hooks/signal-types';
import { openResolvedFile } from '../web/openResolvedFile';
import { parseCodexTurnRecord } from './parseCodexEntry';
import { checkNativeTranscriptPath, codexSessionRoot } from './providers';
import { TAIL_BYTES } from './readTail';

/** How long the turn's completion may take to reach the rollout after its Stop. */
export const TURN_TEXT_WAIT_MS = 5_000;
const TURN_TEXT_POLL_MS = 250;
/** Most bytes read for one turn. A rollout growing faster than this gives up. */
export const MAX_READ_BYTES = 4 * TAIL_BYTES;

/**
 * Reads rollout lines in order until turn `turnId` ends. `done` once it has:
 * `text` is then its last assistant text, absent when it had none or was
 * aborted.
 */
export class CodexTurnTextScan {
  done = false;
  text: string | undefined;
  private started = false;

  constructor(private readonly turnId: string, private readonly threadId: string) {}

  line(line: string): void {
    if (this.done) return;
    const record = parseCodexTurnRecord(line);
    if (!record) return;
    if (record.kind === 'text') {
      // A record without a turn id (older CLIs) belongs to the turn it stands in.
      if (record.turnId !== undefined && record.turnId !== this.turnId) return;
      if (record.threadId !== undefined && record.threadId !== this.threadId) return;
      if (record.text.trim()) this.text = record.text;
      return;
    }
    const own = record.turnId === this.turnId;
    if (record.kind === 'completed' && own) { this.done = true; return; }
    // Any other boundary: what came before it is not this turn's.
    this.text = undefined;
    // Aborted, or replaced by another turn without ever completing.
    if ((record.kind === 'aborted' && own) || (this.started && record.kind === 'started' && !own)) this.done = true;
    if (record.kind === 'started' && own) this.started = true;
  }
}

export interface CodexTurnTextOptions {
  env?: Record<string, string>;
  /** The pane's current binding, asked again on each try: a fresh thread's rollout may be bound only after its Stop. */
  binding?: () => ResumeBinding | undefined;
  waitMs?: number;
  pollMs?: number;
}

/** The turn a Codex Stop names: `turn-id` from the notify bridge, `turn_id` from the hooks bridge. */
export function turnIdOf(signal: Pick<AgentSignal, 'payload'>): string | undefined {
  const id = signal.payload?.['turn-id'] ?? signal.payload?.['turn_id'];
  return typeof id === 'string' && id ? id : undefined;
}

/** Longest first line read, the Codex bridge's own bound for it. It carries the base instructions (~22KB, more with large custom ones). */
const SESSION_META_MAX_BYTES = 1024 * 1024;

/**
 * Whether the rollout is a top-level thread's: a bridge that could not read a
 * sub-agent's rollout yet sends that thread's Stop as the pane's. Undefined
 * while the first line is not fully written; false when it cannot be read.
 */
async function isTopLevelRollout(handle: fs.promises.FileHandle): Promise<boolean | undefined> {
  let head = Buffer.alloc(0);
  let nl = -1;
  while (nl === -1) {
    if (head.length >= SESSION_META_MAX_BYTES) return false;
    const chunk = Buffer.alloc(128 * 1024);
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, head.length);
    if (bytesRead === 0) return undefined;
    head = Buffer.concat([head, chunk.subarray(0, bytesRead)]);
    nl = head.indexOf(0x0a);
  }
  const { type, payload } = JSON.parse(head.toString('utf8', 0, nl)) as { type?: unknown; payload?: { source?: { subagent?: unknown }; thread_source?: unknown } };
  return type === 'session_meta' && !payload?.source?.subagent && payload?.thread_source !== 'subagent';
}

/** The checked rollout of the Stop's own thread, open for reading; null while there is none. */
async function openRollout(signal: AgentSignal, opts: CodexTurnTextOptions): Promise<{ handle: fs.promises.FileHandle; threadId: string } | null> {
  const bound = opts.binding?.();
  const own = bound?.agent === signal.agent && (!signal.agentSessionId || bound.sessionId === signal.agentSessionId) ? bound : undefined;
  const claimed = signal.payload?.['transcript_path'];
  const threadId = signal.agentSessionId ?? own?.sessionId;
  const file = own?.transcriptPath ?? (typeof claimed === 'string' ? claimed : undefined);
  if (!threadId || !file) return null;
  // The native realpath spells a path as the disk does (long names, letter
  // case), which openResolvedFile needs. The check compares with the account's
  // home as it is typed, so it gets that home in the same spelling: an 8.3
  // name or another letter case in CODEX_HOME would refuse the pane's own file.
  let real: string;
  let home: string;
  try {
    real = await fs.promises.realpath(file);
    home = await fs.promises.realpath(path.dirname(codexSessionRoot(opts.env)));
  } catch { return null; }
  if (!checkNativeTranscriptPath('codex', real, threadId, { ...opts.env, CODEX_HOME: home }).ok) return null;
  const handle = await openResolvedFile(real);
  return handle && { handle, threadId };
}

/**
 * The last assistant text of the turn a Codex `agent.stop` reports, or
 * undefined: no turn id, no rollout, no completion within the wait, no text.
 * Never throws.
 */
export async function codexTurnText(signal: AgentSignal, opts: CodexTurnTextOptions = {}): Promise<string | undefined> {
  const turnId = turnIdOf(signal);
  if (!turnId) return undefined;
  const deadline = Date.now() + (opts.waitMs ?? TURN_TEXT_WAIT_MS);
  let rollout: Awaited<ReturnType<typeof openRollout>> = null;
  let scan: CodexTurnTextScan | undefined;
  /** Next byte to read; the unfinished line read so far. */
  let at = 0;
  let rest = Buffer.alloc(0);
  let skipHead = false;
  let budget = MAX_READ_BYTES;
  try {
    for (;;) {
      if (!scan) {
        rollout ??= await openRollout(signal, opts);
        const topLevel = rollout ? await isTopLevelRollout(rollout.handle) : undefined;
        if (topLevel === false) return undefined;
        if (rollout && topLevel) {
          scan = new CodexTurnTextScan(turnId, rollout.threadId);
          // One byte early, so a window that starts on a line keeps that line.
          at = Math.max(0, (await rollout.handle.stat()).size - TAIL_BYTES - 1);
          skipHead = at > 0;
        }
      }
      while (rollout && scan) {
        const chunk = Buffer.alloc(Math.min(TAIL_BYTES + 1, budget));
        const { bytesRead } = await rollout.handle.read(chunk, 0, chunk.length, at);
        if (bytesRead === 0) break;
        at += bytesRead;
        budget -= bytesRead;
        rest = Buffer.concat([rest, chunk.subarray(0, bytesRead)]);
        let from = 0;
        for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a, from)) {
          if (skipHead) skipHead = false;
          else scan.line(rest.toString('utf8', from, nl));
          from = nl + 1;
          if (scan.done) return scan.text;
        }
        rest = rest.subarray(from);
        if (budget <= 0) return undefined;
      }
      if (Date.now() >= deadline) return undefined;
      await new Promise<void>((resolve) => { setTimeout(resolve, opts.pollMs ?? TURN_TEXT_POLL_MS).unref?.(); });
    }
  } catch {
    return undefined;
  } finally {
    await rollout?.handle.close().catch(() => { /* already closed */ });
  }
}

/** Agents whose Stop carries no text, and how the turn's last words are read instead. */
export const TURN_TEXT_READERS: Partial<Record<AgentSlug, typeof codexTurnText>> = { codex: codexTurnText };
