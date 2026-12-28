import { describe, it, expect, vi } from 'vitest';
import { PrStatusCache, mapGhPrView } from '../PrStatusCache';

describe('mapGhPrView', () => {
  it('marks a conflicting PR, and only that one', () => {
    const base = { number: 7, state: 'OPEN', isDraft: false, url: 'u', statusCheckRollup: [] };
    expect(mapGhPrView({ ...base, mergeable: 'CONFLICTING' })?.conflicting).toBe(true);
    expect(mapGhPrView({ ...base, mergeable: 'MERGEABLE' })).not.toHaveProperty('conflicting');
    expect(mapGhPrView({ ...base, mergeable: 'UNKNOWN' })).not.toHaveProperty('conflicting');
  });

  it('carries the head commit only when it looks like one', () => {
    const base = { number: 7, state: 'OPEN', isDraft: false, url: 'u', statusCheckRollup: [] };
    expect(mapGhPrView({ ...base, headRefOid: '8f560cbee476d5849458403f7d9685ac8d197e74' })?.headSha).toBe('8f560cbee476d5849458403f7d9685ac8d197e74');
    expect(mapGhPrView({ ...base, headRefOid: 'not a sha; rm' })).not.toHaveProperty('headSha');
  });

    it('maps an open PR with passing checks', () => {
    expect(mapGhPrView({
      number: 42,
      state: 'OPEN',
      isDraft: false,
      url: 'https://github.com/o/r/pull/42',
      statusCheckRollup: [
        { status: 'COMPLETED', conclusion: 'SUCCESS' },
        { status: 'COMPLETED', conclusion: 'NEUTRAL' },
      ],
    })).toEqual({ number: 42, state: 'open', checks: 'passing', url: 'https://github.com/o/r/pull/42' });
  });

  it('draft beats open; merged/closed beat draft', () => {
    expect(mapGhPrView({ number: 1, state: 'OPEN', isDraft: true, url: 'u' })?.state).toBe('draft');
    expect(mapGhPrView({ number: 1, state: 'MERGED', isDraft: true, url: 'u' })?.state).toBe('merged');
    expect(mapGhPrView({ number: 1, state: 'CLOSED', isDraft: false, url: 'u' })?.state).toBe('closed');
  });

  it('any failure wins over pending', () => {
    expect(mapGhPrView({
      number: 2, state: 'OPEN', url: 'u',
      statusCheckRollup: [
        { status: 'IN_PROGRESS' },
        { status: 'COMPLETED', conclusion: 'FAILURE' },
      ],
    })?.checks).toBe('failing');
  });

  it('tells a cancelled check from a failed one, and whether others still run', () => {
    const read = (...conclusions: string[]) => {
      const { checks, cancelled } = mapGhPrView({
        number: 2, state: 'OPEN', url: 'u',
        statusCheckRollup: conclusions.map((c) => (c ? { status: 'COMPLETED', conclusion: c } : { status: 'QUEUED' })),
      })!;
      return [checks, cancelled];
    };
    expect(read('SUCCESS', 'CANCELLED')).toEqual(['failing', 'settled']);
    expect(read('CANCELLED', '')).toEqual(['failing', 'running']);
    expect(read('CANCELLED', 'FAILURE')).toEqual(['failing', undefined]);
    for (const c of ['STARTUP_FAILURE', 'ACTION_REQUIRED', 'STALE']) {
      expect(read('SUCCESS', c), c).toEqual(['failing', undefined]);
      expect(read('CANCELLED', c), c).toEqual(['failing', undefined]);
    }
    expect(read('SUCCESS')).toEqual(['passing', undefined]);
    // A deploy that waits for a person's approval does not run.
    expect(mapGhPrView({
      number: 2, state: 'OPEN', url: 'u', statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'CANCELLED' }, { status: 'WAITING' }],
    })?.cancelled).toBe('settled');
  });

  it('in-progress checks map to pending', () => {
    expect(mapGhPrView({
      number: 3, state: 'OPEN', url: 'u',
      statusCheckRollup: [{ status: 'QUEUED' }],
    })?.checks).toBe('pending');
  });

  it('StatusContext-variant entries (state, no conclusion) are honored', () => {
    expect(mapGhPrView({
      number: 4, state: 'OPEN', url: 'u',
      statusCheckRollup: [{ state: 'FAILURE' }],
    })?.checks).toBe('failing');
  });

  it('empty rollup means checks null', () => {
    expect(mapGhPrView({ number: 5, state: 'OPEN', url: 'u', statusCheckRollup: [] })?.checks).toBeNull();
  });

  it('rejects payloads missing number/url', () => {
    expect(mapGhPrView({ state: 'OPEN', url: 'u' })).toBeNull();
    expect(mapGhPrView({ number: 6, state: 'OPEN' })).toBeNull();
  });
});

