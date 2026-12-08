import { describe, it, expect } from 'vitest';
import { RingBuffer } from '../RingBuffer';

describe('RingBuffer geometry log', () => {
  it('geometryGeneration moves on every size call and on nothing else', () => {
    const ring = new RingBuffer(64);
    const at = ring.geometryGeneration;
    ring.write(Buffer.from('a'));
    expect(ring.geometryGeneration).toBe(at);
    ring.noteGeometry(80, 24);
    expect(ring.geometryGeneration).toBe(at + 1);
    // A repeat records nothing but still counts: a reader only rebuilds.
    ring.noteGeometry(80, 24);
    expect(ring.geometryGeneration).toBe(at + 2);
    ring.write(Buffer.from('b'));
    ring.clear();
    expect(ring.geometryGeneration).toBe(at + 2);
  });

  it('settling a provisional mark leaves geometryGeneration and the marks read as they were', () => {
    for (const backend of ['node', 'rust'] as const) {
      const ring = new RingBuffer(64, backend);
      ring.noteGeometry(80, 24);
      ring.write(Buffer.from('a'));
      ring.noteGeometry(60, 20, false);
      ring.write(Buffer.from('b'));
      const at = ring.geometryGeneration;
      const before = ring.readAllWithGeometry();
      ring.settleGeometry();
      expect(ring.geometryGeneration, backend).toBe(at);
      expect(ring.readAllWithGeometry(), backend).toEqual(before);
      // Settled, the mark stays when the next size comes; that size call counts.
      ring.noteGeometry(70, 22);
      expect(ring.geometryGeneration, backend).toBe(at + 1);
    }
  });

  it('has no geometry until a size is recorded', () => {
    const ring = new RingBuffer(64);
    ring.write(Buffer.from('abc'));
    expect(ring.readAllWithGeometry()).toEqual({ data: Buffer.from('abc'), geometry: undefined, writtenAt: 3 });
  });

  it('reports size changes as offsets into the readAll copy', () => {
    const ring = new RingBuffer(64);
    ring.noteGeometry(80, 24);
    ring.write(Buffer.from('aaaa'));
    ring.noteGeometry(40, 24);
    ring.write(Buffer.from('bb'));
    const { data, geometry } = ring.readAllWithGeometry();
    expect(data.toString()).toBe('aaaabb');
    expect(geometry).toEqual({
      start: { cols: 80, rows: 24 },
      changes: [{ offset: 4, cols: 40, rows: 24 }],
    });
  });

  it('ignores a repeat of the current size; keeps applied changes with no bytes between and collapses provisional ones', () => {
    const ring = new RingBuffer(64);
    ring.noteGeometry(80, 24);
    ring.write(Buffer.from('a'));
    ring.noteGeometry(80, 24);
    ring.noteGeometry(60, 24);
    ring.noteGeometry(50, 20);
    ring.noteGeometry(40, 20, false);
    ring.noteGeometry(45, 20, false);
    ring.write(Buffer.from('b'));
    ring.settleGeometry();
    expect(ring.readAllWithGeometry().geometry).toEqual({
      start: { cols: 80, rows: 24 },
      // The run at offset 1 keeps its fewest rows and its newest size.
      changes: [{ offset: 1, cols: 50, rows: 20 }, { offset: 1, cols: 45, rows: 20 }],
    });
  });

  it('keeps the size that applies at the window start after the ring wraps', () => {
    const ring = new RingBuffer(8);
    ring.noteGeometry(80, 24);
    ring.write(Buffer.from('aaaa'));
    ring.noteGeometry(40, 24);
    ring.write(Buffer.from('bbbb'));
    ring.noteGeometry(30, 24);
    ring.write(Buffer.from('cccc')); // window is now 'bbbbcccc'
    const { data, geometry } = ring.readAllWithGeometry();
    expect(data.toString()).toBe('bbbbcccc');
    expect(geometry).toEqual({
      start: { cols: 40, rows: 24 },
      changes: [{ offset: 4, cols: 30, rows: 24 }],
    });
  });

  it('starts from the size in effect when a change lands mid-window after a wrap', () => {
    const ring = new RingBuffer(8);
    ring.noteGeometry(80, 24);
    ring.write(Buffer.from('aaaaaa'));
    ring.noteGeometry(40, 24);
    ring.write(Buffer.from('bbbb')); // window 'aaaabbbb': 80 applies to its start
    expect(ring.readAllWithGeometry().geometry).toEqual({
      start: { cols: 80, rows: 24 },
      changes: [{ offset: 4, cols: 40, rows: 24 }],
    });
  });
});
