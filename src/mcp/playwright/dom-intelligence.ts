import type { ElementHandle, Locator, Page } from 'playwright-core';
import type { JsonEvaluator } from './page-eval';
import { scopeOrRefuse } from '../connectionScope';
import {
  PASSWORD_FIELD_PREDICATE_JS,
  REDACTED_PASSWORD,
  getPasswordFieldBackendIds,
} from './redact';
import { ancestorContext } from '../../shared/browserReplay/actionTrace';
import { getDomFacts } from './ownAttributes';
import { HAS_SUBMENU_DOM_MARKER, buildHoverTriggerScanExpression } from './hoverSurfaces';
import {
  describeRetiredRef,
  nextRefFor,
  priorRefDescriptors,
  recordRefGeneration,
  recoveredRefNote,
  STABLE_REF_ASSIGNMENT_JS,
  uniqueDescriptorMatch,
  type RefDescriptor,
} from './refDescriptors';
import { queryPattern } from './queryPattern';
import { resolveByNode } from './nodeLookup';

// ---------------------------------------------------------------------------
// Shared interactive-element selector
// ---------------------------------------------------------------------------

/**
 * CSS selector for "interactive" elements that get a ref number in DOM-based
 * (RPC) snapshots. Shared between browser_snapshot's RPC fallback (inspection.ts)
 * and getSmartSnapshotViaEval so both tools number the SAME elements, each in
 * its own attribute (`data-wmux-ref`, SMART_REF_ATTRIBUTE). The numbering BASE
 * differs by design (browser_snapshot is 0-based; smart snapshot is 1-based to
 * match getSmartSnapshot / getLocatorByRef), so refs are not interchangeable
 * across the two tools — only the element set is.
 */
export const INTERACTIVE_SELECTOR =
  'a[href], button, summary, input:not([type="hidden"]), textarea, select, [role="button"], [role="link"], [role="textbox"], [role="checkbox"], [role="radio"], [role="combobox"], [role="searchbox"], [role="tab"], [role="option"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [contenteditable="true"]';

/**
 * DOM-based snapshot expression (single source of truth).
 *
 * Returns a self-contained IIFE string that, run in the page, tags every
 * INTERACTIVE_SELECTOR match with a 0-based `data-wmux-ref` and returns a text
 * listing (`[ref=N] tag "text"`). Two call sites share it:
 *   - browser_snapshot's RPC fallback (inspection.ts) — no Playwright Page.
 *   - generateSnapshot()'s root-only fallthrough (snapshot.ts) — via
 *     page.evaluate, when the a11y tree collapses on a background surface.
 *
 * The listing needs no layout (selector queries work on `display:none`
 * documents), which is exactly why it covers background surfaces where the
 * CDP accessibility tree returns root-only.
 *
 * `rootSelector` (optional) scopes the interactive query and heading listing
 * to the first matching element — the 100-element cap then applies within that
 * scope, which is the point: a scoped snapshot of a busy page surfaces the
 * region the agent cares about instead of the first 100 elements site-wide.
 * The stale-ref wipe stays document-wide so an out-of-scope element can never
 * retain a stale ref that collides with the fresh numbering.
 *
 * Stale-tag hygiene: prior `data-wmux-ref` attributes are removed before
 * re-numbering. Without this, a shrunk interactive set between two snapshots
 * would leave two elements sharing one ref, and resolveRef's `.first()`
 * data-attr fallback (snapshot.ts) could pick the wrong one.
 *
 * `stable` (optional) makes the numbering survive a re-listing: an element
 * whose descriptor matches one of the last few generations keeps its number and
 * only genuinely new elements take numbers after the previous maximum (#1355).
 * Without it the walk numbers from 0 exactly as it always did — opening a
 * dropdown then moved a link from ref 2 to ref 14 and invalidated the ref the
 * agent was holding. The assignment rule is shipped into the page as source
 * text from refDescriptors so the page and the caller cannot disagree about it.
 *
 * `withEntries` returns `{ text, entries }` instead of the bare listing, so the
 * caller can record what this generation's numbers meant. Callers that do not
 * ask keep the string return they always had.
 *
 * `filter: 'interactive'` drops the heading (h1–h3) listing so the output is
 * the ref listing alone — the DOM-path equivalent of stripNonInteractive on
 * the a11y path (issue #1066: the param used to be dropped silently here).
 * The `Page:`/`URL:` header always stays: the auto-diff URL guard in
 * inspection.ts parses the `URL: …` line out of this text.
 *
 * Frames: each frame element under the root (`iframe`, `frame`, `object`,
 * `embed`, `fencedframe`, the root itself, and those inside open shadow roots)
 * is listed after the interactive elements as one boundary line: its tag, its
 * name, the origin it points at, "contents not in this snapshot". It is read
 * from the element, so a cross-site frame is listed like any other. The line
 * starts with the tag, never the page's `role`, and the location is the origin
 * plus `/…` for a non-root path: paths, queries and credentials can carry
 * tokens. Kept under `filter: 'interactive'` too, since a frame may hold the
 * control the caller is after. At most FRAME_LINE_CAP lines, then one line
 * counting the rest.
 *
 * Page text: every page-derived string goes through pageText (C0/C1 controls
 * and bidi/format characters dropped, whitespace collapsed), so no page string
 * can start a line of its own, and a quoted frame name is escaped as well, so
 * it cannot close its quotes early.
 */
export interface DomSnapshotEntry {
  ref: number;
  role: string;
  name: string;
  /** DescribableElement.kindIndex. */
  kindIndex?: number;
}

export interface DomSnapshotPayload {
  text: string;
  entries: DomSnapshotEntry[];
}

export interface DomSnapshotExpressionOptions {
  filter?: 'interactive';
  /** List only what matches this text (queryPattern.ts), before the cap. */
  q?: string;
  /** Previous generations' descriptors + the first unspent number (#1355). */
  stable?: { prior: readonly RefDescriptor[]; nextRef: number };
  /** Return `{ text, entries }` rather than the listing text alone. */
  withEntries?: boolean;
  /**
   * List one frame's document, read in place on the RPC lane, with no page
   * header or frame list of its own (the caller labels the section). An
   * element `prior` describes (this document's refs from the last listing)
   * keeps its number; a new one is numbered on from `seed`, which is past
   * the surface's listing count and every frame ref still kept. The top
   * document's history is never offered here, so a frame cannot take a number
   * the top holds.
   */
  frame?: {
    seed: number;
    prior?: readonly RefDescriptor[];
    /** Epoch ms after which the listing returns null without touching the page. */
    notAfter?: number;
  };
}

/**
 * Read back what `buildDomSnapshotExpression({ withEntries: true })` returned.
 *
 * Tolerant of a bare string, because not every transport preserves an object:
 * the RPC bridge and some test doubles hand the listing back as text. Losing
 * the entries only costs the NEXT listing its stable numbering, which is what
 * the lane did before — a snapshot that reads as empty would be a regression.
 */
export function readDomSnapshotPayload(raw: unknown): DomSnapshotPayload {
  if (typeof raw === 'string') return { text: raw, entries: [] };
  const payload = raw as Partial<DomSnapshotPayload> | null | undefined;
  return {
    text: typeof payload?.text === 'string' ? payload.text : String(raw ?? ''),
    entries: Array.isArray(payload?.entries) ? payload.entries : [],
  };
}

/** Frame boundary lines per listing; the rest are counted on one line. */
export const FRAME_LINE_CAP = 50;

/** Ends every frame boundary line. */
export const FRAME_BOUNDARY_SUFFIX = '(contents not in this snapshot)';

/**
 * In-page helpers for page-derived text (see buildDomSnapshotExpression). The
 * controls dropped exclude tab and the line breaks, which collapse to a space
 * instead, so words either side of a newline stay apart.
 */
const PAGE_TEXT_JS = String.raw`
    const UNSAFE_CHARS = /[\u0000-\u0008\u000E-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
    const pageText = (s, max) => {
      const t = String(s == null ? '' : s).replace(UNSAFE_CHARS, '').replace(/\s+/g, ' ').trim();
      return max === undefined ? t : t.substring(0, max);
    };
    const quotedPageText = (s, max) => pageText(s, max).replace(/[\\"]/g, '\\$&');
`;

/** How many elements one DOM listing holds. */
export const LISTED_ELEMENT_CAP = 100;
/** Of those, how many an open list's or menu's items may take when it is cut. */
const LISTED_ITEM_CAP = 50;

