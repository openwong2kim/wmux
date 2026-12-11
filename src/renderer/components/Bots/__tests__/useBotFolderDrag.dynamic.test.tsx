// @vitest-environment jsdom
// A drag moves the same bots as Move to folder…: the open bot stays selected
// while its collapsed folder hides its row, so a drag of the selection takes it
// along (DESIGN.md › Bots › Folders).
import { describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { useBotFolderDrag } from '../useBotFolderDrag';

type Drag = ReturnType<typeof useBotFolderDrag>;

const dragEvent = () => ({
  dataTransfer: { effectAllowed: '', dropEffect: '', setData: () => undefined },
  preventDefault: () => undefined,
  stopPropagation: () => undefined,
}) as unknown as React.DragEvent<HTMLElement>;

function mount({ selection, order, folders }: {
  selection: string[];
  order: string[];
  folders: Record<string, string | null>;
}) {
  const moves: Array<{ ids: string[]; folderId: string | null }> = [];
  let out!: Drag;
  function Probe() {
    out = useBotFolderDrag({
      selection: new Set(selection),
      // As useBotFolderSelection: the hidden open bot first, then the rows on screen.
      selectedIds: () => [...selection.filter((id) => !order.includes(id)), ...order.filter((id) => selection.includes(id))],
      order,
      folderOfBot: (id) => folders[id] ?? null,
      moveBots: (ids, folderId) => moves.push({ ids, folderId }),
    });
    return null;
  }
  const root = createRoot(document.createElement('div'));
  act(() => root.render(<Probe />));
  return { drag: () => out, moves, unmount: () => act(() => root.unmount()) };
}

describe('useBotFolderDrag', () => {
  // LEAD is open in collapsed F1 (its row hidden, so not in `order`); MOA and B2
  // were Ctrl-clicked. Dragging MOA onto F2 moves all three.
  it('moves the hidden open bot of a collapsed folder with the rest of the selection', () => {
    const h = mount({
      selection: ['lead', 'moa', 'b2'],
      order: ['moa', 'b2'],
      folders: { lead: 'f1', moa: null, b2: null },
    });
    act(() => h.drag().dragStart(dragEvent(), 'moa'));
    act(() => h.drag().dropTarget('f2').onDrop(dragEvent()));
    expect(h.moves).toEqual([{ ids: ['lead', 'moa', 'b2'], folderId: 'f2' }]);
    h.unmount();
  });

  it('moves an unselected row alone', () => {
    const h = mount({
      selection: ['lead', 'moa'],
      order: ['lead', 'moa', 'solo'],
      folders: {},
    });
    act(() => h.drag().dragStart(dragEvent(), 'solo'));
    act(() => h.drag().dropTarget('f2').onDrop(dragEvent()));
    expect(h.moves).toEqual([{ ids: ['solo'], folderId: 'f2' }]);
    h.unmount();
  });
});
