// jsdom lays nothing out, so it has no IntersectionObserver: whether the end of
// an approval's text is on the screen is what the test says.
let visible = true;
const watching = new Map<StandInObserver, Element>();

class StandInObserver {
  constructor(private readonly callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
  observe(el: Element): void { watching.set(this, el); this.look(); }
  disconnect(): void { watching.delete(this); }
  look(within?: string): void {
    const el = watching.get(this);
    if (el && (!within || el.closest(within))) this.callback([{ isIntersecting: visible }]);
  }
}
(globalThis as Record<string, unknown>).IntersectionObserver = StandInObserver;

/** Call inside `act`: the end scrolls into view, or a new text is longer than its box. `within`: only of what is inside that. */
export function endOnScreen(yes: boolean, within?: string): void {
  visible = yes;
  for (const observer of [...watching.keys()]) observer.look(within);
}
