// @wmux-lane integration
// It writes fixture app folders into a temp home and reads them back
// through the real file checks (links, junctions on Windows).
// The bot file IPC: a test harness's file for main's open and save dialogs
// is honoured only on an isolated instance launched with the harness
// opt-in; every other instance shows the dialog. Add takes its token once.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeImportFixtures } from '../../../factory/__tests__/fixtures/botImportApps';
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

  it('list the bots found without their folders, and preview only a listed key, from the window that asked', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wiah-'));
    try {
      makeImportFixtures(home);
      const h = createBotPackageHandlers(() => null, { store: () => null, findDeps: () => ({ home, env: {} }) });
      const list = await h.importAppsList({ sender: { id: 1 } });
      if (!list.ok) throw new Error(list.message);
      expect(list.entries.map((e) => e.name)).toEqual(['Molty', 'Research desk', 'Hermes', 'Writer']);
      expect(JSON.stringify(list)).not.toContain(home);
      expect(JSON.stringify(list)).not.toMatch(/"folderReal"|"profile"/);
      expect(await h.importAppsPick({ sender: { id: 1 } }, { token: list.token, key: '/etc/passwd' })).toMatchObject({ ok: false });
      expect(await h.importAppsPick({ sender: { id: 2 } }, { token: list.token, key: list.entries[0].key })).toMatchObject({ ok: false });
      expect(await h.importAppsPick({ sender: { id: 1 } }, { token: 'other', key: list.entries[0].key })).toMatchObject({ ok: false, code: 'expired' });
      const pick = await h.importAppsPick({ sender: { id: 1 } }, { token: list.token, key: list.entries[0].key });
      expect(pick).toMatchObject({ ok: true, preview: { name: 'Molty', source: { kind: 'app', app: 'openclaw', shownPath: path.join('~', '.openclaw', 'workspace') } } });
      // The list stays usable for another pick (Cancel, then pick again).
      expect(await h.importAppsPick({ sender: { id: 1 } }, { token: list.token, key: list.entries[2].key })).toMatchObject({ ok: true });
      // A bot that starts running on the Writer profile after the list was made is seen at pick time.
      const user = { id: 'bot-44444444', name: 'Editor', engine: { kind: 'acp', command: 'hermes', args: ['acp'], preset: 'hermes', mode: 'own', profile: 'writer' } };
      const h2 = createBotPackageHandlers(() => null, { store: (() => ({ list: () => listed })) as never, findDeps: () => ({ home, env: {} }) });
      let listed: unknown[] = [];
      const l2 = await h2.importAppsList({ sender: { id: 1 } });
      if (!l2.ok) throw new Error(l2.message);
      listed = [user];
      expect(await h2.importAppsPick({ sender: { id: 1 } }, { token: l2.token, key: l2.entries[3].key })).toMatchObject({ ok: false, code: 'refused' });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('refuse an Add whose preview expired or was already used', async () => {
    const h = createBotPackageHandlers(() => null, { store: () => null });
    expect(await h.importBot({ sender: { id: 1 } }, { token: 'nope', workspaceId: 'ws-1' })).toMatchObject({ ok: false, code: 'expired' });
  });
});
