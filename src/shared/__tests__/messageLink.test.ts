import { describe, expect, it } from 'vitest';
import { linkedCardId, messageLink, plainMessageLinks, withoutMessageLinks } from '../messageLink';

describe('a link to a message', () => {
  it('has one form, and every other one leads nowhere', () => {
    expect(linkedCardId(messageLink('c-mf3k2a0b1c2d3e4f'))).toBe('c-mf3k2a0b1c2d3e4f');
    for (const href of [
      'wmux:message/', 'wmux:message/c-1/x', 'wmux:message/c-1?a=b', 'wmux:message/c-1#x', ' wmux:message/c-1', 'wmux:message/c-1\n', 'WMUX:message/c-1',
      'wmux://message/c-1', 'wmux:message/../c-1', 'wmux:message/%63-1', 'wmux:settings/c-1', 'https://example.com/wmux:message/c-1', 'javascript:alert(1)', `wmux:message/${'a'.repeat(65)}`,
    ]) expect(linkedCardId(href), href).toBeNull();
  });

  it('leaves its label where the text goes elsewhere', () => {
    expect(withoutMessageLinks('Settled on [2 Dec](wmux:message/c-1), again on [5월 3일]( wmux:message/c-2 ).')).toBe('Settled on 2 Dec, again on 5월 3일.');
    // Also one that is not in the form that opens, and one that was cut off.
    expect(withoutMessageLinks('[a](wmux:message/c-1?x) [b](wmux:message/)')).toBe('a b');
    for (const cut of ['[2 Dec](wmux:mess', '[2 Dec](wmux:message/c-', '[2 Dec](wmux:']) expect(withoutMessageLinks(`On ${cut}`)).toBe('On 2 Dec');
    for (const other of ['[page](https://example.com/a)', 'a wmux:message/c-1 alone', '[2 Dec] (wmux:message/c-1)', 'f[0](x)', '[x](wmux:settings) y']) expect(withoutMessageLinks(other)).toBe(other);
  });

  it('is taken out of every text of an answer, and data without one stays itself', () => {
    const plain = { a: 1, b: ['x', null, { c: '[page](https://example.com)' }] };
    expect(plainMessageLinks(plain)).toBe(plain);
    expect(plainMessageLinks({ cards: [{ title: '[2 Dec](wmux:message/c-1)', seq: 4, refs: { n: undefined } }], more: true })).toEqual({ cards: [{ title: '2 Dec', seq: 4, refs: { n: undefined } }], more: true });
  });

  it('takes no time over a long text made of its pieces', () => {
    const began = performance.now();
    for (const piece of ['[', '[a', '](', '[a](', '[a](wmux:', '[a](wmux:message/', '[a]( ', ' ']) withoutMessageLinks(`${'[a]('}${piece.repeat(8192 / piece.length)}`);
    expect(performance.now() - began).toBeLessThan(2000);
  });
});
