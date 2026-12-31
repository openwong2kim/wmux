// A long approval is bounded before it is stamped: every fold of the bounded
// event must reach what a fold of the whole one does.
import { describe, expect, it } from 'vitest';
import { applyHarnessEvent } from '../../../../shared/chatv2/apply';
import type { HarnessEvent } from '../../../../shared/chatv2/harnessEvents';
import { CHATV2_APPROVAL_REQUEST_BYTES, CHATV2_APPROVAL_REQUEST_MAX_BYTES, CHATV2_MAX_EVENT_BYTES, utf8Bytes } from '../../../../shared/chatv2/limits';
import { newChatSession } from '../../../../shared/chatv2/session';
import { approvalRequest, readableJson } from '../approvalRequest';
import { boundEvent } from '../eventBatcher';

describe('boundEvent on an approval', () => {
  const asks = (text: string): HarnessEvent =>
    ({ type: 'approval.requested', requestId: 'r1', title: 'mcp__ops__run', request: approvalRequest({ tool: 'mcp__ops__run', text, incomplete: [] }, { requestId: 'r1' }) });
  const fold = (event: HarnessEvent, uncapped = false) =>
    applyHarnessEvent(newChatSession({ id: 'c1', harness: 'claude', cwd: '/repo' }), { seq: 1, at: 1_000, event }, { uncapped }).blocks[0]!;

  it('keeps it inside one event, and folds to the same card as the whole event', () => {
    for (const text of ['ls', 'a'.repeat(CHATV2_APPROVAL_REQUEST_BYTES), 'a'.repeat(CHATV2_APPROVAL_REQUEST_BYTES + 1), '\u00e9\n'.repeat(80_000)]) {
      const bounded = boundEvent(asks(text));
      expect(bounded).toHaveLength(1);
      expect(utf8Bytes(JSON.stringify(bounded[0]))).toBeLessThan(CHATV2_MAX_EVENT_BYTES);
      expect(fold(bounded[0]!)).toEqual(fold(asks(text)));
      expect(fold(bounded[0]!).overflow?.request).toBe(utf8Bytes(text) > CHATV2_APPROVAL_REQUEST_BYTES ? true : undefined);
      // The uncapped fold, which bodies reads, gets the whole event.
      expect(fold(asks(text), true)).toMatchObject({ approval: { request: { text } } });
    }
  });

  it('gives another digest to another text, flag, request, revision or driver, and the same one to the same', () => {
    const base = { tool: 'Bash', text: 'ls', incomplete: [] };
    const card = { requestId: '3', revision: '1', driver: 'a' };
    const digests = [
      approvalRequest(base, card), approvalRequest(base, { ...card, requestId: '4' }), approvalRequest(base, { ...card, revision: '2' }),
      approvalRequest(base, { ...card, driver: 'b' }), approvalRequest({ ...base, text: 'ls ' }, card), approvalRequest({ ...base, tool: 'Shell' }, card),
      approvalRequest({ ...base, unsandboxed: true }, card), approvalRequest({ ...base, incomplete: ['missing'] }, card),
    ].map((request) => request.digest);
    expect(new Set(digests).size).toBe(digests.length);
    expect(approvalRequest(base, { ...card }).digest).toBe(digests[0]);
  });
});

describe('readableJson', () => {
  it('indents, unless depth would make that many times as long', () => {
    const plain = { path: '/w/a.txt', edits: [{ old: 'a', new: 'b' }, { old: 'c', new: 'd' }], n: 3, none: {}, list: [] };
    expect(readableJson(plain)).toBe(JSON.stringify(plain, null, 2));
    const wide = { items: Array.from({ length: 2_000 }, (_, i) => ({ id: i, name: `item ${i}` })) };
    expect(readableJson(wide)).toBe(JSON.stringify(wide, null, 2));
    let deep: unknown = Array.from({ length: 1_000 }, () => 1);
    for (let i = 0; i < 1_000; i++) deep = [deep];
    expect(readableJson(deep)).toBe(JSON.stringify(deep));
  });

  it('is never longer than four times the compact form, past the first 4 KiB', () => {
    for (let depth = 1; depth < 400; depth += 13) {
      let value: unknown = Array.from({ length: 50 }, (_, i) => ({ i }));
      for (let i = 0; i < depth; i++) value = { a: value };
      expect(readableJson(value).length).toBeLessThanOrEqual(Math.max(4_096, 4 * JSON.stringify(value).length));
    }
  });

  it('is compact where only the compact form is short enough to be shown', () => {
    const rows = { rows: Array.from({ length: 100_000 }, (_, i) => [i, 1]) };
    expect(JSON.stringify(rows, null, 2).length).toBeGreaterThan(CHATV2_APPROVAL_REQUEST_MAX_BYTES);
    expect(readableJson(rows)).toBe(JSON.stringify(rows));
    const long = { a: 'a'.repeat(CHATV2_APPROVAL_REQUEST_MAX_BYTES) };
    expect(readableJson(long)).toBe(JSON.stringify(long));
  });
});
