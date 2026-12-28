import { useEffect, useState } from 'react';
import { isFileDrag } from '../../../shared/dragDrop';
import { useStore } from '../../stores';
import { ptyShell } from '../../utils/panePaths';
import { deliverBotsDrop } from '../Bots/BotsPhotos';
import { deliverFileDrop, fileDropHit, resolveFileDrop, type FileDropTarget } from './fileDrop';

/**
 * Files dragged in from Finder or Explorer: marks the pane that will take them
 * and hands them over. The paths come from preload (`onFileDrop`), which
 * listens on `document`; this listens on `window` in the capture phase, so the
 * target is known before the paths arrive.
 *
 * Returns true while files are over the Bots page, which takes them anywhere.
 */
export function useFileDrop(): boolean {
  const [overBots, setOverBots] = useState(false);

  useEffect(() => {
    let target: FileDropTarget | null = null;
    let dragging = false;

    const mark = (paneId: string | null) => {
      const { paneDropTarget, setPaneDropTarget } = useStore.getState();
      if ((paneDropTarget?.paneId ?? null) === paneId) return;
      setPaneDropTarget(paneId ? { paneId, edge: null } : null);
    };
    const aim = (e: DragEvent) => {
      if (!isFileDrag(e.dataTransfer)) return;
      dragging = true;
      const state = useStore.getState();
      const bots = state.appRoute === 'bots';
      setOverBots(bots);
      const next = bots ? null : resolveFileDrop(state, fileDropHit(e.target));
      // Known by the time of the drop, so the path is typed before a key pressed right after it.
      if (next?.kind === 'terminal' && next.ptyId !== target?.ptyId) void ptyShell(next.ptyId);
      target = next;
      mark(target?.paneId ?? null);
    };
    const clear = () => {
      dragging = false;
      setOverBots(false);
      mark(null);
    };
    const onEnter = (e: DragEvent) => {
      if (!isFileDrag(e.dataTransfer)) return;
      e.preventDefault();
      aim(e);
    };
    // Left the window, or gone into a page of its own (a browser tab). A null
    // between two elements is followed by the next dragover before a paint.
    const onLeave = (e: DragEvent) => {
      if (isFileDrag(e.dataTransfer) && e.relatedTarget === null) clear();
    };
    // No pointer event arrives during a drag, so one means it is over, also when
    // the page was not told. Without it a mark could stay.
    const onPointer = () => { if (dragging) clear(); };
    const onDrop = (e: DragEvent) => {
      aim(e);
      if (isFileDrag(e.dataTransfer)) clear();
    };
    // After preload's listener on `document`, which allows every file drag.
    const refuse = (e: DragEvent) => {
      if (!isFileDrag(e.dataTransfer) || !e.dataTransfer) return;
      if (!target && useStore.getState().appRoute !== 'bots') e.dataTransfer.dropEffect = 'none';
    };

    const removeDrop = window.electronAPI.onFileDrop((paths, registerDrop) => {
      // The Bots page: a drop is for its open composer (photos, or files
      // for the bot's work folder), never a path
      // typed into a pane the page covers.
      if (useStore.getState().appRoute === 'bots') deliverBotsDrop(paths, registerDrop);
      else if (target) deliverFileDrop(target, paths, registerDrop);
      target = null;
    });
    window.addEventListener('dragenter', onEnter, true);
    window.addEventListener('dragover', aim, true);
    window.addEventListener('dragover', refuse);
    window.addEventListener('dragleave', onLeave, true);
    window.addEventListener('drop', onDrop, true);
    window.addEventListener('pointermove', onPointer, true);
    return () => {
      removeDrop();
      window.removeEventListener('dragenter', onEnter, true);
      window.removeEventListener('dragover', aim, true);
      window.removeEventListener('dragover', refuse);
      window.removeEventListener('dragleave', onLeave, true);
      window.removeEventListener('drop', onDrop, true);
      window.removeEventListener('pointermove', onPointer, true);
      clear();
    };
  }, []);

  return overBots;
}
