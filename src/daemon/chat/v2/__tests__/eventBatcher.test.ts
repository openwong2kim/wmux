// A long approval is bounded before it is stamped: every fold of the bounded
// event must reach what a fold of the whole one does.
import { describe, expect, it } from 'vitest';
import { applyHarnessEvent } from '../../../../shared/chatv2/apply';
import type { HarnessEvent } from '../../../../shared/chatv2/harnessEvents';
import { CHATV2_APPROVAL_REQUEST_BYTES, CHATV2_MAX_EVENT_BYTES, utf8Bytes } from '../../../../shared/chatv2/limits';
import { newChatSession } from '../../../../shared/chatv2/session';
import { approvalRequest } from '../approvalRequest';
import { boundEvent } from '../eventBatcher';

describe('boundEvent on an approval', () => {
  const asks = (text: string): HarnessEvent =>
    ({ type: 'approval.requested', requestId: 'r1', title: 'mcp__ops__run', request: approvalRequest({ tool: 'mcp__ops__run', text, incomplete: [] }) });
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

  it('gives another digest to another text, flag or revision, and the same one to the same', () => {
    const base = { tool: 'Bash', text: 'ls', incomplete: [] };
    const digests = [
      approvalRequest(base), approvalRequest(base, '1'), approvalRequest(base, '2'), approvalRequest({ ...base, text: 'ls ' }),
      approvalRequest({ ...base, tool: 'Shell' }), approvalRequest({ ...base, unsandboxed: true }), approvalRequest({ ...base, incomplete: ['missing'] }),
    ].map((request) => request.digest);
    expect(new Set(digests).size).toBe(digests.length);
    expect(approvalRequest(base, '1').digest).toBe(digests[1]);
  });
});
