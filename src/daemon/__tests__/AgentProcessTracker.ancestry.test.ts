// The ancestry walk behind an agent self-report: is the caller the pane's
// custom agent, or a process running under it? A plain ppid walk on macOS and
// Linux; dated on Windows, where a ppid can name a reused pid.
// @wmux-lane unit — process tables are fixtures and the platform is passed in,
// so the host OS cannot change a result.
import { describe, expect, it, vi } from 'vitest';
import { AgentProcessTracker, walkAncestry, type PidWatcher, type ProcessTreeEntry } from '../AgentProcessTracker';

const entry = (pid: number, ppid: number, name: string, created?: number): ProcessTreeEntry => ({
  pid, ppid, name, ...(created !== undefined ? { created } : {}),
});

const watcher: PidWatcher = { watch: () => undefined, unwatch: () => undefined };
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('walkAncestry (undated)', () => {
  const SHELL = 100;
  const AGENT = 200;
  const table = [
    entry(1, 0, 'launchd'),
    entry(SHELL, 1, 'zsh'),
    entry(AGENT, SHELL, 'tern'),
    entry(300, AGENT, 'node'),
    entry(301, 300, 'sh'),
    // A sibling pane's shell and its process.
    entry(110, 1, 'zsh'),
    entry(400, 110, 'sh'),
    // A process that was reparented to init.
    entry(500, 1, 'sleep'),
  ];

  it('finds the agent above a process running under it, at any depth', () => {
    expect(walkAncestry(table, 300, AGENT, false)).toBe('ancestor');
    expect(walkAncestry(table, 301, AGENT, false)).toBe('ancestor');
  });

  it('counts the agent process itself', () => {
    expect(walkAncestry(table, AGENT, AGENT, false)).toBe('ancestor');
  });

  it('refuses the agent\'s parent, a sibling pane\'s process, a reparented process, and a pid in no row', () => {
    expect(walkAncestry(table, SHELL, AGENT, false)).toBe('not-ancestor');
    expect(walkAncestry(table, 400, AGENT, false)).toBe('not-ancestor');
    expect(walkAncestry(table, 500, AGENT, false)).toBe('not-ancestor');
    expect(walkAncestry(table, 999, AGENT, false)).toBe('not-ancestor');
  });

  it('when the agent is the pane root, accepts anything running in the pane', () => {
    expect(walkAncestry(table, AGENT, SHELL, false)).toBe('ancestor');
    expect(walkAncestry(table, 301, SHELL, false)).toBe('ancestor');
    expect(walkAncestry(table, 400, SHELL, false)).toBe('not-ancestor');
  });

  it('ends on a ppid loop', () => {
    expect(walkAncestry([entry(7, 8, 'a'), entry(8, 7, 'b')], 7, AGENT, false)).toBe('not-ancestor');
    expect(walkAncestry([entry(0, 0, 'idle')], 0, AGENT, false)).toBe('not-ancestor');
  });
});

describe('walkAncestry (dated, Windows)', () => {
  const AGENT = 200;

  it('follows links whose child started after its parent', () => {
    const table = [entry(100, 4, 'pwsh.exe', 1_000), entry(AGENT, 100, 'tern.exe', 2_000), entry(300, AGENT, 'node.exe', 3_000)];
    expect(walkAncestry(table, 300, AGENT, true)).toBe('ancestor');
  });

  it('cuts a stale ppid: a child older than the current holder of its parent\'s pid', () => {
    // 300's real parent died; the agent later took its pid.
    const table = [entry(100, 4, 'pwsh.exe', 1_000), entry(AGENT, 100, 'tern.exe', 5_000), entry(300, AGENT, 'node.exe', 3_000)];
    expect(walkAncestry(table, 300, AGENT, true)).toBe('not-ancestor');
    // One link further up does the same.
    const deeper = [...table.slice(0, 2), entry(300, AGENT, 'node.exe', 6_000), entry(301, 300, 'sh.exe', 5_500)];
    expect(walkAncestry(deeper, 301, AGENT, true)).toBe('not-ancestor');
  });

  it('a same-millisecond tie, or an undated link, is uncertain', () => {
    const tie = [entry(AGENT, 100, 'tern.exe', 2_000), entry(300, AGENT, 'node.exe', 2_000)];
    expect(walkAncestry(tie, 300, AGENT, true)).toBe('uncertain');
    const undated = [entry(AGENT, 100, 'tern.exe', 2_000), entry(300, AGENT, 'node.exe')];
    expect(walkAncestry(undated, 300, AGENT, true)).toBe('uncertain');
    // Uncertain only when the chain reaches the agent.
    const elsewhere = [entry(AGENT, 100, 'tern.exe', 2_000), entry(110, 4, 'pwsh.exe', 2_000), entry(400, 110, 'sh.exe', 2_000)];
    expect(walkAncestry(elsewhere, 400, AGENT, true)).toBe('not-ancestor');
  });

  it('the same tie is not read undated', () => {
    const tie = [entry(AGENT, 100, 'tern.exe', 2_000), entry(300, AGENT, 'node.exe', 2_000)];
    expect(walkAncestry(tie, 300, AGENT, false)).toBe('ancestor');
  });
});