/**
 * In-page helpers both DOM listings pick their elements with.
 *
 * What the page does not show (a closed menu, a field behind a button) is left
 * out, except what still works: a file input or a <select>, which upload and
 * select reach, and a button or link that keeps its place on the page and may
 * show once the pointer is there. Those are marked hidden. A hidden checkbox or
 * radio with a shown label is listed, and its number goes on the label. A
 * document with no layout of its own shows nothing at all, so nothing is left
 * out there: a background surface must still list (see above).
 *
 * `capListed` cuts to the cap. The first items of an open list or menu are kept
 * ahead of the rest: pages often put it at the very end of the document.
 *
 * `describe` numbers each element among ALL of its role and name, listed or
 * not, so that what is left out never moves another element's ref.
 */
const LISTED_ELEMENTS_JS = `
    const canTell = document.documentElement.getClientRects().length > 0 && typeof document.documentElement.checkVisibility === 'function';
    const seen = new Map();
    const isShown = (el) => {
      if (!canTell) return true;
      let shown = seen.get(el);
      if (shown === undefined) {
        shown = el.checkVisibility({ visibilityProperty: true });
        // display: contents has no box of its own, only its content's.
        if (!shown && getComputedStyle(el).display === 'contents') {
          const range = document.createRange();
          range.selectNodeContents(el);
          shown = range.getClientRects().length > 0;
        }
        seen.set(el, shown);
      }
      return shown;
    };
    const isItem = (el) => /^(option|menuitem)/.test(el.getAttribute('role') || '');
    const worksHidden = (el) => el.tagName === 'SELECT' || (el.tagName === 'INPUT' && el.type === 'file')
      || (!/^(INPUT|TEXTAREA)$/.test(el.tagName) && !el.isContentEditable && !isItem(el) && el.checkVisibility() && el.getClientRects().length > 0);
    let labels;
    const labelsOf = (el) => {
      if (!labels) {
        labels = new Map();
        for (const l of document.querySelectorAll('label')) if (l.control) labels.set(l.control, [...(labels.get(l.control) || []), l]);
      }
      return labels.get(el) || [];
    };
    // Where an element's number goes: itself, a label that stands in for it, or nowhere.
    const targetOf = (el) => {
      if (isShown(el) || worksHidden(el)) return el;
      if (el.tagName !== 'INPUT' || !/^(checkbox|radio)$/.test(el.type)) return null;
      return labelsOf(el).find((l) => isShown(l) && !l.matches(sel)) || null;
    };
    const stateOf = (el, target) => (target !== el ? 'by its label' : isShown(el) ? '' : 'hidden');
    const labelText = (el) => {
      const ids = (el.getAttribute('aria-labelledby') || '').split(/\\s+/).filter(Boolean);
      const named = ids.map((id) => document.getElementById(id)).filter(Boolean);
      const from = named.length > 0 ? named : labelsOf(el);
      return from.map((l) => {
        const own = l !== el && l.contains(el) ? el.textContent || '' : '';
        const t = l.textContent || '';
        return own ? t.replace(own, ' ') : t;
      }).join(' ').replace(/\\s+/g, ' ').trim();
    };
    const describe = (els, roleOf, nameOf) => {
      const totals = new Map();
      const out = els.map((el) => {
        const role = roleOf(el);
        const name = nameOf(el);
        const kind = role + '\\u0000' + name;
        const kindIndex = totals.get(kind) || 0;
        totals.set(kind, kindIndex + 1);
        return { el, target: targetOf(el), kind, role, name, kindIndex };
      });
      for (const d of out) d.kindTotal = totals.get(d.kind);
      return out;
    };
    const capListed = (list) => {
      const cap = ${LISTED_ELEMENT_CAP};
      if (list.length <= cap) return list;
      const items = list.filter((d) => isItem(d.el));
      const rest = list.filter((d) => !isItem(d.el));
      const keep = new Set(items.slice(0, ${LISTED_ITEM_CAP}));
      for (const d of [...rest.filter((r) => isShown(r.target)), ...rest, ...items]) {
        if (keep.size >= cap) break;
        keep.add(d);
      }
      return list.filter((d) => keep.has(d));
    };
`;

