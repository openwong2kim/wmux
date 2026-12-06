import { describe, it, expect } from 'vitest';
import { resolveTurnSource } from '../hostSearchSources';
import type { TranscriptProjector } from '../../transcript/TranscriptProjector';

/** A projector whose file is `size` bytes; it records where each read started. */
function projector(size: number, reads: Array<number | undefined>) {
  return {
    ready: async () => undefined,
    searchPage: (_id: string, before?: number) => {
      reads.push(before);
      const end = before === undefined ? size : Math.min(before, size);
      return { ok: true, page: { events: [], cursor: { headOffset: Math.max(0, end - 100), tailOffset: end, fileSize: size } }, lineEnds: [] };
    },
  } as unknown as TranscriptProjector;
}

describe('resolveTurnSource read window', () => {
  it('reads from the end by default, as the web search does', async () => {
    const reads: Array<number | undefined> = [];
    const source = await resolveTurnSource('p', null, projector(1000, reads));
    expect(source.kind).toBe('file');
    expect(reads).toEqual([undefined]);
  });

  it('starts at `before`, and never past `endAt`', async () => {
    const reads: Array<number | undefined> = [];
    await resolveTurnSource('p', null, projector(1000, reads), { before: 300 });
    await resolveTurnSource('p', null, projector(1000, reads), { endAt: 600 });
    await resolveTurnSource('p', null, projector(1000, reads), { before: 900, endAt: 600 });
    expect(reads).toEqual([300, 600, 600]);
  });

  it('answers replaced when the file is now shorter than `endAt`', async () => {
    const source = await resolveTurnSource('p', null, projector(500, []), { endAt: 600 });
    expect(source).toEqual({ kind: 'skip', reason: 'replaced' });
  });
});