describe('AgentProcessTracker custom agent pid and ancestry', () => {
  const SHELL = 100;

  it('gives the custom agent\'s pid exactly while customAgentFor answers', async () => {
    const table = [entry(SHELL, 1, 'zsh'), entry(200, SHELL, 'tern'), entry(300, 200, 'node')];
    const tracker = new AgentProcessTracker(watcher, async () => table, undefined, undefined, {}, 'linux');
    tracker.setCustomAgentNames(() => new Map([['tern', 'Tern']]));
    expect(tracker.customAgentPidFor('s1')).toBeUndefined();
    tracker.armIfAgent('s1', SHELL);
    await flush();
    // Named, but no definition: customAgentFor does not answer, nor does this.
    expect(tracker.customAgentFor('s1')).toBeUndefined();
    expect(tracker.customAgentPidFor('s1')).toBeUndefined();
    tracker.setCustomAgentSpecs(() => new Map([['tern', { name: 'Tern', titleSpinner: false, stem: 'tern' }]]));
    expect(tracker.customAgentPidFor('s1')).toBe(200);
    await expect(tracker.ancestryOf(300, 200)).resolves.toBe('ancestor');
    await expect(tracker.ancestryOf(SHELL, 200)).resolves.toBe('not-ancestor');
    tracker.disarm('s1');
    expect(tracker.customAgentPidFor('s1')).toBeUndefined();
  });

  it('gives the shell pid when the pane root is the custom agent', async () => {
    const table = [entry(SHELL, 1, 'tern'), entry(300, SHELL, 'node')];
    const tracker = new AgentProcessTracker(watcher, async () => table, undefined, undefined, {}, 'linux');
    tracker.setCustomAgentNames(() => new Map([['tern', 'Tern']]));
    tracker.setCustomAgentSpecs(() => new Map([['tern', { name: 'Tern', titleSpinner: false, stem: 'tern' }]]));
    tracker.armIfAgent('s1', SHELL);
    await flush();
    expect(tracker.customAgentPidFor('s1')).toBe(SHELL);
    await expect(tracker.ancestryOf(300, SHELL)).resolves.toBe('ancestor');
  });

  it('walks dated on win32', async () => {
    const table = [entry(SHELL, 4, 'pwsh.exe', 1_000), entry(200, SHELL, 'tern.exe', 5_000), entry(300, 200, 'node.exe', 3_000)];
    const tracker = new AgentProcessTracker(watcher, async () => table, undefined, undefined, {}, 'win32');
    await expect(tracker.ancestryOf(300, 200)).resolves.toBe('not-ancestor');
    const posix = new AgentProcessTracker(watcher, async () => table, undefined, undefined, {}, 'linux');
    await expect(posix.ancestryOf(300, 200)).resolves.toBe('ancestor');
  });

  it('reads a table started no earlier than the call, not one already in flight', async () => {
    let release: (rows: ProcessTreeEntry[]) => void = () => undefined;
    let calls = 0;
    const tracker = new AgentProcessTracker(watcher, () => {
      calls += 1;
      if (calls === 1) return new Promise((r) => { release = r; });
      return Promise.resolve([entry(200, SHELL, 'tern'), entry(300, 200, 'node')]);
    }, undefined, undefined, {}, 'linux');
    vi.useFakeTimers({ now: 1_000 });
    try {
      // A probe's read is in flight, from before the caller started (it does not list the caller).
      const old = tracker.commandLineOf(300);
      vi.setSystemTime(1_005);
      const verdict = tracker.ancestryOf(300, 200);
      release([]);
      await expect(verdict).resolves.toBe('ancestor');
      expect(calls).toBe(2);
      await old;
    } finally {
      vi.useRealTimers();
    }
  });

  it('concurrent callers share one fresh table read, also behind a read already in flight', async () => {
    let release: (rows: ProcessTreeEntry[]) => void = () => undefined;
    let calls = 0;
    const rows = [entry(200, SHELL, 'tern'), ...Array.from({ length: 30 }, (_, i) => entry(1_000 + i, 200, 'node'))];
    const tracker = new AgentProcessTracker(watcher, () => {
      calls += 1;
      if (calls === 1) return new Promise((r) => { release = r; });
      return Promise.resolve(rows);
    }, undefined, undefined, {}, 'linux');
    vi.useFakeTimers({ now: 1_000 });
    try {
      const old = tracker.commandLineOf(1_000);
      vi.setSystemTime(1_005);
      const verdicts = Promise.all(Array.from({ length: 30 }, (_, i) => tracker.ancestryOf(1_000 + i, 200)));
      release([]);
      expect((await verdicts).every((v) => v === 'ancestor')).toBe(true);
      expect(calls).toBe(2);
      await old;
    } finally {
      vi.useRealTimers();
    }
  });
});
