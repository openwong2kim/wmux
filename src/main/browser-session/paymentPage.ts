// Whether a page takes a payment, for a bot's browser worker: its input there
// is the owner's (browser.rpc.ts refuses it and asks them).
//
// Two signs, either is enough: the address of any frame main sees in the
// page's own frame tree (frames of other sites included, and frames still
// loading, by the address the page gives them), and card fields in the frames
// that can be read. A purchase with a
// card the site already keeps shows neither and is not noticed; the bot's
// settings and the card say so.

import { evaluateInFrame, FrameWorlds, listChildFrames, type CdpSend } from './frameAccess';

/** Hosts whose pages and frames are payment forms (each with its subdomains). */
const PAYMENT_HOSTS: readonly string[] = [
  'checkout.stripe.com', 'buy.stripe.com', 'invoice.stripe.com',
  'payments.amazon.com', 'pay.shopify.com', 'checkout.shopifycs.com', 'checkout.pci.shopifyinc.com',
  'frames.checkout.com', 'pci-connect.squareup.com', 'js.verygoodvault.com', 'checkout.paddle.com', 'buy.paddle.com',
  'pay.toss.im', 'tosspayments.com', 'online-pay.kakaopay.com', 'pay.naver.com', 'inicis.com', 'nicepay.co.kr', 'kcp.co.kr', 'danalpay.com', 'eximbay.com',
];

/** Hosts that also serve other things: the paths that are payment forms. */
const PAYMENT_PATHS: ReadonlyArray<readonly [host: string, path: RegExp]> = [
  // Shops load these on every page, with unseen frames of their own or a pay
  // button beside the goods: only the forms count.
  ['pay.google.com', /^\/gp\/[a-z]\/ui\/pay(?:\/|$)/i],
  ['js.stripe.com', /\/(?:elements-inner-(?:card|payment|cvc|iban|expiry)|embedded-checkout)/i],
  ['paypal.com', /^\/(?:checkoutnow|checkoutweb|webapps\/hermes|smart\/(?:card|checkout))/i],
  ['braintreegateway.com', /hosted-fields-frame/i],
  ['adyen.com', /securedfields/i],
  ['squarecdn.com', /card-element|card-wrapper/i],
  ['recurly.com', /\/js\/v1\/field/i],
  ['razorpay.com', /\/checkout/i],
  ['klarna.com', /\/(?:payments|checkout)/i],
];

const under = (host: string, base: string): boolean => host === base || host.endsWith(`.${base}`);

/** Whether a frame's address is a payment form's. Pure. */
export function isPaymentAddress(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  return PAYMENT_HOSTS.some((h) => under(host, h))
    || PAYMENT_PATHS.some(([h, path]) => under(host, h) && path.test(u.pathname));
}

/** Whether a document shows card fields (`empty`), or holds something in one
 *  (`filled`, shown or not), the addresses of its frames, and how long it has
 *  been there: runs in the page, in wmux's own world. Self-contained (it is sent as source text). */
