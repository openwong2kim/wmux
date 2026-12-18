import { describe, it, expect, vi } from 'vitest';
import { GitSyncStatusCache, parsePorcelainV2, parseShortstat } from '../GitSyncStatusCache';

describe('parsePorcelainV2', () => {
  it('parses ahead/behind and counts every dirty entry kind', () => {
    const stdout = [
      '# branch.oid 74951c8e0000000000000000000000000000dead',
      '# branch.head main',
      '# branch.upstream origin/main',
      '# branch.ab +2 -1',
      '1 .M N... 100644 100644 100644 abc def src/a.ts',
      '1 M. N... 100644 100644 100644 abc def src/b.ts',
      '2 R. N... 100644 100644 100644 abc def R100 new.ts\told.ts',
      'u UU N... 100644 100644 100644 100644 abc def ghi conflict.ts',
      '? untracked.ts',
      '! ignored.ts',
      '',
    ].join('\n');
    expect(parsePorcelainV2(stdout)).toEqual({ dirty: 5, ahead: 2, behind: 1, hasUpstream: true });
  });

  it('counts submodule pointer changes (what --ignore-submodules=dirty still reports)', () => {
    const stdout = [
      '# branch.oid deadbeef',
      '# branch.head main',
      // checked out at a different commit than recorded, unstaged and staged
      '1 .M SC.. 160000 160000 160000 abc abc libs/one',
      '1 M. S... 160000 160000 160000 abc def libs/two',
      '',
    ].join('\n');
    expect(parsePorcelainV2(stdout)).toEqual({ dirty: 2, ahead: 0, behind: 0, hasUpstream: false });
  });

  it('no upstream → hasUpstream false, ahead/behind zero', () => {
    const stdout = [
      '# branch.oid deadbeef',
      '# branch.head feature',
      '? new.ts',
      '',
    ].join('\n');
    expect(parsePorcelainV2(stdout)).toEqual({ dirty: 1, ahead: 0, behind: 0, hasUpstream: false });
  });

  it('clean synced checkout → all zeros', () => {
    const stdout = [
      '# branch.oid deadbeef',
      '# branch.head main',
      '# branch.upstream origin/main',
      '# branch.ab +0 -0',
      '',
    ].join('\n');
    expect(parsePorcelainV2(stdout)).toEqual({ dirty: 0, ahead: 0, behind: 0, hasUpstream: true });
  });

  it('empty output (detached HEAD, clean) parses to zeros without upstream', () => {
    expect(parsePorcelainV2('')).toEqual({ dirty: 0, ahead: 0, behind: 0, hasUpstream: false });
  });
});

describe('parseShortstat', () => {
  it('reads insertions and deletions', () => {
    expect(parseShortstat(' 3 files changed, 84 insertions(+), 31 deletions(-)\n')).toEqual({ added: 84, removed: 31 });
  });

  it('reads a one-sided change and singular forms', () => {
    expect(parseShortstat(' 1 file changed, 1 insertion(+)\n')).toEqual({ added: 1, removed: 0 });
    expect(parseShortstat(' 1 file changed, 2 deletions(-)\n')).toEqual({ added: 0, removed: 2 });
  });
});

