// Whether a page takes a payment, for a bot's browser worker: its input there
// is the owner's (browser.rpc.ts refuses it and asks them).
//
// Two signs, either is enough: the address of any frame main sees in the
// page's own frame tree (frames of other sites included, which cannot be
// read), and card fields in the frames that can be read. A purchase with a
// card the site already keeps shows neither and is not noticed; the bot's
// settings and the card say so.

import type { CdpSend, FrameWorlds } from './frameAccess';
import { evaluateInFrame, listChildFrames } from './frameAccess';

/** Hosts whose pages and frames are payment forms (each with its subdomains). */
const PAYMENT_HOSTS: readonly string[] = [
  'checkout.stripe.com', 'buy.stripe.com', 'invoice.stripe.com',
  'pay.google.com', 'payments.amazon.com', 'pay.shopify.com', 'checkout.shopifycs.com', 'checkout.pci.shopifyinc.com',
  'frames.checkout.com', 'pci-connect.squareup.com', 'js.verygoodvault.com', 'checkout.paddle.com', 'buy.paddle.com',
  'pay.toss.im', 'tosspayments.com', 'online-pay.kakaopay.com', 'pay.naver.com', 'inicis.com', 'nicepay.co.kr', 'kcp.co.kr', 'danalpay.com', 'eximbay.com',
];

/** Hosts that also serve other things: the paths that are payment forms. */
const PAYMENT_PATHS: ReadonlyArray<readonly [host: string, path: RegExp]> = [
  // Every page of a site that loads Stripe holds its unseen controller frames.
  ['js.stripe.com', /\/(?:elements-inner-(?:card|payment|cvc|express-checkout|easel|iban|expiry)|embedded-checkout)/i],
  ['paypal.com', /^\/(?:checkoutnow|checkoutweb|webapps\/hermes|smart\/(?:buttons?|card|checkout|menu))/i],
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

/** Whether a document shows card fields: runs in the page, in wmux's own
 *  world. Self-contained (it is sent as source text). */
export function hasCardFields(root: Document): boolean {
  const NUMBER = /card[\s_-]*(?:no\b|num|#)|cc[\s_-]*num|카드\s*번호|カード番号|卡号|卡號|numer karty|kartennummer|num[ée]ro de (?:la )?(?:carte|tarjeta)/i;
  const EXPIRY = /exp(?:iry|iration|ires|[\s_-]*(?:date|month|year|mm|yy))|mm\s*\/\s*(?:yy|aa|jj|rr)|유효\s*기간|有効期限|有效期|wa[żz]no[śs]ci/i;
  const SECURITY = /cvc|cvv|cvn\b|csc\b/i;
  const SECURITY_CODE = /security[\s_-]*code|보안\s*코드|セキュリティコード|安全码/i;
  let number = false;
  let other = false;
  const check = (el: HTMLInputElement | HTMLSelectElement): boolean => {
    if (el.type === 'hidden' || el.getClientRects().length === 0) return false;
    const auto = (el.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/);
    if (auto.some((t) => /^cc-(?:number|csc|exp(?:-month|-year)?)$/.test(t))) return true;
    const text = [el.name, el.id, el.title, el.getAttribute('placeholder'), el.getAttribute('aria-label'), ...Array.from(el.labels || [], (l) => l.textContent)]
      .filter(Boolean).join(' ').slice(0, 500);
    if (SECURITY.test(text)) return true;
    // A card number beside an expiry date or a security code: one alone may be
    // a library card, or a code from a phone.
    if (NUMBER.test(text)) number = true;
    if (EXPIRY.test(text) || SECURITY_CODE.test(text)) other = true;
    return number && other;
  };
  const walk = (node: Document | ShadowRoot): boolean => {
    for (const el of Array.from(node.querySelectorAll('*'))) {
      if ((el.tagName === 'INPUT' || el.tagName === 'SELECT') && check(el as HTMLInputElement)) return true;
      if (el.shadowRoot && walk(el.shadowRoot)) return true;
    }
    return false;
  };
  return walk(root);
}

const CARD_FIELDS_JS = `(${String(hasCardFields)})(document)`;
/** One read's limit: a page that does not answer is not clicked either. */
const READ_MS = 1_500;

export interface PaymentPageSource {
  /** The addresses of every frame in the page, the page's own included. */
  addresses: () => readonly string[];
  topFrameId: () => Promise<string>;
  send: CdpSend;
  worlds: FrameWorlds;
}

/** `unknown`: the page itself could not be read. A child frame that cannot be
 *  read is judged by its address alone. */
export async function paymentPageOf(page: PaymentPageSource): Promise<'payment' | 'none' | 'unknown'> {
  try {
    if (page.addresses().some(isPaymentAddress)) return 'payment';
    const top = await evaluateInFrame(page.send, page.worlds, await page.topFrameId(), CARD_FIELDS_JS, undefined, READ_MS);
    if ('unreachable' in top) return 'unknown';
    if (top.value === true) return 'payment';
    const children = await Promise.all((await listChildFrames(page.send)).map((f) =>
      evaluateInFrame(page.send, page.worlds, f.frameId, CARD_FIELDS_JS, f.loaderId, READ_MS).catch(() => null)));
    return children.some((c) => c !== null && 'value' in c && c.value === true) ? 'payment' : 'none';
  } catch {
    return 'unknown';
  }
}
