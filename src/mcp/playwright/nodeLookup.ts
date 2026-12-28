// Finding a ref's element by the DOM node it was minted for.
import { randomUUID } from 'node:crypto';
import type { CDPSession, ElementHandle, Frame, Page } from 'playwright-core';

interface AXNode {
  ignored?: boolean;
  role?: { value?: string };
  name?: { value?: string };
  backendDOMNodeId?: number;
}

/** Most resolveByNode takes when the caller sets no time of its own. */
const NODE_LOOKUP_MS = 2_000;

/**
 * The very node a ref was minted for, if it is still in the page under the role
 * and name the snapshot gave it; null otherwise.
 *
 * For when getByRole finds nothing: the element a scoped snapshot was scoped to
 * is not below itself, and CSS can change a name. The snapshot has Chrome's
 * name, with the CSS applied: a button "Log in" under `text-transform: uppercase` is called
 * "LOG IN", and a label's counter or quote marks count too. Playwright works
 * its name out from the DOM and never finds that one. Chrome is asked again, so
 * a button that has turned from "Follow" into "Unfollow" is not pressed. A ref
 * without a name is left out: nothing would tell it from what took its place.
 *
 * CDP can name the node, but only the page can hand it to Playwright: it is
 * left on the page's global under a key the page cannot guess, and picked up
 * and deleted at once.
 */
export async function resolveByNode(
  page: Page,
  frame: Page | Frame,
  target: { role: string; name: string; backendDOMNodeId?: number },
  timeout = NODE_LOOKUP_MS,
): Promise<ElementHandle | null> {
  const backendNodeId = target.backendDOMNodeId;
  if (backendNodeId === undefined || !target.name) return null;
  const context = page.context();
  let client: CDPSession | null = null;
  let expired = false;
  const lookup = async (): Promise<ElementHandle | null> => {
    // Node ids belong to a CDP target. A cross-site frame is one of its own; any
    // other frame, which has no session to open, is in its parent's.
    let own: unknown = null;
    for (let at = frame === page ? null : (frame as Frame); at && !own; at = at.parentFrame()) {
      own = await context.newCDPSession(at).catch(() => null);
    }
    const session = (own ?? (await context.newCDPSession(page))) as CDPSession;
    if (expired) {
      await session.detach();
      return null;
    }
    client = session;
    const { nodes } = (await session.send('Accessibility.getPartialAXTree', { backendNodeId, fetchRelatives: false })) as {
      nodes: AXNode[];
    };
    const same = nodes.some((node) =>
      node.backendDOMNodeId === backendNodeId && !node.ignored &&
      node.role?.value === target.role && node.name?.value === target.name);
    if (!same) return null;
    const { object } = (await session.send('DOM.resolveNode', { backendNodeId })) as { object: { objectId?: string } };
    const key = `_${randomUUID()}`;
    await session.send('Runtime.callFunctionOn', {
      objectId: object.objectId,
      functionDeclaration:
        'function (key) { if (this.isConnected) Object.defineProperty(this.ownerDocument.defaultView, key, { value: this, configurable: true }); }',
      arguments: [{ value: key }],
    });
    const handle = await frame.evaluateHandle((name) => {
      const holder = globalThis as unknown as Record<string, Element | undefined>;
      const node = holder[name];
      delete holder[name];
      return node;
    }, key);
    const element = handle.asElement() as ElementHandle | null;
    if (element && !expired) return element;
    await handle.dispose();
    return null;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<null>((resolve) => {
    timer = setTimeout(() => { expired = true; resolve(null); }, timeout);
  });
  try {
    // A lookup that fails has lost its node, or its page.
    return await Promise.race([lookup().catch(() => null), limit]);
  } finally {
    clearTimeout(timer);
    // Also ends what a blocked page has not answered yet. Not waited for: such a
    // page holds up the detach as well.
    void (client as CDPSession | null)?.detach().catch(() => { /* best-effort */ });
  }
}
