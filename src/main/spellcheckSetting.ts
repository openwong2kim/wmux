// Settings › Language and updates "Spell check". On Windows and Linux,
// Chromium's spellchecker downloads Hunspell dictionaries for the UI language
// from a Google CDN; on macOS it uses the system's and downloads nothing.
// Off: every session, the ones that exist and the ones made later, has its
// spellchecker turned off, and new windows and browser pages are built with
// `spellcheck: false`, so no page asks for a dictionary. A page built while it
// was off keeps that until it is rebuilt: turning it back on reaches the open
// windows after a restart.
// The saved choice is read before the first window (main/index.ts), and the
// renderer mirrors later changes here (IPC.SPELLCHECK_ENABLED).
//
// Off also empties the session's dictionary list (Windows and Linux). The
// enabled flag alone does not stop the download: Electron builds a session's
// spellcheck service, and starts loading every listed dictionary, before
// `session-created` fires, and that load does not read the enabled flag. An
// empty list fills itself again at every launch (Electron writes the UI
// language back), so the list is emptied on every session as it is created,
// in the same task, ahead of the load's first asynchronous step. On macOS the
// system spellchecker is used and no dictionary is ever downloaded.

import { app, session, webContents } from 'electron';

let enabled = true;
let installed = false;

export function spellcheckEnabled(): boolean {
  return enabled;
}

interface SpellcheckSession {
  setSpellCheckerEnabled(on: boolean): void;
  setSpellCheckerLanguages?(languages: string[]): void;
  getSpellCheckerLanguages?(): string[];
}

/** A session's dictionary list from before it was emptied, to put back when
 *  spell check is turned on again in the same run. */
const listsBeforeOff = new WeakMap<SpellcheckSession, string[]>();

function applyTo(s: SpellcheckSession, on: boolean): void {
  if (process.platform !== 'darwin' && s.setSpellCheckerLanguages && s.getSpellCheckerLanguages) {
    const current = s.getSpellCheckerLanguages();
    if (!on) {
      if (current.length > 0) listsBeforeOff.set(s, current);
      if (current.length > 0) s.setSpellCheckerLanguages([]);
    } else if (current.length === 0) {
      // A session started with spell check off has an empty list until the
      // next launch, when Electron fills in the UI language again.
      const back = listsBeforeOff.get(s);
      if (back && back.length > 0) s.setSpellCheckerLanguages(back);
    }
  }
  s.setSpellCheckerEnabled(on);
}

/** The sessions alive now: the default one and every web contents' own. */
function liveSessions(): SpellcheckSession[] {
  const out = new Set<SpellcheckSession>();
  if (app.isReady()) out.add(session.defaultSession);
  for (const wc of webContents.getAllWebContents()) out.add(wc.session);
  return [...out];
}

/** Turn the spellchecker on or off in every session, now and from now on. */
export function setSpellcheckEnabled(on: boolean, sessions: SpellcheckSession[] = liveSessions()): void {
  enabled = on;
  for (const s of sessions) {
    try {
      applyTo(s, on);
    } catch (err) {
      console.warn(`[spellcheck] could not ${on ? 'enable' : 'disable'} a session: ${String(err)}`);
    }
  }
}

/** Start from the saved choice (null: none saved, stays on) and apply it to
 *  every session made from now on. Call before the first window. */
export function installSpellcheckSetting(saved: boolean | null): void {
  if (saved !== null) enabled = saved;
  if (installed) return;
  installed = true;
  app.on('session-created', (ses) => applyTo(ses, enabled));
  // After ready the default session already exists and emits nothing.
  if (app.isReady()) applyTo(session.defaultSession, enabled);
}
