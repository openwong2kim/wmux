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

import { app, session, webContents } from 'electron';

let enabled = true;
let installed = false;

export function spellcheckEnabled(): boolean {
  return enabled;
}

interface SpellcheckSession { setSpellCheckerEnabled(on: boolean): void }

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
      s.setSpellCheckerEnabled(on);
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
  app.on('session-created', (ses) => ses.setSpellCheckerEnabled(enabled));
  // After ready the default session already exists and emits nothing.
  if (app.isReady()) session.defaultSession.setSpellCheckerEnabled(enabled);
}
