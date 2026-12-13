import { useEffect } from 'react';
import { useStore } from '../stores';
import { mergeCustomAgentPickers, type CustomAgentPickerEntry } from '../../shared/customAgents';

/**
 * Read main's list of the custom agents offered in the pickers (read-only),
 * keeping every entry offered earlier this session as removed or unreadable.
 */
export async function refreshCustomAgentPickers(): Promise<void> {
  const read = await window.electronAPI?.fanout?.getCustomAgentApprovals?.();
  if (!read || !Array.isArray(read.pickers)) return;
  const store = useStore.getState();
  store.setCustomAgentPickers(mergeCustomAgentPickers(store.customAgentPickers, read.pickers, read.unreadable === true));
}

/** The picker entries, read again when a picker opens (`open` true). */
export function useCustomAgentPickers(open = true): CustomAgentPickerEntry[] {
  const entries = useStore((s) => s.customAgentPickers);
  useEffect(() => {
    if (!open) return;
    refreshCustomAgentPickers().catch(() => undefined);
  }, [open]);
  return entries;
}
