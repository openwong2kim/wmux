// @vitest-environment jsdom
// Which pages are a payment's, for a bot's browser worker.
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { cardFieldsIn, isPaymentAddress, paymentPageOf, type PaymentPageSource } from '../paymentPage';
import { FrameWorlds } from '../frameAccess';

describe('payment addresses', () => {
  it('knows payment forms, and not the unseen frames a shop\'s every page holds', () => {
    for (const url of [
      'https://js.stripe.com/v3/elements-inner-card-abc.html#x', 'https://js.stripe.com/v3/elements-inner-payment-abc.html', 'https://checkout.stripe.com/c/pay/cs_1',
      'https://www.paypal.com/checkoutnow?token=1', 'https://assets.braintreegateway.com/web/3.9/html/hosted-fields-frame.min.html', 'https://checkoutshopper-live.adyen.com/checkoutshopper/securedfields/x/3/securedFields.html',
      'https://payment-widget.tosspayments.com/', 'https://stdpay.inicis.com/pay', 'https://PAY.naver.com./x', 'https://pay.google.com/gp/p/ui/pay?x=1',
    ]) expect(isPaymentAddress(url), url).toBe(true);
    for (const url of [
      'https://js.stripe.com/v3/controller-abc.html', 'https://js.stripe.com/v3/m-outer-abc.html', 'https://m.stripe.network/inner.html', 'https://www.paypal.com/kr/home', 'https://www.paypal.com/smart/buttons?x=1', 'https://pay.google.com/gp/p/ui/payframe?origin=x', 'https://js.stripe.com/v3/elements-inner-express-checkout-a.html',
      'https://notinicis.com/', 'https://inicis.com.evil.example/', 'https://shop.example/?u=https://checkout.stripe.com/', 'about:blank', '', 'data:text/html,checkout.stripe.com',
    ]) expect(isPaymentAddress(url), url).toBe(false);
  });
});

describe('card fields', () => {
  beforeAll(() => {
    // jsdom lays nothing out: `data-hidden` stands for a field that shows nowhere.
    Element.prototype.getClientRects = function rects(this: Element) { return (this.closest('[data-hidden]') ? [] : [{}]) as unknown as DOMRectList; };
  });
  // As sent to the page: the function's own source.
  const shows = (html: string): string => {
    document.body.innerHTML = html;
    // eslint-disable-next-line no-new-func -- the page runs this text
    return new Function(`return (${String(cardFieldsIn)})(document).card`)() as string;
  };
  it('are found by autocomplete, by name, by label and inside an open shadow root', () => {
    for (const html of [
      '<input autocomplete="section-a cc-number">', '<input name="cardCvc">', '<input name="cardNumber"><input name="exp_month">',
      '<label for="n">카드 번호</label><input id="n"><label for="e">유효기간</label><input id="e">', '<input placeholder="Card number"><input placeholder="MM / YY">',
      '<input title="카드번호 첫번째 4자리"><select name="expiryYear"></select>',
    ]) expect(shows(html), html).toBe('empty');
    document.body.innerHTML = '<div id="h"></div>';
    document.getElementById('h')!.attachShadow({ mode: 'open' }).innerHTML = '<input autocomplete="cc-csc">';
    expect(cardFieldsIn(document).card).toBe('empty');
  });
  it('are not seen in other forms, nor where the page does not show them', () => {
    for (const html of [
      '<input name="email"><input type="password">', '<input placeholder="Library card number">', '<input aria-label="Security code"><p>We sent a text</p>',
      '<input name="discard_number"><input name="date">', '<div data-hidden><input autocomplete="cc-number"></div>', '<input type="hidden" name="cvc">', '<input name="expiry_date"><input name="passport">', '',
    ]) expect(shows(html), html).toBe('none');
  });
});

it('the addresses of a page\'s frames are read, inside an open shadow root too', () => {
  document.body.innerHTML = '<iframe src="https://a.example/x"></iframe><div id="h"></div>';
  document.getElementById('h')!.attachShadow({ mode: 'open' }).innerHTML = '<iframe src="https://b.example/y"></iframe>';
  expect(cardFieldsIn(document).frames).toEqual(['https://a.example/x', 'https://b.example/y']);
});

describe('a filled card field', () => {
  const holds = (html: string) => { document.body.innerHTML = html; return cardFieldsIn(document).card; };
  it('is not told of a box to tick or a button beside empty fields', () => {
    expect(holds('<input autocomplete="cc-number"><input name="cvc"><label><input type="checkbox"> Save card number for next time</label><input type="submit" name="card-number" value="Pay">')).toBe('empty');
  });
  it('is told, shown or not, in either field of a pair', () => {
    expect(holds('<input autocomplete="cc-number" value="4242">')).toBe('filled');
    expect(holds('<div data-hidden><input autocomplete="cc-csc" value="123"></div>')).toBe('filled');
    expect(holds('<input name="cardNumber" value="42"><input name="expiry">')).toBe('filled');
    expect(holds('<input name="cvc"><input name="email" value="a@b.example">')).toBe('empty');
    expect(holds('<input placeholder="Library card number" value="77">')).toBe('none');
  });
});

