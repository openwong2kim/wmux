import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('electron', () => {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  return { __handlers: handlers, ipcMain: { removeHandler: (name: string) => handlers.delete(name),
    handle: (name: string, fn: (...args: any[]) => unknown) => handlers.set(name, fn) } };
});
import * as electron from 'electron';
import { registerAnsweredApprovalHandlers, toAnsweredApprovalView } from '../answeredApproval.handler';
import { IPC } from '../../../../shared/constants';
import type { DaemonClient } from '../../../DaemonClient';
import type { ApprovalRequest } from '../../../../daemon/approvals/types';

const handlers = (electron as unknown as { __handlers: Map<string, (...args: any[]) => unknown> }).__handlers;
let cleanup: (() => void) | undefined;
afterEach(() => { cleanup?.(); cleanup = undefined; });

const base = { sessionId: 'pty-a', agent: 'claude', kind: 'terminal_prompt' as const, toolName: 'Bash', summary: 'npm test', createdAt: 1 };
const desk: ApprovalRequest = {
  ...base, id: 'desk', state: 'expired', resolvedAt: 9, settledBy: 'desk', selectedChoiceKey: '2',
  choiceLabel: 'Yes, and don’t ask again for: npm test', choiceScope: 'rule', savedRule: 'Bash(npm test)',
};
const deskOnly: ApprovalRequest = { ...base, id: 'desk-only', state: 'expired', resolvedAt: 8, settledBy: 'desk' };
const phone: ApprovalRequest = {
  ...base, id: 'phone', state: 'resolved', resolvedAt: 7, pressedAt: 6, decision: 'approve', resolvedBy: 'device Phone (d1)',
};
const lapsed: ApprovalRequest = { ...base, id: 'lapsed', state: 'expired', resolvedAt: 5 };
const superseded: ApprovalRequest = { ...base, id: 'superseded', state: 'superseded', resolvedAt: 4, settledBy: 'desk' };
const question: ApprovalRequest = { ...base, id: 'question', kind: 'awaiting_input', state: 'resolved', resolvedAt: 3, decision: 'approve' };

function fixture(recentlyResolved: ApprovalRequest[]) {
  const rpc = vi.fn(async (method: string) => (method === 'daemon.approvals.list' ? { pending: [], recentlyResolved } : null));
  const client = Object.assign(new EventEmitter(), { isConnected: true, rpc });
  const wc = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false, send: vi.fn() });
  const window = { webContents: wc, isDestroyed: () => false } as unknown as Electron.BrowserWindow;
  cleanup = registerAnsweredApprovalHandlers(() => window, client as unknown as DaemonClient);
  const event = { sender: wc, senderFrame: wc.mainFrame };
  return { client, wc, call: () => handlers.get(IPC.ANSWERED_APPROVALS_LIST)!(event) };
}

describe('Fleet Answered group bridge', () => {
  it('lists only dialogs someone answered (in the pane or remotely), newest first, as the daemon recorded them', async () => {
    const { call } = fixture([desk, deskOnly, phone, lapsed, superseded, question]);
    expect(await call()).toEqual([
      {
        id: 'desk', sessionId: 'pty-a', agent: 'claude', toolName: 'Bash', summary: 'npm test', answeredAt: 9, where: 'desk',
        choiceLabel: 'Yes, and don’t ask again for: npm test', choiceScope: 'rule', savedRule: 'Bash(npm test)',
      },
      { id: 'desk-only', sessionId: 'pty-a', agent: 'claude', toolName: 'Bash', summary: 'npm test', answeredAt: 8, where: 'desk' },
      {
        id: 'phone', sessionId: 'pty-a', agent: 'claude', toolName: 'Bash', summary: 'npm test', answeredAt: 7, where: 'remote',
        decision: 'approve', resolvedBy: 'device Phone (d1)',
      },
    ]);
  });

  it('a rule only with scope rule; an unknown scope is dropped', () => {
    expect(toAnsweredApprovalView({ ...desk, choiceScope: 'once' })).not.toHaveProperty('savedRule');
    expect(toAnsweredApprovalView({ ...desk, choiceScope: 'forever' as never })).not.toHaveProperty('choiceScope');
  });

  it('nudges the window on a daemon approval change', () => {
    const { client, wc } = fixture([]);
    wc.send.mockClear();
    client.emit('approvals:changed');
    expect(wc.send).toHaveBeenCalledWith(IPC.ANSWERED_APPROVALS_CHANGED);
  });
});