describe('PrStatusCache', () => {
  const PR_JSON = JSON.stringify({ number: 7, state: 'OPEN', isDraft: false, url: 'https://x/pull/7', statusCheckRollup: [] });

  it('caches within the TTL and refetches after it', async () => {
    let now = 0;
    const exec = vi.fn().mockResolvedValue({ stdout: PR_JSON });
    const cache = new PrStatusCache(() => now, exec);

    const first = await cache.get('D:\\repo', 'main');
    expect(first?.number).toBe(7);
    expect(exec).toHaveBeenCalledTimes(1);

    now = 4 * 60 * 1000;
    await cache.get('D:\\repo', 'main');
    expect(exec).toHaveBeenCalledTimes(1); // still cached

    now = 6 * 60 * 1000;
    await cache.get('D:\\repo', 'main');
    expect(exec).toHaveBeenCalledTimes(2); // TTL expired
  });

  it('Settings › Show pull request status off: no gh is run at all, and turning it back on runs it again', async () => {
    let on = false;
    const exec = vi.fn().mockResolvedValue({ stdout: PR_JSON });
    const cache = new PrStatusCache(() => 0, exec, () => on);
    expect(await cache.get('D:\\repo', 'main')).toBeNull();
    expect(exec).not.toHaveBeenCalled();
    on = true;
    expect((await cache.get('D:\\repo', 'main'))?.number).toBe(7);
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it('a lookup the user asked for (the Git page) runs with the setting off', async () => {
    const exec = vi.fn().mockResolvedValue({ stdout: PR_JSON });
    const cache = new PrStatusCache(() => 0, exec, () => false);
    expect((await cache.get('D:\\repo', 'main', { requested: true }))?.number).toBe(7);
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it('keys the cache by cwd+branch', async () => {
    const exec = vi.fn().mockResolvedValue({ stdout: PR_JSON });
    const cache = new PrStatusCache(() => 0, exec);
    await cache.get('D:\\a', 'main');
    await cache.get('D:\\b', 'main');
    await cache.get('D:\\a', 'feat');
    expect(exec).toHaveBeenCalledTimes(3);
  });

  it('coalesces concurrent callers onto one gh subprocess', async () => {
    let resolve!: (v: { stdout: string }) => void;
    const exec = vi.fn().mockReturnValue(new Promise<{ stdout: string }>((r) => { resolve = r; }));
    const cache = new PrStatusCache(() => 0, exec);
    const p1 = cache.get('D:\\repo', 'main');
    const p2 = cache.get('D:\\repo', 'main');
    resolve({ stdout: PR_JSON });
    const [a, b] = await Promise.all([p1, p2]);
    expect(exec).toHaveBeenCalledTimes(1);
    expect(a?.number).toBe(7);
    expect(b?.number).toBe(7);
  });

  it('"no PR" failures resolve null quietly and are cached', async () => {
    const exec = vi.fn().mockRejectedValue(Object.assign(new Error('no pull requests found'), { code: 1 }));
    const cache = new PrStatusCache(() => 0, exec);
    expect(await cache.get('D:\\repo', 'main')).toBeNull();
    expect(await cache.get('D:\\repo', 'main')).toBeNull();
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it('gh missing (ENOENT) stays silent for the TTL, then probes again', async () => {
    let now = 0;
    const exec = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }))
      .mockResolvedValue({ stdout: PR_JSON });
    const cache = new PrStatusCache(() => now, exec);
    expect(await cache.get('D:\\a', 'main')).toBeNull();
    now = 5 * 60 * 1000 - 1;
    expect(await cache.get('D:\\b', 'other')).toBeNull();
    expect(exec).toHaveBeenCalledTimes(1); // not probed within the TTL
    now = 5 * 60 * 1000;
    expect((await cache.get('D:\\b', 'other'))?.number).toBe(7); // gh installed meanwhile
    expect(exec).toHaveBeenCalledTimes(2);
  });

  // getExecEnv() reads the platform at import and caches its env, so each case
  // re-imports PrStatusCache with a mocked platform.
  async function spawnedPath(platform: { isMac: boolean; isLinux: boolean }, path: string | undefined): Promise<string> {
    const savedPath = process.env.PATH;
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
    vi.resetModules();
    vi.doMock('../../../shared/platform', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../../../shared/platform')>()),
      ...platform,
    }));
    try {
      const { PrStatusCache: Fresh } = await import('../PrStatusCache');
      const exec = vi.fn().mockResolvedValue({ stdout: PR_JSON });
      await new Fresh(() => 0, exec).get('/repo', 'main');
      return exec.mock.calls[0][2].env.PATH as string;
    } finally {
      vi.doUnmock('../../../shared/platform');
      vi.resetModules();
      process.env.PATH = savedPath;
    }
  }

  it('macOS: a launchd PATH reaches gh with the Homebrew dirs added', async () => {
    const path = await spawnedPath({ isMac: true, isLinux: false }, '/usr/bin:/bin:/usr/sbin:/sbin');
    expect(path).toContain('/opt/homebrew/bin');
    expect(path).toContain('/usr/local/bin');
  });

  it('Linux: keeps the original PATH first, without Homebrew dirs', async () => {
    const path = await spawnedPath({ isMac: false, isLinux: true }, '/custom/bin:/usr/bin:/bin');
    expect(path.startsWith('/custom/bin:/usr/bin:/bin')).toBe(true);
    expect(path).not.toContain('/opt/homebrew/bin');
  });

  it('Linux: an unset PATH still lets gh resolve from /usr/bin and /bin', async () => {
    const path = await spawnedPath({ isMac: false, isLinux: true }, undefined);
    expect(path.startsWith('/usr/bin:/bin')).toBe(true);
  });

  it('invalidate() forces a refetch before the TTL', async () => {
    const exec = vi.fn().mockResolvedValue({ stdout: PR_JSON });
    const cache = new PrStatusCache(() => 0, exec);
    await cache.get('D:\\repo', 'main');
    cache.invalidate('D:\\repo', 'main');
    await cache.get('D:\\repo', 'main');
    expect(exec).toHaveBeenCalledTimes(2);
  });
});

describe('PrStatusCache.observe', () => {
  const fail = (stderr: string) => Object.assign(new Error('Command failed'), { stderr });

  it('tells a branch with no PR from a failed lookup', async () => {
    const exec = vi.fn().mockRejectedValueOnce(fail('no pull requests found for branch "x"'));
    const cache = new PrStatusCache(() => 0, exec);
    expect(await cache.observe('/r', 'x')).toEqual({ pr: null, failed: false });

    const exec2 = vi.fn().mockRejectedValueOnce(fail('error connecting to api.github.com'));
    const cache2 = new PrStatusCache(() => 0, exec2);
    expect(await cache2.observe('/r', 'x')).toEqual({ pr: null, failed: true });
  });

  it('counts a missing gh as a failed lookup', async () => {
    const exec = vi.fn().mockRejectedValueOnce(Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }));
    const cache = new PrStatusCache(() => 0, exec);
    expect((await cache.observe('/r', 'x')).failed).toBe(true);
  });

  it('reports a found PR as not failed', async () => {
    const exec = vi.fn().mockResolvedValueOnce({ stdout: JSON.stringify({ number: 3, state: 'MERGED', isDraft: false, url: 'u' }) });
    const cache = new PrStatusCache(() => 0, exec);
    expect(await cache.observe('/r', 'x')).toEqual({ pr: expect.objectContaining({ number: 3, state: 'merged' }), failed: false });
  });
});

