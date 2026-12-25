import { quotePathForPane } from '../../shared/panePath';
import { t as translate } from '../i18n';
import { useStore } from '../stores';

export interface PaneShell {
  /** The shell executable. */
  shell?: string;
  /** The distribution of a WSL pane. */
  wslDistro?: string;
}

/** ptyId → its shell. A pane's shell never changes, so one lookup per pane. */
const shellByPtyId = new Map<string, PaneShell>();

/** The pane's shell from the pty list, empty when unknown. */
export async function ptyShell(ptyId: string): Promise<PaneShell> {
  const known = shellByPtyId.get(ptyId);
  if (known) return known;
  try {
    const pane = (await window.electronAPI.pty.list()).find((s) => s.id === ptyId);
    if (!pane?.shell) return {};
    const found = { shell: pane.shell, wslDistro: pane.wslDistro };
    shellByPtyId.set(ptyId, found);
    return found;
  } catch {
    return {};
  }
}

/**
 * The paths as text for the pane, each one word for its shell, joined with a
 * single space. One the shell cannot take as it is stays out, and is named.
 */
export async function pathsForPane(ptyId: string, paths: string[]): Promise<string> {
  const { platform } = window.electronAPI;
  const { shell, wslDistro } = await ptyShell(ptyId);
  const left: string[] = [];
  const words = paths.flatMap((p) => {
    const word = quotePathForPane(p, platform, shell, wslDistro);
    if (word === null) left.push(p.split(platform === 'win32' ? '\\' : '/').pop() || p);
    return word ?? [];
  });
  if (left.length > 0) {
    useStore.getState().pushToast({ level: 'warn', message: translate('terminal.pathNotTyped', { name: left.join(', ') }) });
  }
  return words.join(' ');
}
