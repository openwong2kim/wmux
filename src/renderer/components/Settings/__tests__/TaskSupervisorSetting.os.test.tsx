// @vitest-environment jsdom
//
// Settings' task supervisor row: one select, None or one open workspace, set
// only here; a refused set says so and shows what main holds; on Windows the
// row is disabled with a line, and offers no choice that would only fail.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { TaskSupervisorSetting } from '../TaskSupervisorSetting';
import { useStore } from '../../../stores';
import { formatShadowWorkspaceId } from '../../../../shared/pcRail';
import type { TaskSupervisorGrant, TaskSupervisorSetResult } from '../../../../shared/a2aTaskSupervisor';
import type { Workspace } from '../../../../shared/types';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SHADOW_ID = formatShadowWorkspaceId('host1', 'ws-r');

let root: Root | null = null;
let host: HTMLElement | null = null;

function unmount(): void {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
}

const settle = async (): Promise<void> => { await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };

async function mount(opts: {
  platform: NodeJS.Platform;
  grant: TaskSupervisorGrant;
  set?: (workspaceId: string | null) => Promise<TaskSupervisorSetResult>;
  get?: () => Promise<TaskSupervisorGrant>;
}) {
  const get = vi.fn(opts.get ?? (async () => opts.grant));
  const set = vi.fn(opts.set ?? (async (workspaceId: string | null) => ({ ok: true as const, grant: workspaceId ? { workspaceId, epoch: 2 } : null, persisted: true })));
  (window as unknown as { electronAPI: unknown }).electronAPI = { platform: opts.platform, fanout: { getTaskSupervisor: get, setTaskSupervisor: set } };
  useStore.setState({
    locale: 'en',
    workspaces: [
      { id: 'ws-a', name: 'Build' },
      { id: 'ws-b', name: 'Docs' },
      { id: SHADOW_ID, name: 'Elsewhere' },
    ] as unknown as Workspace[],
  } as never);
  host = document.createElement('div');
  document.body.appendChild(host);
  const r = createRoot(host);
  root = r;
  await act(async () => { r.render(<TaskSupervisorSetting />); });
  await settle();
  const el = host;
  const select = () => el.querySelector('[data-testid="a2a-task-supervisor"]') as HTMLSelectElement;
  const choose = async (value: string) => {
    await act(async () => {
      const s = select();
      s.value = value;
      s.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await settle();
  };
  return { el, get, set, select, choose, options: () => [...select().options].map((o) => [o.value, o.textContent]) };
}

afterEach(unmount);

describe('task supervisor row (darwin)', () => {
  it('a row mounted while a change is pending shows main\'s value once it answers', async () => {
    let held: { workspaceId: string; epoch: number } | null = null;
    let answer: () => void = () => undefined;
    const r = await mount({
      platform: 'darwin',
      grant: null,
      get: async () => held,
      set: (workspaceId) => new Promise((res) => {
        answer = () => { held = workspaceId ? { workspaceId, epoch: 2 } : null; res({ ok: true, grant: held, persisted: true }); };
      }),
    });
    const s = r.select();
    act(() => { s.value = 'ws-a'; s.dispatchEvent(new Event('change', { bubbles: true })); });
    // The person leaves the tab and comes back before main answers.
    unmount();
    const again = await mount({ platform: 'darwin', grant: null, get: async () => held });
    expect(again.select().value).toBe('');
    await act(async () => { answer(); });
    await settle();
    expect(again.select().value).toBe('ws-a');
  });

  it('shows the grant and offers None and the open workspaces, not a shadow', async () => {
    const r = await mount({ platform: 'darwin', grant: { workspaceId: 'ws-b', epoch: 1 } });
    expect(r.select().value).toBe('ws-b');
    expect(r.select().disabled).toBe(false);
    expect(r.options()).toEqual([['', 'None'], ['ws-a', 'Build'], ['ws-b', 'Docs']]);
    expect(r.el.textContent).toContain('Each cancel needs a reason and is recorded in the Inbox.');
    expect(r.el.querySelector('[data-setting-id="a2atasksupervisor"]')).not.toBeNull();
  });

  it('choosing None revokes; choosing a workspace grants it', async () => {
    const r = await mount({ platform: 'darwin', grant: { workspaceId: 'ws-a', epoch: 1 } });
    await r.choose('');
    expect(r.set).toHaveBeenLastCalledWith(null);
    expect(r.select().value).toBe('');
    await r.choose('ws-b');
    expect(r.set).toHaveBeenLastCalledWith('ws-b');
    expect(r.select().value).toBe('ws-b');
  });

  it('a grant naming a workspace that is not open reads as None', async () => {
    const r = await mount({ platform: 'darwin', grant: { workspaceId: 'ws-gone', epoch: 1 } });
    expect(r.select().value).toBe('');
  });

  it('a refused set shows the error and then what main holds', async () => {
    let held: TaskSupervisorGrant = { workspaceId: 'ws-a', epoch: 1 };
    const r = await mount({
      platform: 'darwin',
      grant: held,
      get: async () => held,
      set: async () => { held = null; return { ok: false, grant: null, error: 'Daemon not connected' }; },
    });
    await r.choose('ws-b');
    expect(r.el.querySelector('[data-testid="a2a-task-supervisor-error"]')?.textContent).toBe("Couldn't change the task supervisor: Daemon not connected");
    expect(r.select().value).toBe('');
    expect(r.get).toHaveBeenCalledTimes(2);
  });

  it('a grant that could not be stored says it ends when wmux quits', async () => {
    const r = await mount({ platform: 'darwin', grant: null, set: async (id) => ({ ok: true, grant: id ? { workspaceId: id, epoch: 3 } : null, persisted: false }) });
    await r.choose('ws-a');
    expect(r.el.querySelector('[data-testid="a2a-task-supervisor-not-stored"]')).not.toBeNull();
  });
});

describe('task supervisor row (win32)', () => {
  it('is disabled with a line, offers only None, and never sets', async () => {
    const r = await mount({ platform: 'win32', grant: null });
    expect(r.select().disabled).toBe(true);
    expect(r.options()).toEqual([['', 'None']]);
    expect(r.el.querySelector('[data-testid="a2a-task-supervisor-windows"]')?.textContent).toBe("The task supervisor isn't available on Windows yet.");
    expect(r.set).not.toHaveBeenCalled();
  });
});