/**
 * Orphaned settles — the same orphaned-settle audit as GitSyncStatusCache, which this
 * cache's `get` duplicates line for line.
 *
 * The live trigger here is PR creation: `TaskPrService` invalidates the entry
 * the moment the PR exists, precisely so the badge does not wait out the TTL.
 * An orphaned write puts the "no PR" answer back with a fresh timestamp, and
 * this cache's TTL is five minutes.
 */
describe('PrStatusCache — orphaned settled fetches', () => {
  const prJson = (number: number) =>
    JSON.stringify({ number, state: 'OPEN', isDraft: false, url: `https://x/pull/${number}`, statusCheckRollup: [] });

  function deferredExec() {
    const settles: Array<(v: { stdout: string }) => void> = [];
    const exec = vi.fn().mockImplementation(
      () => new Promise<{ stdout: string }>((resolve) => { settles.push(resolve); }),
    );
    return { exec, settles };
  }

  it('an invalidate mid-fetch is not undone by the settled write', async () => {
    const { exec, settles } = deferredExec();
    const cache = new PrStatusCache(() => 0, exec);

    const inFlight = cache.get('D:/repo', 'main');
    cache.invalidate('D:/repo', 'main');
    settles[0]({ stdout: prJson(7) });
    await inFlight;

    const next = cache.get('D:/repo', 'main');
    expect(exec).toHaveBeenCalledTimes(2);
    settles[1]({ stdout: prJson(7) });
    await next;
  });

  it('an orphaned fetch does not overwrite the newer entry that replaced it', async () => {
    // A moving clock, so this also pins *when* the surviving entry says it was
    // fetched. With a frozen clock the settled write could skip its timestamp
    // entirely and nothing would notice — and an entry whose age never advances
    // re-spawns gh on every poll once its first window closes.
    let now = 0;
    const { exec, settles } = deferredExec();
    const cache = new PrStatusCache(() => now, exec);

    const gen1 = cache.get('D:/repo', 'main');
    cache.invalidate('D:/repo', 'main');
    const gen2 = cache.get('D:/repo', 'main');
    expect(exec).toHaveBeenCalledTimes(2);

    now = 1_000;
    settles[1]({ stdout: prJson(99) });
    await gen2;
    now = 2_000;
    settles[0]({ stdout: prJson(7) });
    await gen1;

    // Inside gen2's window, measured from gen2's own stamp of 1_000.
    now = 300_000;
    expect((await cache.get('D:/repo', 'main'))?.number).toBe(99);
    expect(exec).toHaveBeenCalledTimes(2);

    // Past it: the entry must age from gen2's stamp, not from 0 and not from
    // the orphan's later one.
    now = 301_001;
    const third = cache.get('D:/repo', 'main');
    expect(exec).toHaveBeenCalledTimes(3);
    settles[2]({ stdout: prJson(123) });
    expect((await third)?.number).toBe(123);
  });

  it('a clear mid-fetch is not undone by the settled write', async () => {
    const { exec, settles } = deferredExec();
    const cache = new PrStatusCache(() => 0, exec);

    const inFlight = cache.get('D:/repo', 'main');
    cache.clear();
    settles[0]({ stdout: prJson(7) });
    await inFlight;

    const next = cache.get('D:/repo', 'main');
    expect(exec).toHaveBeenCalledTimes(2);
    settles[1]({ stdout: prJson(7) });
    await next;
  });

  it('a fetch evicted mid-flight does not resurrect its key or clobber the refetch', async () => {
    const evicted: Array<(v: { stdout: string }) => void> = [];
    const exec = vi.fn().mockImplementation((_file: string, _args: string[], opts: { cwd?: string }) => {
      if (opts.cwd === 'D:/repo0') {
        return new Promise<{ stdout: string }>((resolve) => { evicted.push(resolve); });
      }
      return Promise.resolve({ stdout: prJson(1) });
    });
    const cache = new PrStatusCache(() => 0, exec);

    const orphan = cache.get('D:/repo0', 'main');
    for (let i = 1; i <= 256; i++) await cache.get(`D:/filler${i}`, 'main');

    const refetch = cache.get('D:/repo0', 'main');
    expect(evicted).toHaveLength(2);
    evicted[1]({ stdout: prJson(99) });
    await refetch;

    evicted[0]({ stdout: prJson(7) });
    await orphan;

    expect((await cache.get('D:/repo0', 'main'))?.number).toBe(99);
  });

  it('still resolves the original caller with the value its own fetch returned', async () => {
    const { exec, settles } = deferredExec();
    const cache = new PrStatusCache(() => 0, exec);

    const inFlight = cache.get('D:/repo', 'main');
    cache.invalidate('D:/repo', 'main');
    settles[0]({ stdout: prJson(7) });

    await expect(inFlight).resolves.toMatchObject({ number: 7 });
  });

  it('an ENOENT that settles after an invalidate still latches gh as unavailable', async () => {
    let reject!: (e: unknown) => void;
    const exec = vi.fn().mockImplementation(
      () => new Promise<{ stdout: string }>((_resolve, r) => { reject = r; }),
    );
    const cache = new PrStatusCache(() => 0, exec);

    const inFlight = cache.get('D:/repo', 'main');
    cache.invalidate('D:/repo', 'main');
    reject(Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }));
    expect(await inFlight).toBeNull();

    // The breaker is process-wide and lives inside fetch, deliberately outside
    // the per-entry guard: losing the entry must not make a gh-less machine
    // spawn gh forever.
    expect(await cache.get('D:/other', 'main')).toBeNull();
    expect(exec).toHaveBeenCalledTimes(1);
  });
});
