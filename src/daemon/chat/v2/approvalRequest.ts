// What an approval asks, whole, as its event and its decision carry it
// (`ApprovalRequest` in shared/chatv2/session.ts). A driver writes the text
// from the input the agent sent, never from the agent's own words about it
// (`description`, `reason`); this file adds what names that text.
import { createHash } from 'node:crypto';
import { CHATV2_APPROVAL_REQUEST_BYTES, CHATV2_APPROVAL_REQUEST_MAX_BYTES, CHATV2_APPROVAL_REQUEST_MAX_LINES, utf8Bytes } from '../../../shared/chatv2/limits';
import type { ApprovalIncomplete, ApprovalRequest } from '../../../shared/chatv2/session';
import { isSelfRunningPath } from '../../../shared/selfRunningPaths';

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

/** Whether a card can show `text` to its end: not too long, and not too many lines. */
export function canBeShown(text: string): boolean {
  return utf8Bytes(text) <= CHATV2_APPROVAL_REQUEST_MAX_BYTES && (text.match(/\n|\\n/g)?.length ?? 0) <= CHATV2_APPROVAL_REQUEST_MAX_LINES;
}

/** `error` as the end of a status line. */
export function unshownReason(error: unknown): string {
  return error instanceof ApprovalUnshown ? error.message : 'it could not be written out';
}

/** The same for the agent, where its protocol takes a message with the refusal. */
export function unshownMessage(error: unknown): string {
  return error instanceof ApprovalUnshown
    ? 'The request was too long to show to the user; split it into smaller calls.'
    : 'The request could not be shown to the user; send a simpler input.';
}

/**
 * `card`: what makes this card its own, beside its text: the request id, the
 * card's revision, and the driver process where ids and revisions start again
 * with each. Throws ApprovalUnshown when the text is too long to be read.
 */
export function approvalRequest(written: ApprovalText, card: { requestId: string; revision?: string; driver?: string }): ApprovalRequest {
  const { tool, text } = written;
  const bytes = utf8Bytes(text);
  if (!canBeShown(text)) throw new ApprovalUnshown('it is too long to show');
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
 * `request` with the links its files lead through, which its digest covers as
 * well. They go out with every block, so very many are cut, files that run by
 * themselves last, and the request says that a part is missing. `late`: where some lead is
 * not known, and it says that.
 */
export function withLinks(request: ApprovalRequest, links: NonNullable<ApprovalRequest['links']>, late = false): ApprovalRequest {
  if (!links.length && !late) return request;
  const ranked = [...links.filter((link) => isSelfRunningPath(link.leadsTo)), ...links.filter((link) => !isSelfRunningPath(link.leadsTo))];
  let bytes = 0;
  const kept = ranked.filter((link) => (bytes += utf8Bytes(JSON.stringify(link))) <= CHATV2_APPROVAL_REQUEST_BYTES);
  const cut = kept.length < links.length;
  const why: ApprovalIncomplete[] = [...(cut ? ['missing' as const] : []), ...(late ? ['links-unchecked' as const] : [])];
  return {
    ...request,
    ...(links.length ? { links: cut ? kept : links } : {}),
    ...(why.length ? { complete: false, incomplete: [...new Set([...(request.incomplete ?? []), ...why])] } : {}),
    digest: createHash('sha256').update(JSON.stringify([request.digest, links, late])).digest('hex'),
  };
}

/** Stands for a value that could not be written out. */
export const UNWRITTEN = '(cannot be shown)';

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
    return `${label}: ${UNWRITTEN}`;
  }
}

/** Indented up to this many times the compact form, and always up to the second bound. */
const INDENT_GROWTH = 4;
const INDENT_FREE_BYTES = 4 * 1024;

/** `value` as JSON to read: indented, or compact where the indented form would be many times as long or too long to be shown. */
export function readableJson(value: unknown): string {
  const compact = JSON.stringify(value);
  let bytes = utf8Bytes(compact);
  const most = Math.min(Math.max(bytes * INDENT_GROWTH, INDENT_FREE_BYTES), CHATV2_APPROVAL_REQUEST_MAX_BYTES);
  if (bytes > most) return compact;
  // Counted before it is built: each entry starts a line as deep as it sits, and each container ends on one.
  const stack: Array<[unknown, number]> = [[value, 0]];
  for (let next = stack.pop(); next; next = stack.pop()) {
    const [at, depth] = next;
    if (typeof at !== 'object' || at === null) continue;
    const entries = Array.isArray(at) ? at : Object.values(at);
    if (entries.length) bytes += entries.length * (2 * depth + (Array.isArray(at) ? 3 : 4)) + 2 * depth + 1;
    if (bytes > most) return compact;
    for (const entry of entries) stack.push([entry, depth + 1]);
  }
  return JSON.stringify(value, null, 2);
}
