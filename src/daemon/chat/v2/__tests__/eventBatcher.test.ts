// A long approval is bounded before it is stamped: every fold of the bounded
// event must reach what a fold of the whole one does.
import { describe, expect, it } from 'vitest';
import { applyHarnessEvent } from '../../../../shared/chatv2/apply';
import type { HarnessEvent } from '../../../../shared/chatv2/harnessEvents';
import { CHATV2_APPROVAL_REQUEST_BYTES, CHATV2_APPROVAL_REQUEST_MAX_LINES, CHATV2_APPROVAL_REQUEST_MAX_BYTES, CHATV2_MAX_EVENT_BYTES, utf8Bytes } from '../../../../shared/chatv2/limits';
import { newChatSession } from '../../../../shared/chatv2/session';
import { ApprovalUnshown, approvalRequest, readableJson, withLinks } from '../approvalRequest';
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

  it('leaves a long command out of the preview instead of shortening it, and keeps a short one', () => {
    const command = `echo ${'a'.repeat(200 * 1024)}`;
    const tool = (over: string, more: Record<string, unknown>): HarnessEvent => ({
      type: 'tool.updated', callId: 't1', title: over, kind: 'execute', status: 'pending', detail: `Bash: ${over}`, preview: { kind: 'shell', title: over, command: over, ...more } });
    const request = approvalRequest({ tool: 'Bash', text: command, incomplete: [] }, { requestId: 'r1' });
    for (const event of [tool(command, {}), { type: 'approval.requested', requestId: 'r1', title: command, kind: 'execute', preview: { kind: 'shell', title: command, command }, request } satisfies HarnessEvent]) {
      const [bounded] = boundEvent(event);
      expect(utf8Bytes(JSON.stringify(bounded))).toBeLessThan(CHATV2_MAX_EVENT_BYTES);
      expect((bounded as { preview?: object }).preview).not.toHaveProperty('command');
    }
    // The fold does not take the shorter command an earlier event of the call carried.
    const both = [tool('echo a', {}), { type: 'approval.requested', requestId: 'r1', callId: 't1', title: command, kind: 'execute', preview: { kind: 'shell', command }, request } satisfies HarnessEvent]
      .flatMap((event) => boundEvent(event));
    const session = both.reduce((s, event, i) => applyHarnessEvent(s, { seq: i + 1, at: 1_000, event }), newChatSession({ id: 'c1', harness: 'claude', cwd: '/repo' }));
    expect(session.blocks[0]!.tool!.preview).toMatchObject({ commandOmitted: true });
    expect(session.blocks[0]!.tool!.preview!.command).toBeUndefined();
    expect(boundEvent(tool('ls', { output: 'x'.repeat(CHATV2_MAX_EVENT_BYTES) }))[0]).toMatchObject({ preview: { command: 'ls' } });
    // It goes only when the event does not fit with it: a long output does not cost a call its command.
    const some = `echo ${'a'.repeat(8 * 1024)}`;
    const [kept] = boundEvent(tool(some, { output: 'x'.repeat(CHATV2_MAX_EVENT_BYTES) }));
    expect((kept as { preview?: { command?: string } }).preview?.command === some).toBe(true);
  });

  it('gives another digest to another text, flag, request, revision or driver, and the same one to the same', () => {
    const base = { tool: 'Bash', text: 'ls', incomplete: [] };
    const card = { requestId: '3', revision: '1', driver: 'a' };
    const digests = [
      approvalRequest(base, card), approvalRequest(base, { ...card, requestId: '4' }), approvalRequest(base, { ...card, revision: '2' }),
      approvalRequest(base, { ...card, driver: 'b' }), approvalRequest({ ...base, text: 'ls ' }, card), approvalRequest({ ...base, tool: 'Shell' }, card),
      approvalRequest({ ...base, unsandboxed: true }, card), approvalRequest({ ...base, incomplete: ['missing'] }, card),
      approvalRequest({ ...base, text: 'ls\ntimeout: 1' }, card), approvalRequest({ ...base, text: 'ls\ntimeout: 1', command: 'ls' }, card),
    ].map((request) => request.digest);
    expect(new Set(digests).size).toBe(digests.length);
    expect(approvalRequest(base, { ...card }).digest).toBe(digests[0]);
  });

  it('covers the files that links lead to', () => {
    const plain = approvalRequest({ tool: 'Write', text: '/w/a.md', incomplete: [] }, { requestId: '3' });
    const led = (leadsTo: string) => withLinks(plain, [{ path: '/w/a.md', leadsTo }]);
    expect(led('/w/b.md')).toEqual({ ...plain, links: [{ path: '/w/a.md', leadsTo: '/w/b.md' }], digest: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(new Set([plain, led('/w/b.md'), led('/w/c.md')].map((request) => request.digest)).size).toBe(3);
    expect(withLinks(plain, [])).toBe(plain);
  });

  it('says when where the files lead was not known in time', () => {
    const plain = approvalRequest({ tool: 'Write', text: '/w/a.md', incomplete: [] }, { requestId: '3' });
    const late = withLinks(plain, [], true);
    expect(late).toEqual({ ...plain, complete: false, incomplete: ['links-unchecked'], digest: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(late.digest).not.toBe(plain.digest);
  });

  it('cuts very many links, says so, and keeps the files that run by themselves', () => {
    const plain = approvalRequest({ tool: 'Edit', text: 'Edit /w/0', incomplete: ['unknown-field'] }, { requestId: '3' });
    const links = Array.from({ length: 1_000 }, (_, i) => ({ path: `/w/${i}`, leadsTo: `/srv/${i}` }));
    const last = { path: '/w/last', leadsTo: '/srv/.git/hooks/pre-commit' };
    const cut = withLinks(plain, [...links, last]);
    expect(cut).toMatchObject({ complete: false, incomplete: ['unknown-field', 'missing'] });
    expect(cut.links?.slice(0, 2)).toEqual([last, links[0]]);
    expect(utf8Bytes(JSON.stringify(cut.links))).toBeLessThan(CHATV2_APPROVAL_REQUEST_BYTES + 1_000);
    // The digest is of all of them.
    expect(withLinks(plain, [...links, { ...last, path: '/w/other' }]).digest).not.toBe(cut.digest);
    expect(withLinks(plain, [...links.slice(0, -1), { path: '/w/999', leadsTo: '/srv/x' }, last]).digest).not.toBe(cut.digest);
  });
});

describe('a request too long to show', () => {
  it('is declined by its size and by its lines, those inside a JSON string too', () => {
    const card = { requestId: '1' };
    const asked = (text: string) => () => approvalRequest({ tool: 'Bash', text, incomplete: [] }, card);
    expect(asked('a\n'.repeat(CHATV2_APPROVAL_REQUEST_MAX_LINES))).not.toThrow();
    expect(asked('a\n'.repeat(CHATV2_APPROVAL_REQUEST_MAX_LINES + 1))).toThrow(ApprovalUnshown);
    expect(asked(JSON.stringify({ content: '\n'.repeat(CHATV2_APPROVAL_REQUEST_MAX_LINES + 1) }))).toThrow(ApprovalUnshown);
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
