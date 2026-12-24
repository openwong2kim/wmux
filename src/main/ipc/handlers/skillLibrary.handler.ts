// ─── The owner's own skills — the main window's list, pick, keep, remove ───
//
// (main/factory/skillLibrary.ts.) Main window only. Every path comes from
// main's own native dialog: the renderer never sends a path or a skill's
// text. What was read waits in main under a token bound to the window.

import { dialog, ipcMain, type BrowserWindow, type OpenDialogOptions } from 'electron';
import { BOT_SKILL_IPC, type BotSkillsOverview, type SkillKeepResult, type SkillLibraryResult, type SkillOverviewResult, type SkillPickResult } from '../../../shared/botSkill';
import { SkillDrafts, readSkillSource, type SkillLibrary } from '../../factory/skillLibrary';
import { isMainWindowSender } from '../mainWindowSender';
import { wrapHandler } from '../wrapHandler';

export interface SkillLibraryDeps {
  library: () => SkillLibrary | null;
  overview: () => BotSkillsOverview[] | Promise<BotSkillsOverview[]>;
  pick?: (win: BrowserWindow | null, what: 'file' | 'folder') => Promise<string | null>;
  drafts?: SkillDrafts;
}

const DENIED = { ok: false as const, error: 'only the wmux window may do this' };
const NOT_STARTED = { ok: false as const, error: 'skills are not running yet' };

async function pickInDialog(win: BrowserWindow | null, what: 'file' | 'folder'): Promise<string | null> {
  const { harnessPath } = await import('./botPackage.handler');
  const harness = harnessPath('WMUX_TEST_SKILL_PATH');
  if (harness) return harness;
  const opts: OpenDialogOptions = what === 'folder'
    ? { title: 'Add a skill from a folder', properties: ['openDirectory'] }
    : { title: 'Add a skill from a file', properties: ['openFile'], filters: [{ name: 'SKILL.md', extensions: ['md'] }] };
  const r = win && !win.isDestroyed() ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
  return r.canceled ? null : r.filePaths[0] ?? null;
}

export function registerSkillLibraryIpc(getWindow: () => BrowserWindow | null, deps: SkillLibraryDeps): () => void {
  const drafts = deps.drafts ?? new SkillDrafts();
  const channels = [BOT_SKILL_IPC.overview, BOT_SKILL_IPC.library, BOT_SKILL_IPC.libraryPick, BOT_SKILL_IPC.libraryKeep, BOT_SKILL_IPC.libraryRemove];
  for (const c of channels) ipcMain.removeHandler(c);
  const handle = <R>(channel: string, run: (lib: SkillLibrary, req: Record<string, unknown>, sender: number) => R | Promise<R>): void => {
    ipcMain.handle(channel, wrapHandler(channel, async (e, req: unknown) => {
      if (!isMainWindowSender(e, getWindow())) return DENIED;
      const lib = deps.library();
      if (!lib) return NOT_STARTED;
      try {
        return await run(lib, (req && typeof req === 'object' ? req : {}) as Record<string, unknown>, e.sender.id);
      } catch (err) {
        console.warn(`[factory] ${channel}: ${String(err)}`);
        return { ok: false, error: 'The request failed.' };
      }
    }));
  };
  handle<SkillOverviewResult>(BOT_SKILL_IPC.overview, async () => ({ ok: true, bots: await deps.overview() }));
  handle<SkillLibraryResult>(BOT_SKILL_IPC.library, (lib) => ({ ok: true, skills: lib.list(), ...(lib.unread > 0 ? { unread: lib.unread } : {}) }));
  handle<SkillPickResult>(BOT_SKILL_IPC.libraryPick, async (lib, req, sender) => {
    const picked = await (deps.pick ?? pickInDialog)(getWindow(), req.what === 'folder' ? 'folder' : 'file');
    if (!picked) return { ok: false, error: 'Nothing was picked.', cancelled: true };
    const r = await readSkillSource(picked);
    if (!r.ok) return r;
    const { files, ...rest } = r.draft;
    const had = lib.byName(rest.name);
    return {
      ok: true,
      draft: {
        ...rest, token: drafts.hold(r.draft, sender),
        files: [{ name: 'SKILL.md', content: files.content }, ...files.references].map((f) => ({ ...f, bytes: Buffer.byteLength(f.content, 'utf8') })),
        ...(had ? { replaces: had.version } : {}),
      },
    };
  });
  handle<SkillKeepResult>(BOT_SKILL_IPC.libraryKeep, (lib, req, sender) => {
    const d = drafts.get(req.token, sender);
    if (!d) return { ok: false, error: 'This was read too long ago. Pick the skill again.' };
    const r = lib.keep(d, req.description);
    if (r.ok) drafts.drop(req.token as string);
    return r;
  });
  handle<SkillLibraryResult>(BOT_SKILL_IPC.libraryRemove, (lib, req) => (lib.remove(req.id) ? { ok: true, skills: lib.list() } : { ok: false, error: 'The skill could not be removed.' }));
  return () => { for (const c of channels) ipcMain.removeHandler(c); };
}
