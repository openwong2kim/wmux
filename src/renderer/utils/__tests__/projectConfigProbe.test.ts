// @vitest-environment jsdom
//
// decideProjectTrust records that the approving dialog showed the file's
// company only with a 'trusted' decision.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { useStore } from '../../stores';
import { applyProjectLayoutFresh, decideProjectTrust, maybeAutoApplyProjectLayout, PROBE_AGAIN_MS, probeProjectConfig, probeProjectConfigUntilAnswered } from '../projectConfigProbe';
import { createLeafPane } from '../../../shared/types';
import type { ProjectConfigState } from '../../../shared/wmuxProjectConfig';

const state = { found: true, root: '/dev/shop', configPath: '/dev/shop/wmux.json', contentHash: 'h1', trust: 'untrusted' };
const setTrust = vi.fn(async () => ({ ok: true }));
const get = vi.fn(async () => state);
let saved: Partial<ReturnType<typeof useStore.getState>>;

beforeEach(() => {
  const s = useStore.getState();
  saved = { workspaces: s.workspaces, projectConfigs: s.projectConfigs, projectLayoutAutoApplied: s.projectLayoutAutoApplied };
  setTrust.mockClear();
  (window as unknown as { electronAPI: unknown }).electronAPI = { projectConfig: { setTrust, get } };
  useStore.setState({
    workspaces: [{ id: 'ws-1', name: 'shop', metadata: { cwd: '/dev/shop' } }],
    projectConfigs: { 'ws-1': state },
  } as never);
});

afterEach(() => {
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  useStore.setState(saved);
});

describe('probeProjectConfig', () => {
  it('drops the answer for a folder the workspace has left meanwhile', async () => {
    // A drive that does not answer is waited for: the next folder's answer comes first.
    let late: (found: ProjectConfigState) => void = () => undefined;
    get.mockImplementationOnce(() => new Promise((r) => { late = r as typeof late; }));
    const first = probeProjectConfig('ws-1');
    useStore.setState({ workspaces: [{ id: 'ws-1', name: 'shop', metadata: { cwd: '/dev/other' } }] } as never);
    const second = { ...state, root: '/dev/other' };
    get.mockResolvedValueOnce(second);
    expect(await probeProjectConfig('ws-1')).toBe(second);
    late({ found: false });
    expect(await first).toBeNull();
    expect(useStore.getState().projectConfigs['ws-1']).toBe(second);
  });
});

describe('applyProjectLayoutFresh', () => {
  it('applies nothing, and says why, when the file could not be read again or is another one now', async () => {
    const pushToast = vi.fn();
    const before = useStore.getState().pushToast;
    useStore.setState({ pushToast });
    try {
      get.mockRejectedValueOnce(new Error('The drive of this folder does not answer.'));
      expect(await applyProjectLayoutFresh('ws-1')).toBe(false);
      expect(pushToast).toHaveBeenLastCalledWith({ level: 'warn', message: 'wmux.json could not be read — try again' });
      get.mockResolvedValueOnce({ ...state, trust: 'stale' });
      expect(await applyProjectLayoutFresh('ws-1')).toBe(false);
      expect(pushToast).toHaveBeenLastCalledWith({ level: 'warn', message: expect.stringContaining('changed or is no longer trusted') });
    } finally { useStore.setState({ pushToast: before }); }
  });
});

describe('probeProjectConfigUntilAnswered', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const silent = () => get.mockRejectedValueOnce(new Error('The drive of this folder does not answer.'));

  it('asks again until the drive is back', async () => {
    silent();
    silent();
    get.mockResolvedValueOnce(state);
    const found = probeProjectConfigUntilAnswered('ws-1', '/dev/shop');
    await vi.advanceTimersByTimeAsync(PROBE_AGAIN_MS);
    expect(get).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(PROBE_AGAIN_MS);
    expect(await found).toBe(state);
    expect(useStore.getState().projectConfigs['ws-1']).toBe(state);
    await vi.advanceTimersByTimeAsync(PROBE_AGAIN_MS);
    expect(get).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['went to another folder', [{ id: 'ws-1', name: 'shop', metadata: { cwd: '/dev/other' } }]],
    ['was closed', []],
  ])('ends when the workspace %s', async (_name, workspaces) => {
    silent();
    const found = probeProjectConfigUntilAnswered('ws-1', '/dev/shop');
    await vi.advanceTimersByTimeAsync(PROBE_AGAIN_MS / 2);
    useStore.setState({ workspaces } as never);
    await vi.advanceTimersByTimeAsync(PROBE_AGAIN_MS);
    expect(await found).toBeNull();
    expect(get).toHaveBeenCalledTimes(1);
  });
});

describe('decideProjectTrust', () => {
  it('passes companyReviewed with a trusted decision', async () => {
    await decideProjectTrust('ws-1', 'trusted', true, true);
    expect(setTrust).toHaveBeenCalledWith('/dev/shop', 'trusted', 'h1', true, true);
  });

  it('never passes companyReviewed with a denial or a clear', async () => {
    await decideProjectTrust('ws-1', 'denied', true, true);
    expect(setTrust).toHaveBeenLastCalledWith('/dev/shop', 'denied', 'h1', false, false);
    await decideProjectTrust('ws-1', 'clear', true, true);
    expect(setTrust).toHaveBeenLastCalledWith('/dev/shop', 'clear', undefined, false, false);
  });

  it('leaves companyReviewed off by default', async () => {
    await decideProjectTrust('ws-1', 'trusted');
    expect(setTrust).toHaveBeenCalledWith('/dev/shop', 'trusted', 'h1', false, false);
  });
});

describe('maybeAutoApplyProjectLayout', () => {
  const withLayout = {
    ...state,
    trust: 'trusted',
    config: { version: 1, layout: { type: 'branch', direction: 'horizontal', children: [{ type: 'leaf' }, { type: 'leaf' }] } },
  } as ProjectConfigState;

  it('never lays a layout over a company, though a one-seat company looks fresh', () => {
    const ceo = createLeafPane();
    useStore.setState({
      workspaces: [{ id: 'ws-1', name: 'solo', rootPane: ceo, company: { v: 1, id: 'c1', coordinatorPaneId: ceo.id } }],
      projectConfigs: { 'ws-1': withLayout },
      projectLayoutAutoApplied: {},
    } as never);
    expect(maybeAutoApplyProjectLayout('ws-1')).toBe(false);
    expect(useStore.getState().workspaces[0].rootPane).toBe(ceo);
  });

  it('still lays it over a fresh workspace that is no company', () => {
    useStore.setState({
      workspaces: [{ id: 'ws-1', name: 'shop', rootPane: createLeafPane() }],
      projectConfigs: { 'ws-1': withLayout },
      projectLayoutAutoApplied: {},
    } as never);
    expect(maybeAutoApplyProjectLayout('ws-1')).toBe(true);
    expect(useStore.getState().workspaces[0].rootPane.type).toBe('branch');
  });
});
