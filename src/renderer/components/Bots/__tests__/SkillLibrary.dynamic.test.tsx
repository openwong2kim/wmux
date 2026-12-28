// @vitest-environment jsdom
// The owner's own skills: what was read is shown with what changed on the
// way, Keep sends the owner's description, Give opens the skill window.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LibrarySkillView, SkillDraftView, SkillPickResult } from '../../../../shared/botSkill';
import { SkillLibraryDialog, draftNotes } from '../SkillLibrary';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = (key: string, vars?: Record<string, string | number>) => (vars ? `${key}(${Object.values(vars).join(',')})` : key);
const DRAFT: SkillDraftView = {
  token: 'skd-1', name: 'trip', version: '1.0.0', source: 'trip', described: `${'Plans. '.repeat(60)}`, description: 'Plans.', files: [{ name: 'SKILL.md', content: '<b>x</b>', bytes: 8 }],
  renamed: [{ from: 'docs/a.md', to: 'docs-a.md' }], leftOut: [{ file: 'go.py', why: 'script' }, { file: 'big.md', why: 'too-big', bytes: 20_000 }], named: ['go.py'], hidden: 2,
  lines: [{ file: 'SKILL.md', line: 4, kind: 'sudo' }], dropped: ['metadata'], asks: 'Bash', license: 'MIT', replaces: '0.9.0', scripts: true, partly: true, more: { leftOut: 3, named: 0, lines: 0 },
};
const KEPT: LibrarySkillView = { id: 'skl-1', name: 'trip', version: '1.0.0', description: 'Plans.', source: 'trip', addedAt: 1 };

let root: Root;
let host: HTMLDivElement;
beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });
const id = (s: string) => document.querySelector(`[data-testid="${s}"]`) as HTMLButtonElement;
const click = (s: string) => act(async () => id(s).click());

async function mount(picked: SkillPickResult, start: LibrarySkillView[] = []) {
  let kept = start;
  const port = {
    library: vi.fn(async () => ({ ok: true as const, skills: kept })), libraryPick: vi.fn(async () => picked),
    libraryKeep: vi.fn(async () => { kept = [KEPT]; return { ok: true as const, skill: KEPT }; }), libraryRemove: vi.fn(async () => ({ ok: true as const, skills: [] })),
  };
  const win = { windowOpen: vi.fn(async () => ({ ok: false as const, error: 'gone' })), windowDecide: vi.fn() };
  await act(async () => root.render(<SkillLibraryDialog port={port} window={win} t={t} onClose={() => undefined} />));
  return { port, win };
}

describe('SkillLibraryDialog', () => {
  it('shows what was read, lets the owner write a shorter description, and keeps it', async () => {
    const { port, win } = await mount({ ok: true, draft: DRAFT });
    await click('library-add-folder');
    expect(port.libraryPick).toHaveBeenCalledWith({ what: 'folder' });
    expect(id('skill-window-text').textContent).toBe('<b>x</b>');
    expect(id('skill-draft-notes').querySelectorAll('li')).toHaveLength(draftNotes(DRAFT, t).length);
    const box = id('skill-draft-description') as unknown as HTMLTextAreaElement;
    const type = (v: string) => act(() => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(box, v); box.dispatchEvent(new Event('input', { bubbles: true })); });
    type('x'.repeat(301));
    expect(id('skill-draft-keep').disabled).toBe(true);
    type('Mine.');
    await click('skill-draft-keep');
    expect(port.libraryKeep).toHaveBeenCalledWith({ token: 'skd-1', description: 'Mine.' });
    expect(id('skill-library').textContent).toContain('trip');
    await click('library-give-trip');
    expect(win.windowOpen).toHaveBeenCalledWith({ kind: 'library', id: 'skl-1' });
  });

  it('a refused skill says why, a closed dialog nothing, and Remove asks first', async () => {
    const no = await mount({ ok: false, error: 'SKILL.md is 20 KB' }, [KEPT]);
    await click('library-add-file');
    expect(document.querySelector('[role="alert"]')?.textContent).toBe('SKILL.md is 20 KB');
    no.port.libraryPick.mockResolvedValue({ ok: false, error: 'Nothing was picked.', cancelled: true });
    await click('library-add-file');
    expect(document.querySelector('[role="alert"]')).toBeNull();
    await click('library-remove-trip');
    expect(no.port.libraryRemove).not.toHaveBeenCalled();
    await click('library-remove-confirm');
    expect(no.port.libraryRemove).toHaveBeenCalledWith('skl-1');
    expect(document.querySelector('[data-library-skill]')).toBeNull();
  });

  it('says each thing that changed, and nothing when nothing did', () => {
    const lines = draftNotes(DRAFT, t).join('\n');
    for (const k of ['replaces(0.9.0)', 'leftOut(', '20 KB', 'more(3)', 'partly', 'scripts', 'renamed("docs/a.md" → "docs-a.md")', 'named("go.py")', 'line.sudo("SKILL.md",4)', 'hidden(2)', 'asks("Bash")', 'dropped("metadata")', 'license("MIT")']) expect(lines).toContain(k);
    expect(draftNotes({ ...DRAFT, renamed: [], leftOut: [], named: [], hidden: 0, lines: [], dropped: [], asks: undefined, license: undefined, replaces: undefined, scripts: undefined, partly: undefined, more: { leftOut: 0, named: 0, lines: 0 } }, t)).toEqual([]);
  });
});
