// @vitest-environment jsdom
// @wmux-lane unit
// The bare-mode line the daemon sends for a claude -p child that came up
// bare reads in the reader's language; every other error is shown as before.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHATV2_BARE_MODE_NOTICE } from '../../../../shared/chatv2/bareMode';
import { en } from '../../../i18n/locales/en';
import { ko } from '../../../i18n/locales/ko';
import { pl } from '../../../i18n/locales/pl';
import { zh } from '../../../i18n/locales/zh';
import { ErrorCard } from '../Cards';

vi.mock('../../../hooks/useT', async () => {
  const { ko: korean } = await import('../../../i18n/locales/ko');
  const t = (key: string) => (korean as Record<string, string>)[key] ?? key;
  return { useT: () => t };
});

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe('ErrorCard and the bare-mode line', () => {
  it('has the daemon\'s English text as its English string, and real ko/pl/zh ones', () => {
    expect(en['chat.bareMode']).toBe(CHATV2_BARE_MODE_NOTICE);
    for (const locale of [ko, pl, zh]) {
      expect(locale['chat.bareMode']).toBeTruthy();
      expect(locale['chat.bareMode']).not.toBe(CHATV2_BARE_MODE_NOTICE);
    }
  });

  it('shows the line in the reader\'s language, with the English text behind Details, and no Retry', () => {
    act(() => root.render(<ErrorCard text={CHATV2_BARE_MODE_NOTICE} onRetry={async () => true} />));
    expect(host.querySelector('[data-chatv2-retry]')).toBeNull();
    const shown = host.querySelector('.wmux-chatv2-error-body > span')?.textContent;
    expect(shown).toBe(ko['chat.bareMode']);
    expect(host.querySelector('.wmux-chatv2-error-raw pre')?.textContent).toBe(CHATV2_BARE_MODE_NOTICE);
  });

  it('shows any other error as it did', () => {
    act(() => root.render(<ErrorCard text="Claude turn failed." onRetry={async () => true} />));
    expect(host.querySelector('[data-chatv2-retry]')).not.toBeNull();
    expect(host.querySelector('.wmux-chatv2-error-body > span')?.textContent).toBe('Claude turn failed.');
    expect(host.querySelector('.wmux-chatv2-error-raw')).toBeNull();
  });
});
