// The agents Settings › Roles offers in its agent picker, in the order shown.
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { RoleBindingsView } from '../SettingsPanel';
import { t as translate } from '../../../i18n';

/** The option values of the first role's agent picker, in order. */
function pickerOptions(): string[] {
  const html = renderToStaticMarkup(createElement(RoleBindingsView, { bindings: {}, onChange: () => undefined, t: translate }));
  const select = html.slice(html.indexOf('<select'), html.indexOf('</select>'));
  return [...select.matchAll(/<option value="([^"]*)"/g)].map((m) => m[1]);
}

describe('the role agent picker', () => {
  it('offers claude, codex, opencode, gemini and agy, in that order, after the placeholder', () => {
    expect(pickerOptions()).toEqual(['', 'claude', 'codex', 'opencode', 'gemini', 'agy']);
  });
});
