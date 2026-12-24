// @vitest-environment jsdom
//
// A card's web sources: the first three site names as links, the rest behind
// a count; a card without any draws nothing.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { en } from '../../../i18n/locales/en';
import { CardSources } from '../CardSources';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = (key: string, vars?: Record<string, string | number>) => ((en as Record<string, string>)[key] ?? key).replace('{n}', String(vars?.n));

it('links the first three, opens outside the app, and shows the rest on a press', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const sources = Array.from({ length: 5 }, (_, i) => ({ url: `https://www.s${i}.example.com/a`, title: `Page ${i}` }));
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  await act(async () => root.render(<CardSources card={{ sources }} t={t} />));
  expect([...host.querySelectorAll('a')].map((a) => a.textContent)).toEqual(['s0.example.com', 's1.example.com', 's2.example.com']);
  await act(async () => { host.querySelector('a')!.click(); });
  expect(open).toHaveBeenCalledWith(sources[0].url, '_blank');
  const more = host.querySelector<HTMLButtonElement>('[data-bots-sources-more]')!;
  expect(more.textContent).toBe('2 more');
  await act(async () => { more.click(); });
  expect(host.querySelectorAll('a')).toHaveLength(5);
  await act(async () => root.render(<CardSources card={{}} t={t} />));
  expect(host.textContent).toBe('');
  act(() => root.unmount());
  host.remove();
  open.mockRestore();
});