export function cardFieldsIn(root: Document): { card: 'none' | 'empty' | 'filled'; frames: string[]; ageMs: number } {
  const frames: string[] = [];
  const NUMBER = /card[\s_-]*(?:no\b|num|#)|cc[\s_-]*num|카드\s*번호|カード番号|卡号|卡號|numer karty|kartennummer|num[ée]ro de (?:la )?(?:carte|tarjeta)/i;
  const EXPIRY = /exp(?:iry|iration|ires|[\s_-]*(?:date|month|year|mm|yy))|mm\s*\/\s*(?:yy|aa|jj|rr)|유효\s*기간|有効期限|有效期|wa[żz]no[śs]ci/i;
  const SECURITY = /cvc|cvv|cvn\b|csc\b/i;
  const SECURITY_CODE = /security[\s_-]*code|보안\s*코드|セキュリティコード|安全码/i;
  // A card number beside an expiry date or a security code: one alone may be
  // a library card, or a code from a phone.
  const seen = { sure: false, number: false, other: false };
  const shown = { sure: false, number: false, other: false };
  let filled = false;
  const isCard = (s: typeof seen): boolean => s.sure || (s.number && s.other);
  const check = (el: HTMLInputElement | HTMLSelectElement): void => {
    // What holds no typed text: a box to tick always has a value.
    if (['hidden', 'checkbox', 'radio', 'button', 'submit', 'reset', 'image'].includes(el.type)) return;
    const auto = (el.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/);
    const text = [el.name, el.id, el.title, el.getAttribute('placeholder'), el.getAttribute('aria-label'), ...Array.from(el.labels || [], (l) => l.textContent)]
      .filter(Boolean).join(' ').slice(0, 500);
    const is = {
      sure: SECURITY.test(text) || auto.some((t) => /^cc-(?:number|csc|exp(?:-month|-year)?)$/.test(t)),
      number: NUMBER.test(text),
      other: EXPIRY.test(text) || SECURITY_CODE.test(text),
    };
    if (!is.sure && !is.number && !is.other) return;
    const visible = el.getClientRects().length > 0;
    for (const k of ['sure', 'number', 'other'] as const) {
      if (is[k]) seen[k] = true;
      if (is[k] && visible) shown[k] = true;
    }
    if (el.tagName === 'INPUT' && el.value.trim() !== '') filled = true;
  };
  const walk = (node: Document | ShadowRoot): void => {
    for (const el of Array.from(node.querySelectorAll('*'))) {
      if (el.tagName === 'INPUT' || el.tagName === 'SELECT') check(el as HTMLInputElement);
      else if (el.tagName === 'IFRAME') frames.push((el as HTMLIFrameElement).src);
      if (el.shadowRoot) walk(el.shadowRoot);
    }
  };
  walk(root);
  return { card: filled && isCard(seen) ? 'filled' : isCard(shown) ? 'empty' : 'none', frames, ageMs: performance.now() };
}

const CARD_FIELDS_JS = `(${String(cardFieldsIn)})(document)`;
/** One read's limit: a page that does not answer is not clicked either. */
const READ_MS = 1_500;
/** For a frame of another site, beside the page's own: well inside what a press
 *  waits for all of this, or one busy advert would stop every press. */
const OTHER_READ_MS = 700;

export interface PaymentPageSource {
  /** The addresses of every frame in the page, the page's own included. */
  addresses: () => readonly string[];
  topFrameId: () => Promise<string>;
  send: CdpSend;
  worlds: FrameWorlds;
  /** One for each frame of another site, which has a process of its own. */
  others?: readonly CdpSend[];
  /** The tab had a payment before: a frame a person could see that does not
   *  answer in time is taken for one again. */
  strict?: boolean;
}

const UNKNOWN = { found: 'unknown' as const, ageMs: 0 };

/** Whether a frame has a place on its page a person could see, now or by
 *  scrolling down: a shop may keep an empty card form ready beside the page. */
async function frameShows(page: CdpSend, frameId: string): Promise<boolean> {
  try {
    const { backendNodeId } = (await page('DOM.getFrameOwner', { frameId })) as { backendNodeId: number };
    const [box, layout] = await Promise.all([page('DOM.getBoxModel', { backendNodeId }), page('Page.getLayoutMetrics')]) as [
      { model: { border: number[]; width: number; height: number } }, { cssLayoutViewport: { clientWidth: number } }];
    const { border: [left], width, height } = box.model;
    return width > 10 && height > 10 && left + width > 0 && left < layout.cssLayoutViewport.clientWidth;
  } catch (err) {
    // Without a box it is not drawn. Anything else is not known: taken as shown.
    return !/box model/i.test(err instanceof Error ? err.message : String(err));
  }
}

/** What a frame that did not answer counts as in a tab that had a payment. */
const UNREAD = [{ value: { card: 'empty' as const, frames: [], ageMs: 0 } }];

/** A frame of another site, and the frames of its own in the same process. */
async function readOther(page: CdpSend, send: CdpSend, strict: boolean): Promise<Array<{ value: unknown } | null>> {
  const late = new Promise<never>((_, reject) => { setTimeout(() => reject(new Error('late')), OTHER_READ_MS).unref?.(); });
  const read = async () => {
    const worlds = new FrameWorlds(send);
    const top = ((await send('Page.getFrameTree')) as { frameTree: { frame: { id: string } } }).frameTree.frame.id;
    const ids = [top, ...(await listChildFrames(send)).map((f) => f.frameId)];
    const [seen, ...read] = await Promise.all([frameShows(page, top), ...ids.map((id) => evaluateInFrame(send, worlds, id, CARD_FIELDS_JS, undefined, OTHER_READ_MS).catch(() => null))]);
    return read.flatMap((r) => {
      if (!r || !('value' in r)) return strict && seen ? UNREAD : [];
      const value = r.value as ReturnType<typeof cardFieldsIn>;
      return [seen || value.card !== 'empty' ? r : { value: { ...value, card: 'none' as const } }];
    });
  };
  return Promise.race([read(), late]);
}

/** `ageMs`: how long the page has been there. `filled`: a card field holds something. `unknown`: the page itself could not
 *  be read. A child frame that cannot be read is judged by its address alone. */
export async function paymentPageOf(page: PaymentPageSource): Promise<{ found: 'none' | 'payment' | 'filled' | 'unknown'; ageMs: number }> {
  const reading = Promise.all((page.others ?? []).map((send) => readOther(page.send, send, !!page.strict).catch(() => (page.strict ? UNREAD : []))));
  try {
    const top = await evaluateInFrame(page.send, page.worlds, await page.topFrameId(), CARD_FIELDS_JS, undefined, READ_MS);
    if ('unreachable' in top) return UNKNOWN;
    const { ageMs } = top.value as ReturnType<typeof cardFieldsIn>;
    const children = await Promise.all((await listChildFrames(page.send)).map((f) =>
      evaluateInFrame(page.send, page.worlds, f.frameId, CARD_FIELDS_JS, f.loaderId, READ_MS).catch(() => null)));
    const others = await reading;
    const read = [top, ...children, ...others.flat()].flatMap((c) => (c && 'value' in c ? [c.value as ReturnType<typeof cardFieldsIn>] : []));
    if (read.some((r) => r.card === 'filled')) return { found: 'filled', ageMs };
    const addresses = [...page.addresses(), ...read.flatMap((r) => r.frames)];
    return { found: read.some((r) => r.card === 'empty') || addresses.some(isPaymentAddress) ? 'payment' : 'none', ageMs };
  } catch {
    return UNKNOWN;
  }
}