export function buildDomSnapshotExpression(
  rootSelector?: string,
  opts?: DomSnapshotExpressionOptions,
): string {
  const miss = `'No element matches selector: ' + rootSel`;
  const query = opts?.q ? queryPattern(opts.q) : null;
  return `(() => {
    const sel = ${JSON.stringify(INTERACTIVE_SELECTOR)};
    const rootSel = ${JSON.stringify(rootSelector ?? null)};
    const interactiveOnly = ${JSON.stringify(opts?.filter === 'interactive')};
    const withEntries = ${JSON.stringify(opts?.withEntries === true)};
    const assignStableRefs = (${STABLE_REF_ASSIGNMENT_JS});
    const frameSeed = ${JSON.stringify(opts?.frame ? opts.frame.seed : null)};
    const framePrior = ${JSON.stringify(opts?.frame?.prior ?? [])};
    const frameNotAfter = ${JSON.stringify(opts?.frame?.notAfter ?? null)};
    const prior = ${JSON.stringify(opts?.stable?.prior ?? [])};
    const seedNext = ${JSON.stringify(opts?.stable?.nextRef ?? 0)};
    ${PAGE_TEXT_JS}
    const root = rootSel ? document.querySelector(rootSel) : document;
    if (!root) return withEntries ? { text: ${miss}, entries: [] } : ${miss};
    // A read that runs after the caller stopped waiting must not stamp refs
    // nobody will be told about.
    if (frameNotAfter !== null && Date.now() > frameNotAfter) return null;
    ${LISTED_ELEMENTS_JS}
    const query = ${JSON.stringify(query && { regex: query.regex ?? null, literal: query.literal })};
    const queryRe = query && query.regex ? new RegExp(query.regex.source, query.regex.flags) : null;
    const matchesQuery = (t) => !query || (queryRe ? queryRe.test(t) : t.toLowerCase().includes(query.literal));
    const lineOf = ({ el, target }) => {
      const tag = el.tagName.toLowerCase();
      const role = pageText(el.getAttribute('role'));
      const text = pageText(el.textContent, 60);
      const label = pageText(el.getAttribute('aria-label'));
      const labelled = pageText(labelText(el), 60);
      const name = pageText(el.getAttribute('name'));
      const type = pageText(el.getAttribute('type'));
      const placeholder = pageText(el.getAttribute('placeholder'));
      const href = pageText(el.getAttribute('href'), 60);
      let desc = tag;
      if (type) desc += '[type=' + type + ']';
      if (role) desc += '[role=' + role + ']';
      if (name) desc += ' name="' + name + '"';
      if (label) desc += ' "' + label + '"';
      else if (text) desc += ' "' + text + '"';
      if (labelled && labelled !== label && labelled !== text) desc += ' label="' + labelled + '"';
      if (placeholder) desc += ' placeholder="' + placeholder + '"';
      if (href) desc += ' -> ' + href.substring(0, 60);
      const state = stateOf(el, target);
      if (state) desc += ' [' + state + ']';
      return desc;
    };
    // What q is matched against: the element's own words, whole, never the
    // listing's (a line has 'name=' in it, and room for 60 characters).
    const wordsOf = (el) => [
      el.tagName.toLowerCase(), labelText(el), el.textContent,
      ...['role', 'type', 'name', 'aria-label', 'placeholder', 'href'].map((a) => el.getAttribute(a)),
    ].map((t) => pageText(t)).filter(Boolean).join(' ');
    // The descriptor this lane identifies an element by. Only ever compared
    // against descriptors this same lane recorded, so the tag-name role and the
    // label-or-text name need agree with nothing else.
    const listable = describe(
      [...root.querySelectorAll(sel)],
      (el) => el.getAttribute('role') || el.tagName.toLowerCase(),
      (el) => (el.getAttribute('aria-label')
        || (el.textContent || '').trim()
        || el.getAttribute('placeholder')
        || el.getAttribute('name')
        || '').substring(0, 120),
    ).filter((d) => d.target && (!query || matchesQuery(wordsOf(d.el))));
    const interactives = capListed(listable);
    const headings = interactiveOnly ? [] : [...root.querySelectorAll('h1,h2,h3')].filter((h) => matchesQuery(pageText(h.textContent)));
    // Only now, with everything matched: a pattern stopped before this leaves
    // the numbers the caller holds where they are.
    document.querySelectorAll('[data-wmux-ref]').forEach(el => el.removeAttribute('data-wmux-ref'));
    // Hover triggers (hoverSurfaces.ts phase 1). This lane has no a11y tree to
    // annotate, so the marker goes on the listing line instead. Its own try:
    // the scan is an annotation, and a stylesheet that behaves unexpectedly
    // must not cost the caller the whole listing.
    let hoverTriggers;
    try {
      hoverTriggers = new Set(${buildHoverTriggerScanExpression({ elementsOnly: true })});
    } catch (e) {
      hoverTriggers = new Set();
    }
    const refs = frameSeed === null
      ? assignStableRefs(prior, seedNext, interactives).refs
      : assignStableRefs(framePrior, frameSeed, interactives).refs;
    interactives.forEach((d, i) => d.target.setAttribute('data-wmux-ref', String(refs[i])));
    const title = pageText(document.title);
    const url = location.href;
    const lines = frameSeed === null ? ['Page: ' + title, 'URL: ' + url, ''] : [];
    if (rootSel) lines.push('Scope: ' + rootSel, '');
    for (const h of headings) lines.push(h.tagName + ': ' + pageText(h.textContent, 80));
    if (frameSeed === null) lines.push('', 'Interactive elements (use ref number for click/fill/type):');
    interactives.forEach((d, i) => {
      let desc = '  [ref=' + refs[i] + '] ' + lineOf(d);
      if (hoverTriggers.has(d.el)) desc += ${JSON.stringify(HAS_SUBMENU_DOM_MARKER)};
      lines.push(desc);
    });
    if (query && interactives.length === 0) lines.push('  (no element matches q)');
    if (listable.length > interactives.length) {
      lines.push('  (+' + (listable.length - interactives.length) + ' more elements not listed: only ${LISTED_ELEMENT_CAP} fit; narrow with selector or q)');
    }
    // Where a frame points, as an origin: a path, query or credentials can
    // carry a token, and the boundary is all the caller needs.
    const FRAME_SELECTOR = 'iframe,frame,object,embed,fencedframe';
    const originOnly = (raw) => {
      let u;
      try { u = new URL(raw, document.baseURI); } catch (e) { return '(invalid location)'; }
      if (u.protocol === 'http:' || u.protocol === 'https:') return u.origin + (u.pathname && u.pathname !== '/' ? '/…' : '');
      if (u.protocol === 'about:') return 'about:' + pageText(u.pathname, 20);
      if (u.protocol === 'file:') return 'file:///…';
      return u.protocol;
    };
    // Where the frame is now when this document may read it (same origin),
    // else what it was told to load. A loading frame still reads about:blank.
    const frameLocation = (f) => {
      if (f.tagName === 'FENCEDFRAME') return 'opaque';
      let live = '';
      try {
        const w = f.contentWindow;
        live = w && typeof w.location.href === 'string' ? w.location.href : '';
      } catch (e) {
        live = '';
      }
      if (live && live !== 'about:blank') return originOnly(live);
      if (f.tagName === 'IFRAME' && f.hasAttribute('srcdoc')) return 'about:srcdoc';
      const raw = ((f.tagName === 'OBJECT' ? f.getAttribute('data') : f.getAttribute('src')) || '').trim();
      return raw ? originOnly(raw) : 'about:blank';
    };
    const frames = [];
    const collectFrames = (scope) => {
      for (const el of scope.querySelectorAll('*')) {
        if (el.matches(FRAME_SELECTOR)) frames.push(el);
        if (el.shadowRoot) collectFrames(el.shadowRoot);
      }
    };
    if (root !== document) {
      if (root.matches(FRAME_SELECTOR)) frames.push(root);
      if (root.shadowRoot) collectFrames(root.shadowRoot);
    }
    collectFrames(root);
    if (frames.length > 0 && frameSeed === null) {
      const frameCap = ${JSON.stringify(FRAME_LINE_CAP)};
      lines.push('', 'Frames (separate documents):');
      frames.slice(0, frameCap).forEach((f) => {
        const name = quotedPageText(f.getAttribute('aria-label') || f.getAttribute('title') || f.getAttribute('name'), 80);
        lines.push('  ' + f.tagName.toLowerCase() + (name ? ' "' + name + '"' : '') + ' -> ' + frameLocation(f)
          + ' ' + ${JSON.stringify(FRAME_BOUNDARY_SUFFIX)});
      });
      if (frames.length > frameCap) lines.push('  (+' + (frames.length - frameCap) + ' more frames not listed)');
    }
    const text = lines.join('\\n');
    if (!withEntries) return text;
    return {
      text,
      entries: interactives.map((d, i) => ({ ref: refs[i], role: d.role, name: d.name, kindIndex: d.kindIndex })),
    };
  })()`;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface IndexedElement {
  /**
   * Stable 1-based ref. On the Playwright/CDP lane the number is keyed on the
   * element's DOM node, so it survives insertions above it (see
   * SmartRefIdentity); on the RPC lane it is still the walk position.
   */
  ref: number;
  /** Accessibility role: button, link, textbox, etc. */
  role: string;
  /** Visible text or label */
  name: string;
  /** Current value for inputs */
  value?: string;
  /** aria-description if available */
  description?: string;
  /** Playwright locator string to find this element */
  locator: string;
  /**
   * Position among the same role+name population the snapshot saw, so
   * `getByRole(role, { name, exact: true }).nth(i)` picks the instance the ref
   * was numbered against. Zeroed on the RPC lane, whose locator is a CSS
   * selector that already names one element.
   */
  sameNameIndex: number;
  /** How many the page had of this role and name, listed or not (RPC lane). */
  kindTotal?: number;
  /** How many elements the snapshot listed with this role+name. */
  sameNameTotal: number;
  /**
   * The same pair over the whole ROLE population, ignoring names.
   *
   * An unnamed element cannot be located with a name filter, and
   * `getByRole(role)` with no filter counts the named siblings too — so the
   * name-keyed index is not an index into the population that locator returns.
   * Resolution uses this pair instead for an unnamed element (review ①).
   */
  roleIndex: number;
  roleTotal: number;
  /**
   * `role "name"` of the nearest named structural ancestor at snapshot time —
   * the same string the accessibility-lane snapshot mints (see
   * ancestorContext). `''` when nothing above it is named. The replay runner
   * uses it to stop a same-count swap of same-name elements (#1182); it is
   * never used to LOCATE the element. Absent on the RPC lane, which records no
   * ref axis to carry it.
   */
  context: string;
  /**
   * The element's own `attr=value` identifier — the same string, from the same
   * `DOM.getDocument` pass and the same ownAttributeLabel rule, that the
   * accessibility-lane snapshot stamps on its RefEntry. `''` when the element
   * carries none of the four attributes, and on the RPC lane.
   *
   * It is what tells two genuinely identical siblings apart, which `context`
   * cannot — they share a container. Verify-only: never used to LOCATE.
   */
  own: string;
}

export interface SmartSnapshot {
  url: string;
  title: string;
  elements: IndexedElement[];
  /** Truncated page text content */
  content: string;
  /** Elements left out past the listing's cap (the DOM route only). */
  omitted?: number;
}

export interface SmartSnapshotOptions {
  /** Maximum length for the page text content (default 3000) */
  maxContentLength?: number;
  /**
   * Surface the snapshot was requested for. Stored with the cache so a later
   * click on ANOTHER surface is refused rather than resolved against the wrong
   * page — one connection can drive several (review 7).
   */
  surfaceId?: string;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_MAX_CONTENT_LENGTH = 3000;

/** Roles considered interactive — elements with these roles get indexed */
const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'checkbox',
  'radio',
  'combobox',
  'listbox',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'searchbox',
  'slider',
  'spinbutton',
  'switch',
  'tab',
  'treeitem',
]);

// ---------------------------------------------------------------------------
// CDP Accessibility types (subset of fields we use)
// ---------------------------------------------------------------------------

interface CdpAXNode {
  nodeId: string;
  backendDOMNodeId?: number;
  role?: { type: string; value: string };
  name?: { type: string; value: string };
  value?: { type: string; value: string };
  description?: { type: string; value: string };
  childIds?: string[];
  ignored?: boolean;
}

// ---------------------------------------------------------------------------
// Element cache — the last smart snapshot, and what it was taken against
// ---------------------------------------------------------------------------

/**
 * The last smart snapshot this connection took, with everything a later
 * `browser_click({ smartRef })` needs to prove the ref still means what the
 * agent thinks it means.
 *
 * The page and surface are recorded because neither the ref number nor the
 * cache is scoped to one (review 7): ref numbers restart at 1 per Page, the
 * cache is per CONNECTION, and one connection can drive several surfaces and
 * tabs. Without them, snapshotting tab A and then clicking on tab B resolves
 * A's ref against B's DOM and reports success.
 *
 * A plain reference, not a WeakRef: the record is replaced wholesale by the
 * next smart snapshot and lives on the connection scope, so at most one closed
 * Page is held, and only until that connection snapshots again or goes away.
 * (WeakRef is also absent from the MCP build's ES2020 lib.)
 */
