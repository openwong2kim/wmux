// What an approval asks, whole, as its event and its decision carry it
// (`ApprovalRequest` in shared/chatv2/session.ts). A driver writes the text
// from the input the agent sent, never from the agent's own words about it
// (`description`, `reason`); this file adds what names that text.
import { createHash } from 'node:crypto';
import { utf8Bytes } from '../../../shared/chatv2/limits';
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

/** `revision`: the card's own (`ChatV2DriverDecision.revision`), so the same text raised again has another digest. */
export function approvalRequest(written: ApprovalText, revision?: string): ApprovalRequest {
  const { tool, text } = written;
  const incomplete = [...new Set(written.incomplete)];
  const flags = {
    complete: incomplete.length === 0,
    ...(incomplete.length ? { incomplete } : {}),
    ...(written.unsandboxed ? { unsandboxed: true as const } : {}),
    ...(written.command && written.command !== text ? { commandChars: written.command.length } : {}),
  };
  const digest = createHash('sha256').update(JSON.stringify([tool, text, flags, revision ?? null])).digest('hex');
  return { tool, text, ...flags, bytes: utf8Bytes(text), digest };
}

/** An input field on one line of its own. */
export function fieldLine(name: string, value: unknown): string {
  return `${/^[\w.-]+$/.test(name) ? name : JSON.stringify(name)}: ${JSON.stringify(value)}`;
}