describe('GitSyncStatusCache', () => {
  it('adds the diff line counts for a dirty tree', async () => {
    const exec = vi.fn()
      .mockResolvedValueOnce({ stdout: '# branch.head main\n1 .M N... 100644 100644 100644 a b src.txt\n' })
      .mockResolvedValueOnce({ stdout: ' 1 file changed, 84 insertions(+), 31 deletions(-)\n' });
    const cache = new GitSyncStatusCache(() => 0, exec);
    const status = await cache.get('/repo');
    expect(status).toMatchObject({ dirty: 1, added: 84, removed: 31 });
    expect(exec.mock.calls[1][1]).toEqual(['--no-optional-locks', 'diff', 'HEAD', '--shortstat', '--ignore-submodules=dirty']);
    // The summary is parsed in English whatever the user's locale.
    expect(exec.mock.calls[1][2].env.LC_ALL).toBe('C');
  });

  const CLEAN = '# branch.head main\n# branch.upstream origin/main\n# branch.ab +1 -0\n';

  it('caches within the 15 s TTL and refetches after it', async () => {
    let now = 0;
    const exec = vi.fn().mockResolvedValue({ stdout: CLEAN });
    const cache = new GitSyncStatusCache(() => now, exec);

    expect(await cache.get('D:\\repo')).toEqual({ dirty: 0, ahead: 1, behind: 0, hasUpstream: true, added: 0, removed: 0 });
    expect(exec).toHaveBeenCalledTimes(1);

    now = 10_000;
    await cache.get('D:\\repo');
    expect(exec).toHaveBeenCalledTimes(1); // still cached

    now = 20_000;
    await cache.get('D:\\repo');
    expect(exec).toHaveBeenCalledTimes(2); // TTL expired
  });

  it('skips submodule work trees so status stays fast in repos with many submodules', async () => {
    const exec = vi.fn().mockResolvedValue({ stdout: CLEAN });
    const cache = new GitSyncStatusCache(() => 0, exec);
    await cache.get('D:\\repo');
    expect(exec.mock.calls[0][1]).toContain('--ignore-submodules=dirty');
  });

  it('normalizes the cwd key (separators/trailing slash collapse onto one entry)', async () => {
    const exec = vi.fn().mockResolvedValue({ stdout: CLEAN });
    const cache = new GitSyncStatusCache(() => 0, exec);
    await cache.get('D:\\repo');
    await cache.get('D:/repo/');
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it('coalesces concurrent callers onto one git subprocess', async () => {
    let resolve!: (v: { stdout: string }) => void;
    const exec = vi.fn().mockReturnValue(new Promise<{ stdout: string }>((r) => { resolve = r; }));
    const cache = new GitSyncStatusCache(() => 0, exec);
    const p1 = cache.get('D:\\repo');
    const p2 = cache.get('D:\\repo');
    resolve({ stdout: CLEAN });
    const [a, b] = await Promise.all([p1, p2]);
    expect(exec).toHaveBeenCalledTimes(1);
    expect(a).toEqual(b);
  });

  it('failures resolve null quietly and are cached for the TTL window', async () => {
    const exec = vi.fn().mockRejectedValue(new Error('not a git repository'));
    const cache = new GitSyncStatusCache(() => 0, exec);
    expect(await cache.get('D:\\notrepo')).toBeNull();
    expect(await cache.get('D:\\notrepo')).toBeNull();
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it('invalidate() forces a refetch before the TTL', async () => {
    const exec = vi.fn().mockResolvedValue({ stdout: CLEAN });
    const cache = new GitSyncStatusCache(() => 0, exec);
    await cache.get('D:\\repo');
    cache.invalidate('D:/repo/');
    await cache.get('D:\\repo');
    expect(exec).toHaveBeenCalledTimes(2);
  });
});

/**
 * Orphaned settles — a fetch that settles after its entry is gone must write nothing.
 *
 * Every case here mutates the cache map in the window between a fetch starting
 * and settling. That window is the whole bug, and no test above ever opened it:
 * the pre-existing `invalidate()` test drops the entry only after awaiting the
 * fetch, so nothing is ever in flight when the map changes.
 *
 * The trigger is live, not theoretical — `WorkspaceContextRouter.ts` invalidates
 * this cache on every HEAD move (branch switch, commit, reset), while the 5 s
 * metadata poll has a `git status` open against the same key.
 */
describe('GitSyncStatusCache — orphaned settled fetches', () => {
  const status = (ahead: number) =>
    `# branch.head main\n# branch.upstream origin/main\n# branch.ab +${ahead} -0\n`;
  const parsed = (ahead: number) => ({ dirty: 0, ahead, behind: 0, hasUpstream: true, added: 0, removed: 0 });

  /** An exec whose every call is settled by the test, in call order. */
  function deferredExec() {
    const settles: Array<(v: { stdout: string }) => void> = [];
    const exec = vi.fn().mockImplementation(
      () => new Promise<{ stdout: string }>((resolve) => { settles.push(resolve); }),
    );
    return { exec, settles };
  }

  it('an invalidate mid-fetch is not undone by the settled write', async () => {
    const { exec, settles } = deferredExec();
    const cache = new GitSyncStatusCache(() => 0, exec);

    const inFlight = cache.get('D:/repo');
    cache.invalidate('D:/repo');
    settles[0]({ stdout: status(1) });
    await inFlight;

    // The entry was dropped, so the next poll must go back to git.
    const next = cache.get('D:/repo');
    expect(exec).toHaveBeenCalledTimes(2);
    settles[1]({ stdout: status(1) });
    await next;
  });

  it('an orphaned fetch does not overwrite the newer entry that replaced it', async () => {
    // A moving clock, so this also pins *when* the surviving entry says it was
    // fetched. With a frozen clock the settled write could skip its timestamp
    // entirely and nothing would notice — and an entry whose age never advances
    // re-spawns git on every poll once its first window closes.
    let now = 0;
    const { exec, settles } = deferredExec();
    const cache = new GitSyncStatusCache(() => now, exec);

    const gen1 = cache.get('D:/repo');
    cache.invalidate('D:/repo');
    const gen2 = cache.get('D:/repo');
    expect(exec).toHaveBeenCalledTimes(2);

    now = 1_000;
    settles[1]({ stdout: status(9) });
    await gen2;
    // The pre-invalidate fetch lands last, carrying the pre-commit answer.
    now = 2_000;
    settles[0]({ stdout: status(1) });
    await gen1;

    // Inside gen2's window, measured from gen2's own stamp of 1_000.
    now = 15_000;
    expect(await cache.get('D:/repo')).toEqual(parsed(9));
    expect(exec).toHaveBeenCalledTimes(2);

    // Past it: the entry must age from gen2's stamp, not from 0 and not from
    // the orphan's later one.
    now = 16_001;
    const third = cache.get('D:/repo');
    expect(exec).toHaveBeenCalledTimes(3);
    settles[2]({ stdout: status(5) });
    expect(await third).toEqual(parsed(5));
  });

  it('a clear mid-fetch is not undone by the settled write', async () => {
    const { exec, settles } = deferredExec();
    const cache = new GitSyncStatusCache(() => 0, exec);

    const inFlight = cache.get('D:/repo');
    cache.clear();
    settles[0]({ stdout: status(1) });
    await inFlight;

    const next = cache.get('D:/repo');
    expect(exec).toHaveBeenCalledTimes(2);
    settles[1]({ stdout: status(1) });
    await next;
  });

  it('a fetch evicted mid-flight does not resurrect its key or clobber the refetch', async () => {
    const evicted: Array<(v: { stdout: string }) => void> = [];
    const exec = vi.fn().mockImplementation((_file: string, _args: string[], opts: { cwd?: string }) => {
      if (opts.cwd === 'D:/repo0') {
        return new Promise<{ stdout: string }>((resolve) => { evicted.push(resolve); });
      }
      return Promise.resolve({ stdout: status(0) });
    });
    const cache = new GitSyncStatusCache(() => 0, exec);

    const orphan = cache.get('D:/repo0');
    // 256 further keys push the ceiling past the entry the orphan belongs to.
    for (let i = 1; i <= 256; i++) await cache.get(`D:/filler${i}`);

    const refetch = cache.get('D:/repo0');
    expect(evicted).toHaveLength(2); // it really was evicted and probed again
    evicted[1]({ stdout: status(9) });
    await refetch;

    evicted[0]({ stdout: status(1) });
    await orphan;

    expect(await cache.get('D:/repo0')).toEqual(parsed(9));
  });

  it('still resolves the original caller with the value its own fetch returned', async () => {
    const { exec, settles } = deferredExec();
    const cache = new GitSyncStatusCache(() => 0, exec);

    const inFlight = cache.get('D:/repo');
    cache.invalidate('D:/repo');
    settles[0]({ stdout: status(3) });

    // Quiet absence is the contract: dropping the entry must not make an
    // outstanding get() hang or throw.
    await expect(inFlight).resolves.toEqual(parsed(3));
  });
});
