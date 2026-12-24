import { describe, expect, it } from 'vitest';
import { asksWhatIsTyped, sleepingMarks, sleepsMasked } from '../maskedReads';

describe('a selector on a page a person had open', () => {
  it.each([
    'input[value^=h]', 'input[ value = "h" ]', 'input[/**/value^=h]', 'input[*|value^=h]', 'input[|value^=h]', String.raw`input[\76 alue^=h]`, String.raw`input[v\61 lue^=h]`,
    'option:checked', 'option:/**/checked', String.raw`option:\63 hecked`, 'body:has(option:checked)', 'li:nth-child(1 of :checked)', 'input:valid', 'input:user-invalid', 'input:in-range',
    'input:placeholder-shown', 'input:autofill', 'input::part(x)', '[data-value="x"]', '[aria-valuenow="3"]', '/* " */ option:checked /* " */', '[title="a\\"]"]:checked', 'x-field:state(filled)', 'input[',
  ])('is refused when it may tell what a field holds: %s', (selector) => {
    expect(asksWhatIsTyped(selector)).toBe(true);
  });

  it.each([
    '#send', 'form.login > button[type="submit"]', '[data-wmux-ref="f1:12"]', 'label:has(input) input:not([disabled])', '#list li:nth-child(2n + 1)', 'a[href*="/x:checked?[value=1]"]',
    String.raw`#a\:checked`, String.raw`.w-1\/2`, 'main /* :checked */ p', '[data-testid=pay], [aria-label="Pay now"]', 'dialog:modal [role="button"]', 'input:focus', '*',
  ])('is allowed otherwise: %s', (selector) => {
    expect(asksWhatIsTyped(selector)).toBe(false);
  });
});

it('a tab without a page is known by where the person was in it', () => {
  sleepingMarks.set('s1', { shown: false, now: true, carry: false, visited: new Set(['https://a.example/pay']) });
  expect([sleepsMasked('s1', 'https://a.example/pay?name=Jane'), sleepsMasked('s1', 'https://a.example/other'), sleepsMasked('s2', 'https://a.example/pay')]).toEqual([true, false, false]);
  sleepingMarks.clear();
});