describe('a page', () => {
  const page = (over: { addresses?: string[]; fields?: Record<string, unknown>; frames?: string[]; tree?: unknown }): PaymentPageSource => {
    const worlds = new Map<number, string>();
    const send = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'Page.getFrameTree') {
        return over.tree ?? { frameTree: { frame: { id: 'top', loaderId: 'l0', url: 'https://shop.example/' }, childFrames: [{ frame: { id: 'kid', loaderId: 'l1', url: 'https://shop.example/pay' } }, { frame: { id: 'away', loaderId: 'l2', url: 'https://x.example/' } }] } };
      }
      if (method === 'Page.createIsolatedWorld') {
        if (params!.frameId === 'away') throw new Error('No frame for given id found');
        worlds.set(worlds.size + 1, params!.frameId as string);
        return { executionContextId: worlds.size };
      }
      const answer = over.fields?.[worlds.get(params!.contextId as number) as string] ?? 'none';
      if (answer instanceof Error) throw answer;
      return { result: { value: { card: answer, frames: over.frames ?? [], ageMs: 9_000 } } };
    });
    return { addresses: () => over.addresses ?? ['https://shop.example/'], topFrameId: async () => 'top', send, worlds: new FrameWorlds(send) };
  };
  const foundOn = async (p: PaymentPageSource) => (await paymentPageOf(p)).found;
  it('is a payment\'s by any frame\'s address, or card fields in it or in a frame that can be read', async () => {
    expect(await foundOn(page({}))).toBe('none');
    expect(await foundOn(page({ addresses: ['https://shop.example/', 'https://js.stripe.com/v3/elements-inner-card-1.html'] }))).toBe('payment');
    // A frame still loading has no address of its own yet; the page names it.
    expect(await foundOn(page({ addresses: ['https://shop.example/', ''], frames: ['https://js.stripe.com/v3/elements-inner-card-1.html'] }))).toBe('payment');
    expect(await foundOn(page({ fields: { top: 'empty' } }))).toBe('payment');
    expect(await foundOn(page({ fields: { kid: 'empty' } }))).toBe('payment');
    expect(await foundOn(page({ fields: { kid: 'filled' } }))).toBe('filled');
  });
  it('is one also by the card fields in a frame of another site, read in its own process', async () => {
    const other = (card: unknown) => [page({ fields: { top: card } }).send];
    expect(await foundOn({ ...page({}), others: other('none') })).toBe('none');
    expect(await foundOn({ ...page({}), others: other('empty') })).toBe('payment');
    expect(await foundOn({ ...page({}), others: other('filled') })).toBe('filled');
    expect(await foundOn({ ...page({}), others: [...other(new Error('gone')), ...other('filled')] })).toBe('filled');
    // One frame in it that cannot be read hides nothing; an empty form kept out of sight is not a payment yet.
    expect(await foundOn({ ...page({}), others: [page({ fields: { top: 'filled', kid: new Error('gone') } }).send] })).toBe('filled');
    const beside = (left: number): PaymentPageSource => {
      const p = page({});
      const send: typeof p.send = async (m, params) => (m === 'DOM.getFrameOwner' ? { backendNodeId: 1 } : m === 'DOM.getBoxModel' ? { model: { border: [left, 0], width: 300, height: 80 } }
        : m === 'Page.getLayoutMetrics' ? { cssLayoutViewport: { clientWidth: 1280 } } : p.send(m, params));
      return { ...p, send };
    };
    expect(await foundOn({ ...beside(1300), others: other('empty') })).toBe('none');
    expect(await foundOn({ ...beside(1300), others: other('filled') })).toBe('filled');
    expect(await foundOn({ ...beside(20), others: other('empty') })).toBe('payment');
    // In a tab that had a payment, one in sight that does not answer counts as one.
    expect(await foundOn({ ...beside(20), others: other(new Error('late')) })).toBe('none');
    expect(await foundOn({ ...beside(20), strict: true, others: other(new Error('late')) })).toBe('payment');
    expect(await foundOn({ ...beside(1300), strict: true, others: other(new Error('late')) })).toBe('none');
  });
  it('that cannot be read is not said to be free of one; a frame that cannot be read is judged by its address', async () => {
    expect(await foundOn(page({ fields: { top: new Error('gone') } }))).toBe('unknown');
    expect(await foundOn({ ...page({}), addresses: () => { throw new Error('gone'); } })).toBe('unknown');
    expect(await foundOn(page({ fields: { kid: new Error('gone') } }))).toBe('none');
  });
});