interface SmartSnapshotRecord {
  elements: IndexedElement[];
  /** The page the snapshot was taken on. Absent on the RPC lane. */
  page: Page | null;
  /** Surface the snapshot was taken on, when the caller named one. */
  surfaceId: string | undefined;
  /** identity.generation at capture time — which snapshot minted these refs. */
  generation: number;
  /** identity.documentEpoch at capture time. */
  documentEpoch: number;
}

const EMPTY_RECORD: SmartSnapshotRecord = {
  elements: [],
  page: null,
  surfaceId: undefined,
  generation: 0,
  documentEpoch: 0,
};

// Fallback store for single-child mode (no connection scope active). Under the
// broker each connection keeps its OWN cache on its AsyncLocalStorage scope so
// concurrent agents' smart refs never collide — see getElementCache/setElementCache.
let moduleElementCache: SmartSnapshotRecord = EMPTY_RECORD;

function getSnapshotRecord(): SmartSnapshotRecord {
  const scope = scopeOrRefuse('the smart snapshot cache');
  if (scope) return (scope.elementCache as SmartSnapshotRecord | undefined) ?? EMPTY_RECORD;
  return moduleElementCache;
}

function getElementCache(): IndexedElement[] {
  return getSnapshotRecord().elements;
}

function setSnapshotRecord(record: SmartSnapshotRecord): void {
  const scope = scopeOrRefuse('the smart snapshot cache');
  if (scope) scope.elementCache = record;
  else moduleElementCache = record;
}


// ---------------------------------------------------------------------------
// Smart-ref identity — refs keyed on the DOM node, not on the walk position
// ---------------------------------------------------------------------------

/**
 * Smart refs used to be a running 1-based count over the accessibility walk,
 * so one node inserted above an element renumbered it and everything after it:
 * replaying a ref from the previous smart snapshot clicked the neighbour, with
 * nothing to notice. It also kept browser_smart_snapshot from ever diffing —
 * a renumber rewrites near enough every line.
 *
 * Numbering off `backendDOMNodeId` — the id CDP keeps stable for a DOM node's
 * lifetime — makes an unchanged node keep its ref. This mirrors RefIdentity in
 * snapshot.ts, kept separate because the two number spaces are distinct (smart
 * refs are 1-based, browser_snapshot's are 0-based) and were never
 * interchangeable.
 *
 * Numbers are only ever handed out, never recycled, so a ref that named a
 * removed element can never come back pointing at a different one.
 *
 * One level, not the frameKey-keyed two-level map RefIdentity uses, because
 * this walk never leaves the main frame. `Accessibility.getFullAXTree` on a
 * page target stops AT the `<iframe>` element — `childIds: []`, the child
 * document's nodes simply absent, same-origin or not (measured on Chrome 141;
 * see IFRAME_ROLES in snapshot.ts). browser_snapshot reaches frame contents
 * only by grafting them with an explicit per-frame `getFullAXTree({ frameId })`,
 * which is why it needs the second level; this walk makes no such call, so
 * every backendDOMNodeId it ever sees was issued by one document. That is also
 * what keeps the sameNameIndex population and the `page.getByRole` population
 * the same set — both are main-frame-only.
 */
interface SmartRefIdentity {
  /** backendDOMNodeId → the smart ref that node was given. */
  byBackendId: Map<number, number>;
  /** Next unused ref number (1-based). */
  next: number;
  /** URL the number space belongs to; a different document restarts it. */
  url: string | undefined;
  /** Bumped once per snapshot. Names the snapshot a ref came from. */
  generation: number;
  /**
   * Bumped on every main-frame navigation, reload included.
   *
   * The URL alone cannot see a reload, a back/forward to the same URL, or a
   * re-submitted form: `smartDocumentKey` reads the same string on both sides
   * while the document underneath is new and its low backendDOMNodeIds would
   * be handed the refs of the old one (review ④). The epoch is what makes that
   * boundary visible — it also lands in the diff baseline's attrs key, so the
   * baseline for the old document can never be diffed against the new one.
   */
  documentEpoch: number;
}

/**
 * How many remembered nodes the identity map may hold before it is trimmed (an
 * SPA that churns nodes forever would otherwise grow it without bound). `next`
 * is NOT rewound by any trim — recycling a number is exactly the confusion this
 * exists to prevent. See capSmartRefIdentity for the order a trim takes.
 */
const SMART_REF_IDENTITY_CAP = 5000;

const pageSmartRefIdentity = new WeakMap<Page, SmartRefIdentity>();

/** What the last smart snapshot on this page was taken against. */
interface SmartSnapshotStamp {
  generation: number;
  documentEpoch: number;
  url: string | undefined;
}

const pageSmartStamps = new WeakMap<Page, SmartSnapshotStamp>();

/** Pages already carrying the `framenavigated` listener below. */
const navigationHooked = new WeakSet<Page>();

/** Stable per-Page number, so a baseline key can name the page it describes. */
const pageIds = new WeakMap<Page, number>();
let nextPageId = 1;

function pageId(page: Page): number {
  const existing = pageIds.get(page);
  if (existing !== undefined) return existing;
  const id = nextPageId++;
  pageIds.set(page, id);
  return id;
}

/**
 * Identity of the exact document this page is showing, for the diff baseline's
 * attrs key.
 *
 * Two things the surface key alone cannot separate (review ④ and ⑦): a second
 * tab or surface on the same URL, whose listing is a different page entirely,
 * and a reload of the same URL, whose refs are a different number space. Both
 * come back as a different token, and an attrs mismatch drops the baseline —
 * so neither can be answered with "(no changes since previous snapshot)".
 */
export function smartPageToken(page: Page): string {
  const identity = pageSmartRefIdentity.get(page);
  return `p${pageId(page)}e${identity?.documentEpoch ?? 0}`;
}

/**
 * Descriptor-history key for the CDP smart lane.
 *
 * `smartPageToken` carries the page AND its document epoch, so a reload or a
 * navigation starts a fresh history rather than letting a ref from the old
 * document be recovered against the new one — which is the same boundary
 * resolveSmartRefLocator refuses outright.
 */
function smartDescriptorKey(page: Page, surfaceId: string | undefined): string {
  return `smart:${surfaceId ?? ''}:${smartPageToken(page)}`;
}

/** Descriptor-history key for the page-less RPC smart lane. */
function rpcSmartDescriptorKey(surfaceId: string | undefined): string {
  return `rpc-smart:${surfaceId ?? ''}`;
}

/**
 * Retire the number space when the page navigates, reload included.
 *
 * Playwright reports every main-frame commit here, which is the signal
 * `smartDocumentKey` cannot supply on its own. Attached once per page and
 * never removed: the listener outlives no more than the Page itself, and
 * `page.on` is absent on the RPC lane and on test doubles, so its absence is
 * tolerated rather than required.
 */
function hookNavigation(page: Page, identity: SmartRefIdentity): void {
  if (navigationHooked.has(page)) return;
  const on = (page as { on?: (event: string, fn: (frame: unknown) => void) => void }).on;
  if (typeof on !== 'function') return;
  navigationHooked.add(page);
  try {
    on.call(page, 'framenavigated', (frame: unknown) => {
      const main = (page as { mainFrame?: () => unknown }).mainFrame?.();
      if (main !== undefined && frame !== main) return;
      identity.byBackendId.clear();
      identity.documentEpoch++;
    });
  } catch {
    /* a page that cannot take a listener keeps the URL check alone */
  }
}

/**
 * The part of the URL that decides whether this is still the same document.
 *
 * Fragment dropped for the same reason as snapshot.ts's documentKey: a docs
 * page rewrites `location.hash` as you scroll, and counting that as a
 * navigation would retire every ref mid-flow. Kept local rather than imported
 * because snapshot.ts already imports this module — the reverse edge would
 * close a cycle.
 */
function smartDocumentKey(page: Page): string | undefined {
  let url: string | undefined;
  try {
    const raw = (page as { url?: () => string }).url?.();
    url = typeof raw === 'string' && raw.length > 0 ? raw : undefined;
  } catch {
    return undefined;
  }
  if (url === undefined) return undefined;
  const hash = url.indexOf('#');
  return hash === -1 ? url : url.slice(0, hash);
}

/**
 * Open a snapshot's number space, resetting it when the page has moved to a
 * different document (its backendDOMNodeIds mean nothing there). `next` is not
 * rewound on a document change: an agent still holding a ref from the old
 * document must not be handed whatever now sits at that number.
 */
