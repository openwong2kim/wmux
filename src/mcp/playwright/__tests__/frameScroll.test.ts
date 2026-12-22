import { afterEach, describe, expect, it, vi } from 'vitest';
import { scrollFrameTarget } from '../frameScroll';

afterEach(() => vi.useRealTimers());

describe('scrollFrameTarget', () => {
  it('gives up after a second on a frame that never answers', async () => {
    vi.useFakeTimers();
    const done = vi.fn();
    void scrollFrameTarget({ evaluate: () => new Promise(() => undefined) }).then(done);
    await vi.advanceTimersByTimeAsync(900);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(done).toHaveBeenCalled();
  });

  it('leaves a failure to the call that follows', async () => {
    await expect(scrollFrameTarget({ evaluate: async () => { throw new Error('detached'); } })).resolves.toBeUndefined();
  });
});
