import { useEffect, useState } from 'react';
import { isFileDrag } from '../../../shared/dragDrop';
import { useStore } from '../../stores';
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

    const mark = (paneId: string | null) => {
      const { paneDropTarget, setPaneDropTarget } = useStore.getState();
      if ((paneDropTarget?.paneId ?? null) === paneId) return;
      setPaneDropTarget(paneId ? { paneId, edge: null } : null);
    };
    const aim = (e: DragEvent) => {
      if (!isFileDrag(e.dataTransfer)) return;
      const state = useStore.getState();
      const bots = state.appRoute === 'bots';
      setOverBots(bots);
      target = bots ? null : resolveFileDrop(state, fileDropHit(e.target));
      mark(target?.paneId ?? null);
    };
    const clear = () => {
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
    return () => {
      removeDrop();
      window.removeEventListener('dragenter', onEnter, true);
      window.removeEventListener('dragover', aim, true);
      window.removeEventListener('dragover', refuse);
      window.removeEventListener('dragleave', onLeave, true);
      window.removeEventListener('drop', onDrop, true);
      mark(null);
    };
  }, []);

  return overBots;
}
