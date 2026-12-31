// What an approval asks, whole, as its event and its decision carry it
// (`ApprovalRequest` in shared/chatv2/session.ts). A driver writes the text
// from the input the agent sent, never from the agent's own words about it
// (`description`, `reason`); this file adds what names that text.
import { createHash } from 'node:crypto';
import { CHATV2_APPROVAL_REQUEST_MAX_BYTES, utf8Bytes } from '../../../shared/chatv2/limits';
import type { ApprovalIncomplete, ApprovalRequest } from '../../../shared/chatv2/session';

/** One request as a driver writes it out. `incomplete` empty: the text is all of it. */
export interface ApprovalText {
  tool: string;
  text: string;
  incomplete: ApprovalIncomplete[];
  unsandboxed?: boolean;
  /** The command `text` starts with, when other lines follow it. */
  command?: string;
}

/** Why a request was declined instead of shown, in the words of its status line. */
export class ApprovalUnshown extends Error {}

/** `error` as the end of a status line. */
export function unshownReason(error: unknown): string {
  return error instanceof ApprovalUnshown ? error.message : 'it could not be written out';
}

/**
 * `card`: what makes this card its own, beside its text: the request id, the
 * card's revision, and the driver process where ids and revisions start again
 * with each. Throws ApprovalUnshown when the text is too long to be read.
 */
export function approvalRequest(written: ApprovalText, card: { requestId: string; revision?: string; driver?: string }): ApprovalRequest {
  const { tool, text } = written;
  const bytes = utf8Bytes(text);
  if (bytes > CHATV2_APPROVAL_REQUEST_MAX_BYTES) throw new ApprovalUnshown('it is too long to show');
  const incomplete = [...new Set(written.incomplete)];
  const flags = {
    complete: incomplete.length === 0,
    ...(incomplete.length ? { incomplete } : {}),
    ...(written.unsandboxed ? { unsandboxed: true as const } : {}),
    ...(written.command && written.command !== text ? { commandChars: written.command.length } : {}),
  };
  const digest = createHash('sha256')
    .update(JSON.stringify([tool, text, flags, card.requestId, card.revision ?? null, card.driver ?? null])).digest('hex');
  return { tool, text, ...flags, bytes, digest };
}

/**
 * An input field on one line of its own. Throws on a value too deep to write;
 * given `incomplete`, a fixed marker stands for it there.
 */
export function fieldLine(name: string, value: unknown, incomplete?: ApprovalIncomplete[]): string {
  const label = /^[\w.-]+$/.test(name) ? name : JSON.stringify(name);
  try {
    return `${label}: ${JSON.stringify(value)}`;
  } catch (error) {
    if (!incomplete) throw error;
    incomplete.push('unknown-field');
    return `${label}: (cannot be shown)`;
  }
}

/** Indented up to this many times the compact form, and always up to the second bound. */
const INDENT_GROWTH = 4;
const INDENT_FREE_CHARS = 4 * 1024;

/** `value` as JSON to read: indented, or compact where depth would make the indented form many times as long. */
export function readableJson(value: unknown): string {
  const compact = JSON.stringify(value);
  const most = Math.max(compact.length * INDENT_GROWTH, INDENT_FREE_CHARS);
  // Counted before it is built: each entry starts a line as deep as it sits, and each container ends on one.
  let length = compact.length;
  const stack: Array<[unknown, number]> = [[value, 0]];
  for (let next = stack.pop(); next; next = stack.pop()) {
    const [at, depth] = next;
    if (typeof at !== 'object' || at === null) continue;
    const entries = Array.isArray(at) ? at : Object.values(at);
    if (entries.length) length += entries.length * (2 * depth + 4) + 2 * depth + 1;
    if (length > most) return compact;
    for (const entry of entries) stack.push([entry, depth + 1]);
  }
  return JSON.stringify(value, null, 2);
}