function beginSmartRefGeneration(page: Page): SmartRefIdentity {
  const url = smartDocumentKey(page);
  let identity = pageSmartRefIdentity.get(page);
  if (!identity) {
    identity = { byBackendId: new Map(), next: 1, url, generation: 0, documentEpoch: 0 };
    pageSmartRefIdentity.set(page, identity);
  } else if (identity.url !== undefined && url !== undefined && identity.url !== url) {
    identity.byBackendId.clear();
  }
  identity.url = url;
  identity.generation++;
  hookNavigation(page, identity);
  return identity;
}

/**
 * Keep the identity map under SMART_REF_IDENTITY_CAP, in the order that costs
 * the least (review 9).
 *
 * Nothing is forgotten while the map fits, and remembering a node the current
 * walk did not see is the whole point of the map on this side of the cap: a
 * menu that closes and reopens, a tab panel that swaps out and back, a row
 * scrolled out of a virtualised list — each comes back to the ref it had, which
 * keeps it out of the diff and keeps a ref the agent is holding valid. An
 * earlier draft pruned to the walk on every snapshot and turned every one of
 * those round trips into a renumber.
 *
 * Over the cap, the entries this walk did not see have the least claim to the
 * space, so they go first; only if the live page ALONE still exceeds the cap is
 * the map dropped whole. That last case renumbers every live element at once —
 * loud, and correct: every outstanding ref goes stale rather than quietly
 * meaning something new, and `next` is never rewound, so no number is reused.
 *
 * A document boundary is a different question and keeps its own answer: every
 * backendDOMNodeId means nothing in a new document, so a changed URL and the
 * `framenavigated` hook clear the map outright.
 */
function capSmartRefIdentity(identity: SmartRefIdentity, seen: Set<number>): void {
  if (identity.byBackendId.size <= SMART_REF_IDENTITY_CAP) return;
  for (const backendId of [...identity.byBackendId.keys()]) {
    if (!seen.has(backendId)) identity.byBackendId.delete(backendId);
  }
  if (identity.byBackendId.size > SMART_REF_IDENTITY_CAP) identity.byBackendId.clear();
}

/** The smart ref for this node, minting one the first time we see it. */
function assignSmartRef(identity: SmartRefIdentity, backendDOMNodeId: number): number {
  const existing = identity.byBackendId.get(backendDOMNodeId);
  if (existing !== undefined) return existing;
  const ref = identity.next++;
  identity.byBackendId.set(backendDOMNodeId, ref);
  return ref;
}

/**
 * Record, per element, the populations resolution counts it against.
 *
 * resolveSmartRefLocator locates through `getByRole(...).nth(i)`, which is only
 * sound against the population the snapshot saw — a stable ref number says
 * nothing about where the element now sits in that population. Both pairs are
 * stored because the locator differs by whether the element has a name: see
 * IndexedElement.roleIndex.
 */
