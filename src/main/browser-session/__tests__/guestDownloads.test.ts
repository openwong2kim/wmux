// Which downloads of an in-app tab are an agent's, and are stopped.
import { describe, expect, it, vi } from 'vitest';
import type { WebContents } from 'electron';
import { AFTER_STEP_MS, GuestDownloads, type StoppedDownload } from '../guestDownloads';

function rig(over: { asked?: boolean; person?: boolean } = {}) {
  const on: Record<string, (...args: never[]) => void> = {};
  const onSession: Record<string, (...args: never[]) => void> = {};
  const page = { id: 7, on: (n: string, f: never) => { on[n] = f; }, session: { on: vi.fn((n: string, f: never) => { onSession[n] = f; }) } } as unknown as WebContents;
  let now = 100_000;
  const stopped: StoppedDownload[] = [];
  const downloads = new GuestDownloads({ tabOf: (p) => (p === page ? 's' : undefined), askedFor: () => !!over.asked, personHas: () => !!over.person, stopped: (_s, _p, d) => stopped.push(d), now: () => now });
  downloads.watch('s', page);
  const begins = (url = 'https://files.example/a/report.zip', name = 'report.zip', from: WebContents | null = page) => {
    const event = { preventDefault: vi.fn() };
    onSession['will-download'](event as never, { getURL: () => url, getURLChain: () => [url], getFilename: () => name } as never, from as never);
    return event.preventDefault.mock.calls.length > 0;
  };
  return { page, downloads, stopped, begins, pass: (ms: number) => { now += ms; }, input: (type: string) => on['input-event']({} as never, { type } as never), acts: () => downloads.beginStep('s')() };
}

describe('a download in an in-app tab', () => {
  it('is stopped while an agent acts there and just after', () => {
    const r = rig();
    const end = r.downloads.beginStep('s');
    r.input('mouseDown'); // the agent's own click
    expect(r.begins()).toBe(true);
    end();
    end();
    r.pass(AFTER_STEP_MS - 1);
    expect(r.begins()).toBe(true);
    expect(r.stopped).toEqual([{ name: 'report.zip', host: 'files.example' }, { name: 'report.zip', host: 'files.example' }]);
    r.pass(1);
    expect(r.begins()).toBe(false);
  });

  it('is the person\'s when no agent acts, or when they click or press a key after it did', () => {
    expect(rig().begins()).toBe(false);
    for (const type of ['mouseDown', 'rawKeyDown']) {
      const r = rig();
      r.acts();
      r.pass(200);
      r.input('mouseMove');
      expect(r.begins()).toBe(true);
      r.input(type);
      expect(r.begins(), type).toBe(false);
      r.acts();
      expect(r.begins()).toBe(true);
    }
  });

  it('goes on when a download tool asked for it, when the person has the tab, and in a tab these rules are not for', () => {
    for (const r of [rig({ asked: true }), rig({ person: true })]) {
      r.downloads.beginStep('s');
      expect(r.begins()).toBe(false);
    }
    const r = rig();
    r.downloads.beginStep('s');
    expect(r.begins(undefined, undefined, { id: 8 } as WebContents)).toBe(false);
    expect(r.begins(undefined, undefined, null)).toBe(false);
  });

  it('is the person\'s when they used the tab\'s own bar after the step', () => {
    const r = rig();
    r.acts();
    r.downloads.personActs('s'); // in the same millisecond
    expect(r.begins()).toBe(false);
  });

  it('at an address an agent opened is the person\'s in a tab that showed a page, a download tool\'s, or theirs once they act', () => {
    const url = 'https://files.example/a/report.zip';
    const r = rig();
    const on: Record<string, (e: unknown, url: string) => void> = {};
    const other = { id: 9, on: (n: string, f: never) => { on[n] = f; }, session: r.page.session } as unknown as WebContents;
    r.downloads.watchPage(other);
    on['did-navigate']({}, 'about:blank');
    r.downloads.noteOpening(url);
    on['did-navigate']({}, 'https://files.example/');
    expect(r.begins(url, 'a', other)).toBe(false);
    expect(r.begins(url)).toBe(true); // still there for the agent's own tab
    r.downloads.noteOpening(url, 'another');
    expect(r.begins(url)).toBe(false);
    r.downloads.noteOpening(url, 's');
    r.input('mouseDown');
    expect(r.begins(url)).toBe(false);
    for (const theirs of [rig({ asked: true }), rig({ person: true })]) {
      theirs.downloads.noteOpening(url, 's');
      expect(theirs.begins(url)).toBe(false);
    }
  });

  it('is stopped in a known tab an agent opened at the file, and an opening that failed counts for nothing', () => {
    const r = rig();
    r.downloads.noteOpening('https://files.example/a/report.zip');
    r.pass(5_000);
    expect(r.begins()).toBe(true);
    r.downloads.noteOpening('https://files.example/a/report.zip')();
    expect(r.begins()).toBe(false);
  });

  it('is stopped in a new tab an agent had opened at the file, once, and not in one of a person\'s', () => {
    const r = rig();
    const fresh = { id: 9, on: () => undefined, session: r.page.session } as unknown as WebContents;
    const url = 'https://files.example/a b.zip';
    expect(r.begins(url, 'a b.zip', fresh)).toBe(false);
    r.downloads.noteOpening(url);
    expect(r.begins('https://files.example/other.zip', 'other.zip', fresh)).toBe(false);
    expect(r.begins('https://files.example/a%20b.zip', 'a b.zip', fresh)).toBe(true);
    expect(r.stopped).toEqual([{ name: 'a b.zip', host: 'files.example' }]);
    expect(r.begins(url, 'a b.zip', fresh)).toBe(false);
    r.downloads.noteOpening(url);
    r.pass(30_000);
    expect(r.begins(url, 'a b.zip', fresh)).toBe(false);
  });

  it('is named in one plain line, and its session is watched once', () => {
    const r = rig();
    r.downloads.watch('s', r.page);
    expect(vi.mocked(r.page.session.on)).toHaveBeenCalledTimes(1);
    r.downloads.beginStep('s');
    r.begins('blob:https://a.example/1', `in"voice\u202egpj.\n${'x'.repeat(100)}`);
    expect(r.stopped[0].name).toMatch(/^invoicegpj\. x+…$/);
    expect(Array.from(r.stopped[0].name)).toHaveLength(80);
    expect(r.stopped[0].host).toBe('');
  });
});
