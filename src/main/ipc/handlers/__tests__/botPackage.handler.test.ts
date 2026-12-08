// The bot file IPC: a test harness's file for main's open and save dialogs
// is honoured only on an isolated instance launched with the harness
// opt-in; every other instance shows the dialog. Add takes its token once.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createBotPackageHandlers, harnessPath } from '../botPackage.handler';

const { showOpenDialog, showSaveDialog } = vi.hoisted(() => ({
  showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] as string[] })),
  showSaveDialog: vi.fn(async () => ({ canceled: true, filePath: undefined as string | undefined })),
}));
vi.mock('electron', () => ({ dialog: { showOpenDialog, showSaveDialog } }));
vi.mock('../../mainWindowSender', () => ({ isMainWindowSender: () => true }));


describe('the test harness file', () => {
  const file = '/tmp/bot.wmuxbot';

  it('is ignored on a normal instance, the default one and a portable copy', () => {
    expect(harnessPath('WMUX_TEST_BOT_FILE', { WMUX_TEST_BOT_FILE: file }, '-verify-x')).toBeNull();
    expect(harnessPath('WMUX_TEST_BOT_FILE', { WMUX_TEST_BOT_FILE: file, WMUX_TEST_CDP_PORT: '1' }, '')).toBeNull();
    expect(harnessPath('WMUX_TEST_BOT_FILE', { WMUX_TEST_BOT_FILE: file, WMUX_TEST_CDP_PORT: '1' }, '-portable')).toBeNull();
    expect(harnessPath('WMUX_TEST_BOT_SAVE', { WMUX_TEST_BOT_SAVE: 'relative.wmuxbot', WMUX_TEST_CDP_PORT: '1' }, '-verify-x')).toBeNull();
  });

  it('is honoured only on an isolated instance with the opt-in', () => {
    expect(harnessPath('WMUX_TEST_BOT_FILE', { WMUX_TEST_BOT_FILE: file, WMUX_TEST_CDP_PORT: '1' }, '-verify-x')).toBe(file);
  });
});

describe('the handlers', () => {
  beforeEach(() => {
    showOpenDialog.mockClear();
    showSaveDialog.mockClear();
  });

  it('show the open dialog on a normal instance even with the harness variable set', async () => {
    const saved = { ...process.env };
    process.env.WMUX_TEST_BOT_FILE = '/tmp/bot.wmuxbot';
    delete process.env.WMUX_TEST_CDP_PORT;
    try {
      const h = createBotPackageHandlers(() => null);
      const r = await h.importPick({ sender: { id: 1 } });
      expect(showOpenDialog).toHaveBeenCalledTimes(1);
      expect(r).toMatchObject({ ok: false, code: 'cancelled' });
    } finally {
      process.env = saved;
    }
  });

  it('refuse an Add whose preview expired or was already used', async () => {
    const h = createBotPackageHandlers(() => null, { store: () => null });
    expect(await h.importBot({ sender: { id: 1 } }, { token: 'nope', workspaceId: 'ws-1' })).toMatchObject({ ok: false, code: 'expired' });
  });
});
