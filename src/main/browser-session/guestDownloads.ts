// Downloads an agent's step begins in an ordinary in-app browser tab.
//
// Left alone, Electron asks where to save one, in a box on the person's screen
// that nobody there asked for. So it is stopped, the agent hears it with its
// answer, and the tab says it. One a person begins goes on as in any browser.
//
// A click of an agent's and a person's look the same to the page and to
// Electron (measured), so the time tells: what begins while an agent's action
// runs on the tab, or just after it with no input of a person's in between, is
// the agent's. A file the page shows (a PDF) is no download.
import type { Session, WebContents } from 'electron';
import { flattenAgentText } from '../../shared/assistantPreview';

/** A server often takes a moment before it answers a click with a file. */
export const AFTER_ACTION_MS = 2_000;
/** A new tab opened at a file never loads a page, so nothing says which tab it
 *  is: known by its address, for as long as a slow server may take. */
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
  private readonly tabs = new Map<string, { actions: number; endedAt: number; personAt: number }>();
  private readonly sessions = new WeakSet<Session>();
  /** Addresses agents had new tabs opened at. */
  private opened: Array<{ url: string; at: number }> = [];

  constructor(private readonly deps: GuestDownloadsDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private tab(surfaceId: string) {
    let tab = this.tabs.get(surfaceId);
    if (!tab) this.tabs.set(surfaceId, tab = { actions: 0, endedAt: -Infinity, personAt: -Infinity });
    return tab;
  }

  /** How many actions of agents run on the tab now. */
  noteActions(surfaceId: string, actions: number): void {
    const tab = this.tab(surfaceId);
    if (tab.actions > 0 && actions === 0) tab.endedAt = this.now();
    tab.actions = actions;
  }

  /** Call before an agent's new tab is opened. */
  noteOpening(url: string): void {
    const now = this.now();
    this.opened = [...this.opened.filter((o) => now - o.at < OPENING_MS), { url: plainUrl(url), at: now }];
  }

  /** Call once for each page a tab gets. */
  watch(surfaceId: string, page: WebContents): void {
    page.on('input-event', (_event, input) => {
      if (!INPUT.has(input.type)) return;
      const tab = this.tab(surfaceId);
      if (tab.actions === 0) tab.personAt = this.now();
    });
    this.watchSession(page.session);
  }

  /** Call for each new page, before it loads anything. */
  watchSession(session: Session): void {
    if (this.sessions.has(session)) return;
    this.sessions.add(session);
    session.on('will-download', (event, item, from) => {
      // Refused already: a bot's own tab (botBrowserSession.ts).
      if (!from || event.defaultPrevented) return;
      const id = this.deps.tabOf(from);
      if (!(id ? this.agentBegan(id) : this.agentOpened(item.getURLChain()[0]))) return;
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

  /** Each opening counts once. */
  private agentOpened(url: string | undefined): boolean {
    const at = url === undefined ? -1 : this.opened.findIndex((o) => o.url === plainUrl(url) && this.now() - o.at < OPENING_MS);
    if (at >= 0) this.opened.splice(at, 1);
    return at >= 0;
  }

  private agentBegan(surfaceId: string): boolean {
    if (this.deps.askedFor(surfaceId) || this.deps.personHas(surfaceId)) return false;
    const { actions, endedAt, personAt } = this.tab(surfaceId);
    return actions > 0 || (personAt <= endedAt && this.now() - endedAt < AFTER_ACTION_MS);
  }
}
