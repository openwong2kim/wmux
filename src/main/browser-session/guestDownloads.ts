// Downloads an agent's step begins in an ordinary in-app browser tab.
//
// Left alone, Electron asks where to save one, in a box on the person's screen
// that nobody there asked for. So it is stopped, the agent hears it with its
// answer, and the tab says it. One a person begins goes on as in any browser.
//
// A click of an agent's and a person's look the same to the page and to
// Electron (measured), so the time tells: what begins while a step of an agent's
// runs on the tab (a click, a key, a navigation, a script; not a look at the
// page), or just after it with no input of a person's in between, is the
// agent's. A file the page shows (a PDF) is no download.
import type { Session, WebContents } from 'electron';
import { flattenAgentText } from '../../shared/assistantPreview';

/** A server often takes a moment before it answers a click with a file. */
export const AFTER_STEP_MS = 2_000;
/** A tab an agent opens at a file: no step runs on it, and a new one may not be
 *  known yet. Known by its address, for as long as a slow server may take. */
const OPENING_MS = 30_000;
const NAME_MAX = 80;

export interface StoppedDownload {
  /** Page-controlled text, one plain line. */
  name: string;
  /** Where it came from; '' for one the page made itself. */
  host: string;
}

export interface GuestDownloadsDeps {
  /** The tab a page is in, when it is one these rules are for. */
  tabOf: (page: WebContents) => string | undefined;
  /** A download tool is at work on the tab: its download is the one asked for. */
  askedFor: (surfaceId: string) => boolean;
  /** A person has the tab: they took it over, or do a step the agent asked of them. */
  personHas: (surfaceId: string) => boolean;
  /** No `surfaceId`: a new tab that has loaded nothing yet. */
  stopped: (surfaceId: string | undefined, page: WebContents, download: StoppedDownload) => void;
  now?: () => number;
}

const INPUT: ReadonlySet<string> = new Set(['mouseDown', 'rawKeyDown', 'keyDown', 'touchStart', 'gestureTap']);

const plainUrl = (url: string): string => {
  try { return new URL(url).href; } catch { return url; }
};

export class GuestDownloads {
  /** `after`: nothing of a person's came since the last step ended. */
  private readonly tabs = new Map<string, { steps: number; endedAt: number; after: boolean }>();
  private readonly sessions = new WeakSet<Session>();
  /** Pages that have shown something. */
  private readonly shown = new WeakSet<WebContents>();
  /** Addresses agents had tabs opened at; `surfaceId`: in a tab that was there. */
  private opened: Array<{ url: string; at: number; surfaceId?: string }> = [];

  constructor(private readonly deps: GuestDownloadsDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private tab(surfaceId: string) {
    let tab = this.tabs.get(surfaceId);
    if (!tab) this.tabs.set(surfaceId, tab = { steps: 0, endedAt: -Infinity, after: false });
    return tab;
  }

  /** A step of an agent's begins on the tab; call the answer when it ended. */
  beginStep(surfaceId: string): () => void {
    const tab = this.tab(surfaceId);
    tab.steps++;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      tab.steps--;
      tab.endedAt = this.now();
      tab.after = true;
    };
  }

  /** A person did something for the tab outside its page: its address, Reload. */
  personActs(surfaceId: string): void {
    this.tab(surfaceId).after = false;
    this.opened = this.opened.filter((o) => o.surfaceId !== surfaceId);
  }

  /** Call before a tab is opened at `url` for an agent, or the tab `surfaceId`
   *  taken there; call the answer when it was not. */
  noteOpening(url: string, surfaceId?: string): () => void {
    const now = this.now();
    const opening = { url: plainUrl(url), at: now, ...(surfaceId !== undefined && { surfaceId }) };
    this.opened = [...this.opened.filter((o) => now - o.at < OPENING_MS), opening];
    return () => { this.opened = this.opened.filter((o) => o !== opening); };
  }

  /** Call once for each page a tab gets. */
  watch(surfaceId: string, page: WebContents): void {
    page.on('input-event', (_event, input) => {
      if (!INPUT.has(input.type)) return;
      // During a step the input is the agent's own.
      if (this.tab(surfaceId).steps === 0) this.personActs(surfaceId);
    });
    this.watchSession(page.session);
  }

  /** Call for each new page, before it loads anything. */
  watchPage(page: WebContents): void {
    page.on('did-navigate', (_event, url) => { if (url !== 'about:blank') this.shown.add(page); });
    this.watchSession(page.session);
  }

  private watchSession(session: Session): void {
    if (this.sessions.has(session)) return;
    this.sessions.add(session);
    session.on('will-download', (event, item, from) => {
      // Refused already: a bot's own tab (botBrowserSession.ts).
      if (!from || event.defaultPrevented) return;
      const id = this.deps.tabOf(from);
      if (id && (this.deps.askedFor(id) || this.deps.personHas(id))) return;
      if (!this.agentOpened(item.getURLChain()[0], id, from) && !(id && this.agentBegan(id))) return;
      event.preventDefault();
      let host = '';
      try { host = new URL(item.getURL()).host; } catch { /* none to name */ }
      const name = Array.from(flattenAgentText(item.getFilename()).replace(/["\p{Cf}]/gu, ''));
      this.deps.stopped(id, from, { name: name.length > NAME_MAX ? `${name.slice(0, NAME_MAX - 1).join('')}…` : name.join(''), host });
    });
  }

  forget(surfaceId: string): void {
    this.tabs.delete(surfaceId);
  }

  /** Each opening counts once, in the tab it named, else in one that has shown
   *  nothing yet: the same address in another tab is a person's. */
  private agentOpened(url: string | undefined, id: string | undefined, page: WebContents): boolean {
    const at = url === undefined ? -1 : this.opened.findIndex((o) => o.url === plainUrl(url) && this.now() - o.at < OPENING_MS
      && (o.surfaceId !== undefined && id !== undefined ? o.surfaceId === id : !this.shown.has(page)));
    if (at >= 0) this.opened.splice(at, 1);
    return at >= 0;
  }

  private agentBegan(surfaceId: string): boolean {
    const { steps, endedAt, after } = this.tab(surfaceId);
    return steps > 0 || (after && this.now() - endedAt < AFTER_STEP_MS);
  }
}
