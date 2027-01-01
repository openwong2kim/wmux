// jsdom lays nothing out, so it has no IntersectionObserver: whether the end of
// an approval's text is on the screen is what the test says.
let visible = true;
let outOfView: string | undefined;
const watching = new Map<StandInObserver, Element>();

class StandInObserver {
  constructor(private readonly callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
  observe(el: Element): void { watching.set(this, el); this.look(); }
  disconnect(): void { watching.delete(this); }
  look(within?: string): void {
    const el = watching.get(this);
    if (el && (!within || el.closest(within))) this.callback([{ isIntersecting: visible && !(outOfView && el.closest(outOfView)) }]);
  }
}
(globalThis as Record<string, unknown>).IntersectionObserver = StandInObserver;
// Nor does a range have a place. Where the end marker sits (0) is where a text ends, until a test says it ends lower.
let textBottom = 0;
Range.prototype.getBoundingClientRect = () => ({ height: 16, top: textBottom - 16, bottom: textBottom }) as DOMRect;
/** How far below the marker the last character is drawn. */
export function textEndsBelow(px: number): void { textBottom = px; }

/** Call inside `act`: the end scrolls into view, or a new text is longer than its box. `within`: only of what is inside that. */
export function endOnScreen(yes: boolean, within?: string): void {
  visible = yes;
  for (const observer of [...watching.keys()]) observer.look(within);
}

/** What is inside `selector` is out of view from the start, until it is called without one. */
export function startsOutOfView(selector?: string): void {
  outOfView = selector;
  for (const observer of [...watching.keys()]) observer.look();
}
