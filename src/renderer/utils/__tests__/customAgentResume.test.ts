// @wmux-lane unit
import { describe, expect, it, vi } from 'vitest';
import { customAgentResumeLine, resumeCustomAgent, type CustomAgentResumeDeps } from '../customAgentResume';

// "Tern" is a made-up CLI the operator defined.
const tern = { name: 'Tern', command: 'tern', args: 'chat' };
const ext = { tern: { showInPickers: true as const, resume: { picker: '--resume' } } };

function deps(over: Partial<CustomAgentResumeDeps> = {}) {
  const order: string[] = [];
  const d: CustomAgentResumeDeps = {
    readAgents: vi.fn(async () => ({ agents: [tern], extensions: ext })),
    askApproval: vi.fn(async () => 'approved' as const),
    create: vi.fn(async () => { order.push('create'); return { id: 'pty-new', cwd: '/w' }; }),
    addTab: vi.fn(() => { order.push('addTab'); }),
    closeShell: vi.fn(() => { order.push('closeShell'); }),
    ...over,
  };
  return { d, order };
}

const offer = { stem: 'tern', workspaceId: 'ws-1', cwd: '/w' };

describe('resumeCustomAgent', () => {
  it('creates the picker line with its definition, then adds the tab, and only then closes the shell', async () => {
    const { d, order } = deps();
    expect(await resumeCustomAgent(offer, d)).toEqual({ ok: true, ptyId: 'pty-new' });
    expect(d.create).toHaveBeenCalledWith(expect.objectContaining({
      workspaceId: 'ws-1', cwd: '/w', initialCommand: 'tern chat --resume', customAgent: tern, customAgentResume: true,
    }));
    expect(order).toEqual(['create', 'addTab', 'closeShell']);
  });

  it('a refused, cancelled or failed create leaves the shell as it was', async () => {
    for (const over of [
      { create: vi.fn(async () => { throw new Error('PTY_CREATE: the line is not the session picker line allowed'); }) },
      { askApproval: vi.fn(async () => 'needs-approval' as const) },
      { askApproval: vi.fn(async () => { throw new Error('gone'); }) },
      { create: vi.fn(async () => ({ id: '' })) },
    ]) {
      const { d } = deps(over);
      const result = await resumeCustomAgent(offer, d);
      expect(result.ok).toBe(false);
      expect(d.addTab).not.toHaveBeenCalled();
      expect(d.closeShell).not.toHaveBeenCalled();
    }
  });

  it('offers nothing for a removed agent, one hidden from the pickers, or one with no picker', async () => {
    for (const read of [
      async () => ({ agents: [], extensions: ext }),
      async () => ({ agents: [tern], extensions: { tern: { resume: { picker: '--resume' } } } }),
      async () => ({ agents: [tern], extensions: { tern: { showInPickers: true as const } } }),
      async () => undefined,
    ]) {
      const { d } = deps({ readAgents: vi.fn(read) });
      expect(await resumeCustomAgent(offer, d)).toEqual({ ok: false, reason: 'unavailable' });
      expect(d.askApproval).not.toHaveBeenCalled();
      expect(d.create).not.toHaveBeenCalled();
    }
  });

  it('builds the line from the launch line and the picker flag', () => {
    expect(customAgentResumeLine(tern, ext.tern)).toBe('tern chat --resume');
    expect(customAgentResumeLine(tern, {})).toBeUndefined();
  });
});