function finalizeSmartPopulations(elements: IndexedElement[]): void {
  // NUL-separated (review 8): neither a role nor a name can contain one, so no
  // role+name pair can be spelled two ways. A plain space let `button` + `a b`
  // and `button a` + `b` collide into a single population.
  const nameKey = (element: IndexedElement) => `${element.role}\u0000${element.name}`;
  const nameCounts = new Map<string, number>();
  const roleCounts = new Map<string, number>();
  for (const element of elements) {
    const byName = nameCounts.get(nameKey(element)) ?? 0;
    element.sameNameIndex = byName;
    nameCounts.set(nameKey(element), byName + 1);
    const byRole = roleCounts.get(element.role) ?? 0;
    element.roleIndex = byRole;
    roleCounts.set(element.role, byRole + 1);
  }
  for (const element of elements) {
    element.sameNameTotal = nameCounts.get(nameKey(element)) ?? 1;
    element.roleTotal = roleCounts.get(element.role) ?? 1;
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Escape special characters in a string for use inside a Playwright
 * locator expression (e.g. `getByRole('button', { name: '...' })`).
 */
function escapeLocatorName(name: string): string {
  return name.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/**
 * Build a Playwright locator string for a given role and name.
 *
 * If the name is empty, falls back to `getByRole('role')` without a
 * name filter. When duplicate names exist for the same role, callers
 * should use `.nth()` — but we provide the base locator here.
 */
function buildLocatorString(role: string, name: string): string {
  if (!name) {
    return `getByRole('${role}')`;
  }
  return `getByRole('${role}', { name: '${escapeLocatorName(name)}' })`;
}

/**
 * Recursively walk the CDP accessibility tree and collect interactive
 * elements into the provided array, assigning refs out of the page's identity
 * number space (see SmartRefIdentity).
 *
 * `seen` collects every backendDOMNodeId this walk numbered, so an over-cap
 * identity map can be trimmed back to the live page afterwards.
 */
function collectInteractiveElements(
  nodeMap: Map<string, CdpAXNode>,
  node: CdpAXNode,
  elements: IndexedElement[],
  passwordBackendIds: Set<number>,
  identity: SmartRefIdentity,
  seen: Set<number>,
  ownLabels: Map<number, string>,
  inheritedContext = '',
): void {
  const role = node.role?.value ?? 'none';
  const name = node.name?.value ?? '';

  // An ignored node contributes nothing itself, but we must still descend into
  // its children: Chrome hangs a chain of ignored "uninteresting" wrappers
  // (html → body → generic) directly under the RootWebArea, so returning early
  // here skipped the entire document. Same splice rule as buildTree() in
  // snapshot.ts — see the comment there for the measurement.
  //
  // A node with no backendDOMNodeId is passed over entirely (review 11). There
  // is nothing to key its ref on, so it drew a fresh number out of the space on
  // every single snapshot: the ref an agent read was never the ref the next
  // snapshot would print, and its line changed in every diff, which is exactly
  // the churn identity refs exist to stop. Listing an element the agent cannot
  // hold on to is worse than not listing it.
  if (!node.ignored && INTERACTIVE_ROLES.has(role) && node.backendDOMNodeId !== undefined) {
    const backendId = node.backendDOMNodeId;
    seen.add(backendId);
    const element: IndexedElement = {
      ref: assignSmartRef(identity, backendId),
      role,
      name,
      locator: buildLocatorString(role, name),
      // Where the element sits, not what it is: the same value the a11y lane
      // stamps, so a flow recorded here replays against a snapshot taken there.
      context: inheritedContext,
      // What it IS, for the case where where-it-sits cannot decide. Same
      // source and same rule as the a11y lane, for the same cross-lane reason.
      own: ownLabels.get(backendId) ?? '',
      // Filled in by finalizeSmartPopulations once the whole walk is known.
      sameNameIndex: 0,
      sameNameTotal: 0,
      roleIndex: 0,
      roleTotal: 0,
    };

    if (node.value?.value) {
      // A password field reports its name, role and ref as usual; only the
      // contents are withheld. Chrome pre-masks `type=password` here, but not a
      // `type=text` field marked autocomplete="new-password" — see redact.ts.
      element.value = passwordBackendIds.has(backendId) ? REDACTED_PASSWORD : node.value.value;
    }
    if (node.description?.value) {
      element.description = node.description.value;
    }

    elements.push(element);
  }

  // Recurse into children. An ignored wrapper contributes no context of its
  // own — ancestorContext returns the inherited value for it — so a named
  // container survives an ignored generic between it and the control.
  const childContext = ancestorContext(role, name, inheritedContext);
  if (node.childIds) {
    for (const childId of node.childIds) {
      const child = nodeMap.get(childId);
      if (child) {
        collectInteractiveElements(
          nodeMap, child, elements, passwordBackendIds, identity, seen, ownLabels, childContext,
        );
      }
    }
  }
}

/**
 * One walk of the page's accessibility tree, indexed.
 *
 * Split out of getInteractiveElements so the replay runner's population
 * recount can reuse it EXACTLY — a second, parallel counting walk would drift
 * from this one, and a count that disagrees with the one the recording was
 * made from is the whole defect being fixed. The caller supplies the ref
 * identity, which is what lets the recount use a scratch one and leave the
 * live smart-ref numbering untouched.
 */
async function walkInteractiveElements(
  page: Page,
  identity: SmartRefIdentity,
): Promise<{ elements: IndexedElement[]; seen: Set<number> }> {
  const client = await page.context().newCDPSession(page);
  try {
    const { nodes } = (await client.send('Accessibility.getFullAXTree' as any)) as {
      nodes: CdpAXNode[];
    };

    if (nodes.length === 0) return { elements: [], seen: new Set<number>() };

    // Password fields are identified DOM-side and matched to a11y nodes through
    // backendNodeId — the a11y node itself carries neither `type` nor
    // `autocomplete`. Same bridge snapshot.ts uses.
    const passwordBackendIds = await getPasswordFieldBackendIds(
      client as unknown as { send: (method: string, params?: unknown) => Promise<unknown> },
    );

    // The element's own identifying attribute, over the same bridge and from
    // the same shared helper snapshot.ts uses — a value read differently here
    // would stop every replay that crosses lanes (see IndexedElement.own).
    const { ownLabels } = await getDomFacts(
      client as unknown as { send: (method: string, params?: unknown) => Promise<unknown> },
    );

    // Build a map for quick lookup by nodeId
    const nodeMap = new Map<string, CdpAXNode>();
    for (const n of nodes) nodeMap.set(n.nodeId, n);

    const elements: IndexedElement[] = [];
    const seen = new Set<number>();
    collectInteractiveElements(
      nodeMap, nodes[0], elements, passwordBackendIds, identity, seen, ownLabels,
    );
    finalizeSmartPopulations(elements);
    return { elements, seen };
  } finally {
    await client.detach().catch(() => {
      /* best-effort cleanup */
    });
  }
}

/**
 * Fetch the full accessibility tree via CDP and return indexed interactive
 * elements.
 */
async function getInteractiveElements(page: Page): Promise<IndexedElement[]> {
  const identity = beginSmartRefGeneration(page);
  const { elements, seen } = await walkInteractiveElements(page, identity);
  capSmartRefIdentity(identity, seen);
  return elements;
}

/**
 * How many elements THIS lane's walk currently sees with `role` + `name`.
 *
 * The replay runner asks when a step whose axis was minted here reports a
 * changed same-name count: that count came from this uncapped walk, while the
 * number it was compared against came from browser_snapshot's depth-capped,
 * overflow-filtered ref map. The two enumerations need not agree on a page
 * that has not changed, and the disagreement stopped replays that nothing was
 * wrong with (#1179 review). Counting here puts both sides of the comparison
 * on the same measurement.
 *
 * A SCRATCH identity, deliberately: this is a measurement taken mid-replay,
 * not a snapshot the agent asked for, and numbering it into the page's live
 * ref space would renumber refs under an agent that is holding them. Nothing
 * about the page's smart-ref state is touched.
 *
 * Returns null when the walk cannot run at all, which the caller reads as "no
 * second opinion" and falls back to the count it already has.
 */
export async function countSmartNamedPopulation(
  page: Page,
  role: string,
  name: string,
): Promise<number | null> {
  try {
    const scratch: SmartRefIdentity = {
      byBackendId: new Map<number, number>(),
      next: 1,
      url: undefined,
      generation: 0,
      documentEpoch: 0,
    };
    const { elements } = await walkInteractiveElements(page, scratch);
    if (elements.length === 0) return null;
    return elements.filter((e) => e.role === role && e.name === name).length;
  } catch {
    return null;
  }
}

/**
 * Retrieve truncated page text content.
 */
async function getPageContent(page: Page, maxLength: number): Promise<string> {
  try {
    const text = await page.innerText('body');
    if (text.length <= maxLength) return text;
    return text.slice(0, maxLength) + '\n... (truncated)';
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Generate a "smart snapshot" of the page: a structured representation
 * containing only interactive elements (with 1-based ref indices) plus a
 * truncated text summary of the page content.
 *
 * The indexed elements are cached internally so that `getLocatorByRef()`
 * can resolve a ref number back to a Playwright locator string without
 * re-querying the page.
 */
export async function getSmartSnapshot(
  page: Page,
  options?: SmartSnapshotOptions,
): Promise<SmartSnapshot> {
  const maxContentLength = options?.maxContentLength ?? DEFAULT_MAX_CONTENT_LENGTH;

  const [url, title, elements, content] = await Promise.all([
    Promise.resolve(page.url()),
    page.title(),
    getInteractiveElements(page),
    getPageContent(page, maxContentLength),
  ]);

  // Stamp what these refs were minted against, so a later click can tell a
  // live ref from one the page has moved out from under.
  const identity = pageSmartRefIdentity.get(page);
  pageSmartStamps.set(page, {
    generation: identity?.generation ?? 0,
    documentEpoch: identity?.documentEpoch ?? 0,
    url: smartDocumentKey(page),
  });
  setSnapshotRecord({
    elements,
    page,
    surfaceId: options?.surfaceId,
    generation: identity?.generation ?? 0,
    documentEpoch: identity?.documentEpoch ?? 0,
  });
  // What these numbers MEAN, so a ref from a generation or two ago can still be
  // resolved through its descriptor when this snapshot no longer lists it
  // (#1355). Numbering itself is keyed on backendDOMNodeId on this lane and is
  // not touched by the history.
  recordRefGeneration(smartDescriptorKey(page, options?.surfaceId), 1, elements);

  return { url, title, elements, content };
}

/**
 * The page attribute the RPC lane stamps smart refs into. browser_snapshot
 * stamps its own numbers into `data-wmux-ref` and strips every one of those on
 * each scan; a separate attribute keeps the two counts from naming each
 * other's elements.
 */
export const SMART_REF_ATTRIBUTE = 'data-wmux-smart-ref';

/** The selector for the element the RPC lane's smart snapshot numbered `ref`. */
export function smartRefSelector(ref: number | string): string {
  return `[${SMART_REF_ATTRIBUTE}="${ref}"]`;
}

/** Whether a smart element's locator is the RPC lane's stamp rather than a getByRole snippet. */
function isSmartStampLocator(locator: string): boolean {
  return locator.startsWith(`[${SMART_REF_ATTRIBUTE}=`);
}

/**
 * DOM-based smart snapshot for the packaged-build RPC fallback (issue #105).
 *
 * When PlaywrightEngine.getPage() returns null, the CDP accessibility tree used
 * by getSmartSnapshot() is unavailable, so this derives the same SmartSnapshot
 * shape from a single injected DOM script over the RPC `browser.evaluate`
 * channel. Lower role fidelity than the AX tree (tag/role heuristic) — the
 * accepted packaged-mode degradation; the dev path keeps full fidelity.
 *
 * Refs on this lane are no longer positional walk order: they come from the
 * per-surface descriptor history (#1355), so an element still on the page keeps
 * the number it had and only a new one takes a number after the previous
 * maximum. The identity lives in this process, not in the page — the
 * SMART_REF_ATTRIBUTE stamp only makes a number locatable. It is not
 * browser_snapshot's `data-wmux-ref`, which that tool strips and renumbers on
 * every scan, so an interleaved browser_snapshot leaves these stamps alone.
 * Each scan here strips the previous smart stamps first, the page's own
 * included.
 *
 * Each interactive element is stamped with the SAME 1-based number, so:
 *   - RPC-mode click: browser_click({smartRef}) -> smartRefSelector(smartRef).
 *   - page-mode click after getPage() recovers: getLocatorByRef returns that
 *     selector, which page.locator() resolves against the stamps this
 *     snapshot left in the (same) webview DOM.
 * elementCache is populated for exactly that second case.
 */
export async function getSmartSnapshotViaEval(
  evaluate: JsonEvaluator,
  options?: SmartSnapshotOptions,
): Promise<SmartSnapshot> {
  const maxContentLength = Math.max(
    0,
    Math.floor(options?.maxContentLength ?? DEFAULT_MAX_CONTENT_LENGTH),
  );

  // Numbering survives a re-snapshot on this lane too (#1355): an element whose
  // descriptor matches one of the last generations keeps its number, and only a
  // genuinely new element takes one after the previous maximum. Positional
  // numbering was what moved a link from ref 2 to ref 14 when a dropdown opened.
  const descriptorKey = rpcSmartDescriptorKey(options?.surfaceId);
  const prior = priorRefDescriptors(descriptorKey, 1);
  const seedNext = nextRefFor(descriptorKey, 1);

  // Note: the selector, what is left out and the cap are browser_snapshot's
  // own DOM listing's (LISTED_ELEMENTS_JS); the stamp is not.
  const script = `(() => {
    const sel = ${JSON.stringify(INTERACTIVE_SELECTOR)};
    const max = ${maxContentLength};
    const isPasswordField = ${PASSWORD_FIELD_PREDICATE_JS};
    const redactedPassword = ${JSON.stringify(REDACTED_PASSWORD)};
    const attr = ${JSON.stringify(SMART_REF_ATTRIBUTE)};
    document.querySelectorAll('[' + attr + ']').forEach((el) => el.removeAttribute(attr));
    ${LISTED_ELEMENTS_JS}
    const roleFor = (el) => {
      const explicit = el.getAttribute('role');
      if (explicit) return explicit;
      const tag = el.tagName.toLowerCase();
      if (tag === 'a') return 'link';
      if (tag === 'button') return 'button';
      if (tag === 'select') return 'combobox';
      if (tag === 'textarea') return 'textbox';
      if (tag === 'input') {
        const t = (el.getAttribute('type') || 'text').toLowerCase();
        if (t === 'checkbox') return 'checkbox';
        if (t === 'radio') return 'radio';
        if (t === 'button' || t === 'submit' || t === 'reset') return 'button';
        return 'textbox';
      }
      if (el.getAttribute('contenteditable') === 'true') return 'textbox';
      return 'generic';
    };
    const nameFor = (el) => (el.getAttribute('aria-label')
      || labelText(el)
      || (el.textContent || '').trim()
      || el.getAttribute('placeholder')
      || el.getAttribute('name')
      || '').substring(0, 120);
    const assignStableRefs = (${STABLE_REF_ASSIGNMENT_JS});
    const listable = describe([...document.querySelectorAll(sel)], roleFor, nameFor).filter((d) => d.target);
    const listed = capListed(listable);
    // 1-based — matches getSmartSnapshot / getLocatorByRef.
    const assigned = assignStableRefs(${JSON.stringify(prior)}, ${JSON.stringify(seedNext)}, listed);
    const elements = listed.map(({ el, target, role, name, kindIndex, kindTotal }, i) => {
      const ref = assigned.refs[i];
      target.setAttribute(attr, String(ref));
      const out = { ref, role, name, kindIndex, kindTotal };
      // el.value is the plaintext for EVERY input type, password included —
      // this path has no a11y tree doing the masking for it (redact.ts).
      const val = el.value;
      if (typeof val === 'string' && val) {
        out.value = isPasswordField(el) ? redactedPassword : val;
      }
      const desc = el.getAttribute('aria-description');
      const state = stateOf(el, target);
      if (desc || state) out.description = desc || state;
      return out;
    });
    let content = (document.body && document.body.innerText) || '';
    if (content.length > max) content = content.slice(0, max) + '\\n... (truncated)';
    return { url: location.href, title: document.title, content, elements, omitted: listable.length - listed.length };
  })()`;

  const raw = (await evaluate(script)) as {
    url?: string;
    title?: string;
    content?: string;
    omitted?: number;
    elements?: Array<{ ref: number; role: string; name: string; kindIndex?: number; kindTotal?: number; value?: string; description?: string }>;
  } | null;

  const elements: IndexedElement[] = (raw?.elements ?? []).map((e) => ({
    ref: e.ref,
    role: e.role,
    name: e.name,
    ...(e.value !== undefined && { value: e.value }),
    ...(e.description !== undefined && { description: e.description }),
    ...(e.kindTotal !== undefined && { kindTotal: e.kindTotal }),
    locator: smartRefSelector(e.ref),
    // No named-ancestor pass on the RPC lane, and none is needed: this lane
    // records no ref axis (smartRefAxisEntry returns null for its locator).
    context: '',
    // Same reason: nothing on this lane carries a ref axis to verify.
    own: '',
    // The populations are unused on this lane: its locator is a CSS selector
    // naming one tagged element, so nothing counts a role or a name.
    sameNameIndex: 0,
    sameNameTotal: 1,
    roleIndex: 0,
    roleTotal: 1,
  }));

  // Cache so browser_click({smartRef}) resolves via the data attribute even if
  // getPage() flips null->page between this snapshot and the click. No page is
  // recorded: this lane has none, and the attribute selector is page-agnostic.
  setSnapshotRecord({
    elements,
    page: null,
    surfaceId: options?.surfaceId,
    generation: 0,
    documentEpoch: 0,
  });
  recordRefGeneration(descriptorKey, 1, raw?.elements ?? []);

  return {
    url: raw?.url ?? '',
    title: raw?.title ?? '',
    elements,
    content: raw?.content ?? '',
    ...(raw?.omitted ? { omitted: raw.omitted } : {}),
  };
}

/**
 * Look up the element carrying `ref` in the most recent smart snapshot.
 *
 * Keyed on the stored ref, NOT on `cache[ref - 1]`: identity refs are no
 * longer a dense 1..n range (a removed element retires its number for good),
 * so positional indexing would return the wrong element or nothing at all.
 */
export function getSmartElementByRef(ref: number): IndexedElement | null {
  return getElementCache().find((element) => element.ref === ref) ?? null;
}

/**
 * Every element the last smart snapshot listed, when that snapshot was taken on
 * `page`; empty otherwise. A record from another page — or from the RPC lane,
 * which has no page — says nothing about this one.
 */
export function listSmartElementsOnPage(page: Page): readonly IndexedElement[] {
  const record = getSnapshotRecord();
  return record.page === page ? record.elements : [];
}

/**
 * The same, but only when the smart snapshot was taken on `page`.
 *
 * For the ref-space hint in browser_type / browser_fill: "that number IS live
 * in the other ref space" is only true of the page the smart snapshot was taken
 * on. On any other page the record describes a different document, so the hint
 * would name an element the caller cannot reach and send them to the wrong
 * parameter. Same first check resolveSmartRefLocator makes, and for the same
 * reason.
 *
 * `record.page === null` is the RPC-lane snapshot, which is page-agnostic by
 * construction; there is nothing to disagree with, so it is allowed through.
 */
export function getSmartElementOnPage(ref: number, page: Page | null): IndexedElement | null {
  const record = getSnapshotRecord();
  if (record.page !== null && record.page !== page) return null;
  return record.elements.find((element) => element.ref === ref) ?? null;
}

/**
 * Look up a Playwright locator string by the ref number assigned during the
 * most recent smart snapshot.
 *
 * Returns `null` if no element carries that ref.
 */
/**
 * The surface the latest smart snapshot was taken on. A smartRef's stamp says
 * nothing about which surface's page carries it, so the RPC lane refuses a
 * click aimed at any other surface, as the page lane refuses another page.
 */
export function smartSnapshotSurface(): string | undefined {
  return getSnapshotRecord().surfaceId;
}

export function getLocatorByRef(ref: number): string | null {
  return getSmartElementByRef(ref)?.locator ?? null;
}

/**
 * Thrown instead of resolving a smart ref that can be shown not to name what
 * the caller thinks it names — the page navigated, the element is gone, the
 * click is aimed at another page, or the population the ref indexes into has
 * changed size.
 *
 * The sibling of snapshot.ts's StaleRefError, declared here rather than
 * imported because snapshot.ts already imports this module. browser_click
 * turns the message into its tool result, so the agent is told to re-snapshot
 * instead of being handed a silently substituted element.
 */
export class StaleSmartRefError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StaleSmartRefError';
  }
}

/** The way out a stale smart ref names. */
export const RESNAPSHOT = 'Run browser_smart_snapshot to get current refs.';

export interface ResolveSmartRefOptions {
  /**
   * Sink for anything the caller should pass on to the agent — today only the
   * "this ref came from an earlier snapshot" note (#1355). A sink rather than a
   * return value because the resolver's contract is the element, and every
   * existing caller that does not care keeps its one-line call.
   */
  notes?: string[];
  /** Most the lookup by node may take; it has a limit of its own. */
  timeout?: number;
}

/**
 * Resolve a smart ref to a live Playwright locator, or to the element itself
 * when only its node still leads to it (nodeLookup.ts).
 *
 * The two lanes store two different kinds of locator and only one of them is a
 * selector: the RPC lane's smartRefSelector(N) is CSS and goes straight to
 * `page.locator()`, while the CDP lane's `getByRole('button', { name: 'OK' })`
 * is a source snippet that `page.locator()` cannot parse at all. Rebuild the
 * latter through the real `getByRole` API, pinned with `.nth()` to the instance
 * the ref was numbered against.
 *
 * Every check here mirrors resolveRefViaAxMap in snapshot.ts, and for the same
 * reason: a stable ref number says the element has not been renumbered, not
 * that it is still there. Before this, a ref replayed after the page moved
 * resolved to whatever now sat at that index and reported a successful click
 * (review 2) — the older positional locator at least failed to parse.
 */
export async function resolveSmartRefLocator(
  page: Page,
  ref: number,
  options?: ResolveSmartRefOptions,
): Promise<Locator | ElementHandle> {
  const record = getSnapshotRecord();
  let element = record.elements.find((e) => e.ref === ref);
  let recovered = '';

  // Wrong page, whatever the ref says. Checked before anything else: on the
  // CDP lane the refs belong to ONE page, and every check below would
  // otherwise be run against a DOM the snapshot never saw (review 7).
  if (record.page !== null && record.page !== page) {
    throw new StaleSmartRefError(
      `smartRef=${ref} was taken on a different page than the one this click targets` +
        `${record.surfaceId ? ` (snapshot surface "${record.surfaceId}")` : ''}. ${RESNAPSHOT}`,
    );
  }

  const identity = pageSmartRefIdentity.get(page);
  const stamp = pageSmartStamps.get(page);
  if (stamp) {
    const liveUrl = smartDocumentKey(page);
    if (stamp.url !== undefined && liveUrl !== undefined && stamp.url !== liveUrl) {
      throw new StaleSmartRefError(
        `smartRef=${ref} is stale — the page navigated since snapshot #${stamp.generation} ` +
          `(${stamp.url} → ${liveUrl}). ${RESNAPSHOT}`,
      );
    }
    // Same URL, different document: a reload, a back/forward, or a re-submitted
    // form. The URL comparison above cannot see any of them (review 4).
    if (identity && identity.documentEpoch !== stamp.documentEpoch) {
      throw new StaleSmartRefError(
        `smartRef=${ref} is stale — the page reloaded since snapshot #${stamp.generation}, ` +
          `so its refs name elements that no longer exist. ${RESNAPSHOT}`,
      );
    }
  }

  if (!element) {
    // A ref the latest snapshot does not carry is not automatically a dead one
    // (#1355): the listing can have been re-cut around an element that never
    // moved. Look the number up in the descriptor history and see whether the
    // current listing holds exactly one element it can name. Exactly one is
    // acted on, with a note saying so; zero or several keep the stale error
    // below, because a guess between two look-alikes is worse than a refusal.
    const descriptorKey =
      record.page === null
        ? rpcSmartDescriptorKey(record.surfaceId)
        : smartDescriptorKey(page, record.surfaceId);
    const descriptor = describeRetiredRef(descriptorKey, ref);
    const match = descriptor ? uniqueDescriptorMatch(descriptor, record.elements) : null;
    if (match) {
      element = match;
      recovered = recoveredRefNote(ref, 'smartRef');
    }
  }

  if (!element) {
    // The number was handed out on this document but the latest snapshot does
    // not list it: the element it named is gone. The number is never reissued,
    // so retrying cannot help — only re-snapshotting can.
    if (identity && ref >= 1 && ref < identity.next) {
      throw new StaleSmartRefError(
        `smartRef=${ref} is stale — the element it named is no longer in the page snapshot ` +
          `(current snapshot #${identity.generation}). ${RESNAPSHOT}`,
      );
    }
    throw new StaleSmartRefError(`Element with smartRef=${ref} not found. ${RESNAPSHOT}`);
  }

  if (isSmartStampLocator(element.locator)) {
    // A stamp names its element only while exactly one carries it: a new
    // document has none, and cloneNode copies it (the click takes the first).
    const stamped = page.locator(element.locator);
    const matches = await stamped.count();
    if (matches === 0) {
      throw new StaleSmartRefError(`smartRef=${ref} is stale — the element it named is no longer in the page. ${RESNAPSHOT}`);
    }
    if (matches > 1) {
      throw new StaleSmartRefError(
        `smartRef=${ref} now names more than one element (the page copied it since the snapshot). ${RESNAPSHOT}`,
      );
    }
    if (recovered) options?.notes?.push(recovered);
    return stamped;
  }

  const role = element.role as Parameters<Page['getByRole']>[0];
  // `exact: true` (review 1): getByRole's name filter is substring- and
  // case-insensitive by default, so a ref for "Save" matched "Save draft" and
  // the index it was paired with then indexed into a population the snapshot
  // never counted.
  //
  // An unnamed element cannot use the name filter at all, and `getByRole(role)`
  // sweeps the named siblings too — so it is counted against the whole-role
  // population instead, which is the population that locator actually returns.
  const named = element.name.length > 0;
  const locator = named
    ? page.getByRole(role, { name: element.name, exact: true })
    : page.getByRole(role);
  const index = named ? element.sameNameIndex : element.roleIndex;
  const total = named ? element.sameNameTotal : element.roleTotal;

  let count: number;
  try {
    count = await locator.count();
  } catch {
    throw new StaleSmartRefError(
      `smartRef=${ref} (${element.role} "${element.name}") could not be located. ${RESNAPSHOT}`,
    );
  }
  if (count === 0) {
    // CSS can change the name Chrome gave the snapshot; getByRole never sees it.
    const live = element.ref;
    const backendDOMNodeId = [...(identity?.byBackendId ?? [])].find(([, numbered]) => numbered === live)?.[0];
    const same = await resolveByNode(page, page, { ...element, backendDOMNodeId }, options?.timeout);
    if (same) {
      if (recovered) options?.notes?.push(recovered);
      return same;
    }
    throw new StaleSmartRefError(
      `smartRef=${ref} is stale — no ${element.role} element` +
        `${named ? ` named "${element.name}"` : ''} is on the page any more. ${RESNAPSHOT}`,
    );
  }

  // The nth-match below is only sound while the page still holds the elements
  // the snapshot numbered. Narrow on purpose, exactly as resolveRefViaAxMap is:
  // a population of one indexes to 0 either way, so comparing counts there buys
  // no safety and only costs false rejections.
  if (total > 1 && count !== total) {
    throw new StaleSmartRefError(
      `smartRef=${ref} is stale — the page now has ${count} ${element.role} element(s)` +
        `${named ? ` named "${element.name}"` : ''}, not the ${total} the last snapshot ` +
        `listed, so the ref no longer identifies one element. ${RESNAPSHOT}`,
    );
  }

  if (recovered) options?.notes?.push(recovered);
  return locator.nth(Math.min(index, count - 1));
}

/**
 * The identity of a smart ref, in the shape the replay recorder stores.
 *
 * browser_click recorded its smartRef steps as a CSS axis built from
 * IndexedElement.locator, which on the CDP lane is the SOURCE TEXT of a
 * getByRole call — `page.locator()` cannot parse it, so every such step failed
 * on replay while the live click succeeded, quietly filling traces with steps
 * that could never run (review 6). The ref axis carries the same 4-tuple
 * browser_snapshot records, which the replay runner already knows how to
 * re-resolve.
 *
 * Returns null for the RPC lane, whose CSS selector is a real selector and is
 * recorded as one.
 */
export function smartRefAxisEntry(ref: number): {
  role: string;
  name: string;
  sameNameIndex: number;
  sameNameTotal: number;
  frameKey: string;
  context?: string;
  own?: string;
  via: 'smart';
} | null {
  const element = getSmartElementByRef(ref);
  if (!element || isSmartStampLocator(element.locator)) return null;
  return {
    role: element.role,
    name: element.name,
    // ALWAYS the same-name pair, including for an element with no accessible
    // name (#1300).
    //
    // These fields used to fall back to roleIndex/roleTotal when the name was
    // empty, borrowed from `resolveSmartRefLocator` a few lines up — which is
    // right for IT, because it locates through `getByRole(role)` with no name
    // filter and therefore counts every same-role element. It is wrong here.
    // The only consumer of this axis is the replay runner, whose live
    // population is filtered by role AND name, so a role-space index arriving
    // in a name-space lookup picks out whichever unnamed element happens to
    // sit at that position — and the recorded one being GONE does not stop it,
    // because the count that would have disagreed was exempted for exactly
    // this substitution. A replay then typed into a different field and
    // reported ok.
    //
    // finalizeSmartPopulations keys its name population on `role\0name`, so
    // the unnamed case is a real population (same role, no name) and not a
    // degenerate one — there is nothing to fall back FROM.
    sameNameIndex: element.sameNameIndex,
    sameNameTotal: element.sameNameTotal,
    // Always the main frame: this walk never leaves it (see SmartRefIdentity).
    frameKey: '',
    // The nearest named ancestor, so a smartRef-recorded step gets the same
    // #1182 verifier a snapshot-recorded one does. Omitted when empty, exactly
    // as refEntryToAxis would drop it.
    ...(element.context.length > 0 && { context: element.context }),
    // The second verifier, for the identical siblings the context cannot
    // separate. Same string the a11y lane would have stamped on this element.
    ...(element.own.length > 0 && { own: element.own }),
    // Which walk the counts above were measured over. This one is uncapped and
    // unfiltered; browser_snapshot's ref map is neither, so a replay that
    // compared the two would stop on pages nothing had happened to.
    via: 'smart',
  };
}

/**
 * Clear the cached element list. Useful when navigating to a new page
 * to avoid stale refs.
 */
export function clearElementCache(): void {
  setSnapshotRecord(EMPTY_RECORD);
}
