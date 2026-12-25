import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SILENT_DRIVE_MS } from '../../shared/driveLanes';
import { readSourceText } from '../../test-utils/sourceText';
import { GoneFolders } from '../goneFolders';

describe('the folders of conversations that are gone', () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-gone-')));
  const there = path.join(root, 'there');
  const away = path.join(root, 'away');
  const silent = path.join(root, 'silent');
  const refused = path.join(root, 'refused');
  /** On a drive of its own: a mount elsewhere, on Windows another root. */
  const mount = '/Volumes/silent/repo';
  const late = '/Volumes/late/repo';
  /** Questions about these, and what is in them, that wait for their answer. */
  const waiting: Array<() => void> = [];
  const asked: string[] = [];
  const back = (): void => { for (const go of waiting.splice(0)) go(); };

  beforeEach(() => {
    fs.mkdirSync(there, { recursive: true });
    asked.length = 0;
    const stat = fs.promises.stat;
    vi.spyOn(fs.promises, 'stat').mockImplementation((async (p: fs.PathLike) => {
      asked.push(String(p));
      if (p === refused) throw Object.assign(new Error('unknown error, stat'), { code: 'UNKNOWN' });
      if (String(p).startsWith(silent) || p === mount || p === late) await new Promise<void>((go) => waiting.push(go));
      return stat(p);
    }) as typeof stat);
  });
  afterEach(() => {
    fs.rmSync(away, { recursive: true, force: true });
    back();
    vi.restoreAllMocks();
  });
  afterAll(() => { fs.rmSync(root, { recursive: true, force: true }); });

  it('are known once asked about, and no longer when they are back', async () => {
    const gone = new GoneFolders();
    expect(gone.has(away)).toBe(false);
    await gone.ask([there, away], 5000);
    expect([gone.has(there), gone.has(away)]).toEqual([false, true]);
    fs.mkdirSync(away);
    // Asked again by the next list, which goes by the last answer meanwhile.
    expect(gone.ask([away], 5000)).toBeNull();
    expect(gone.has(away)).toBe(true);
    await vi.waitFor(() => expect(gone.has(away)).toBe(false), { timeout: 5000 });
  });

  it('hold up no list while a drive does not answer, which gets one question', async () => {
    const gone = new GoneFolders();
    await gone.ask([away, refused], 5000);
    const started = performance.now();
    for (let list = 0; list < 3; list++) await gone.ask([silent, path.join(silent, 'other'), away], 20);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(waiting).toHaveLength(1);
    // No answer, or an error, is not gone, and what was known stays.
    expect([gone.has(silent), gone.has(refused), gone.has(away)]).toEqual([false, false, true]);
    // An answer that comes later counts from then on.
    back();
    await vi.waitFor(() => expect(gone.has(silent)).toBe(true), { timeout: 5000 });
  });

  it('are known by an answer that comes after the drive was given up', async () => {
    const gone = new GoneFolders();
    vi.useFakeTimers();
    try {
      const list = gone.ask([late], 10 * SILENT_DRIVE_MS);
      await vi.advanceTimersByTimeAsync(SILENT_DRIVE_MS);
      await list; // Given up: the list waits no longer.
    } finally {
      vi.useRealTimers();
    }
    expect(gone.has(late)).toBe(false);
    back();
    await vi.waitFor(() => expect(gone.has(late)).toBe(true), { timeout: 5000 });
  });

  it('are told apart by the drive they are on', async () => {
    const gone = new GoneFolders();
    void gone.ask([mount], 20);
    await gone.ask([mount, away], 5000);
    expect(gone.has(away)).toBe(true);
  }, 10_000);

  it('are asked about in turn, the one longest without an answer first', async () => {
    const gone = new GoneFolders();
    await gone.ask([there], 5000);
    await gone.ask([there, away], 5000);
    await vi.waitFor(() => expect(asked).toEqual([there, away, there]), { timeout: 5000 });
  });

  it('are waited for only where there is no answer yet, or an old one', async () => {
    const gone = new GoneFolders();
    expect(gone.ask([], 5000)).toBeNull();
    await gone.ask([there], 5000);
    expect(gone.ask([there], 5000)).toBeNull();
    const now = performance.now();
    vi.spyOn(performance, 'now').mockImplementation(() => now + 60_000);
    expect(gone.ask([there], 5000)).not.toBeNull();
  });

  it('are not looked at on this thread', async () => {
    const looks = [vi.spyOn(fs, 'existsSync'), vi.spyOn(fs, 'statSync')];
    const gone = new GoneFolders();
    await gone.ask([there, away], 5000);
    gone.has(away);
    for (const look of looks) expect(look).not.toHaveBeenCalled();
  });

  // index.ts runs main() at import, so what its lists do is read.
  it('are asked about before a list of the panes, which looks at none itself', () => {
    const src = readSourceText(path.join(__dirname, '..', 'index.ts'));
    const list = src.slice(src.indexOf("pipeServer.onRpc('daemon.listSessions'"));
    expect(list.indexOf('if (folderAnswers) await folderAnswers;')).toBeGreaterThan(-1);
    expect(list.indexOf('if (folderAnswers) await folderAnswers;')).toBeLessThan(list.indexOf('markCwdMissing('));
    expect(src).not.toMatch(/markCwdMissing\([^;]*existsSync/);
    // The same before the phone server's list.
    expect(src.match(/beforeResumeStates: \(\) => askConversationFolders\(sessionManager\.listSessions\(\)\)/g)).toHaveLength(2);
  });
});
