import type { Page } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';
import { resizeWindowPage, restoreResizedPage } from '../viewportSize';

const SIZE = { width: 900, height: 600 };

function fakePage() {
  const sessions: { send: ReturnType<typeof vi.fn>; detach: ReturnType<typeof vi.fn> }[] = [];
  const newCDPSession = vi.fn(async () => {
    const session = { send: vi.fn(async () => ({})), detach: vi.fn(async () => undefined) };
    sessions.push(session);
    return session;
  });
  return { page: { context: () => ({ newCDPSession }) } as unknown as Page, sessions };
}

describe('resizeWindowPage', () => {
  it('keeps one session per page and the display ratio', async () => {
    const { page, sessions } = fakePage();
    await resizeWindowPage(page, { width: 1, height: 1 });
    await resizeWindowPage(page, SIZE);
    expect(sessions).toHaveLength(1);
    expect(sessions[0].send).toHaveBeenLastCalledWith('Emulation.setDeviceMetricsOverride', {
      ...SIZE,
      deviceScaleFactor: 0,
      mobile: false,
    });
  });

  it('opens a new session when the held one is gone, on resize and on restore', async () => {
    const { page, sessions } = fakePage();
    await resizeWindowPage(page, SIZE);
    sessions[0].send.mockRejectedValue(new Error('Target page, context or browser has been closed'));
    await resizeWindowPage(page, SIZE);
    expect(sessions).toHaveLength(2);
    sessions[1].send.mockRejectedValue(new Error('Session closed'));
    expect(await restoreResizedPage(page)).toEqual(SIZE);
    expect(sessions).toHaveLength(3);
  });

  it('restores nothing on a page that was never resized', async () => {
    expect(await restoreResizedPage(fakePage().page)).toBeNull();
  });
});
