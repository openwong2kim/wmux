import { quotePathForPane } from '../../shared/panePath';
import { t as translate } from '../i18n';
import { useStore } from '../stores';

/** ptyId → its shell executable. A pane's shell never changes, so one lookup per pane. */
const shellByPtyId = new Map<string, string>();

/** The pane's shell executable from the pty list, or undefined when unknown. */
export async function ptyShell(ptyId: string): Promise<string | undefined> {
  const known = shellByPtyId.get(ptyId);
  if (known) return known;
  try {
    const shell = (await window.electronAPI.pty.list()).find((s) => s.id === ptyId)?.shell;
    if (shell) shellByPtyId.set(ptyId, shell);
    return shell;
  } catch {
    return undefined;
  }
}

/**
 * The paths as text for the pane, each one word for its shell, joined with a
 * single space. One the shell cannot take as it is stays out, and is named.
 */
export async function pathsForPane(ptyId: string, paths: string[]): Promise<string> {
  const { platform } = window.electronAPI;
  const shell = await ptyShell(ptyId);
  const left: string[] = [];
  const words = paths.flatMap((p) => {
    const word = quotePathForPane(p, platform, shell);
    if (word === null) left.push(p.split(platform === 'win32' ? '\\' : '/').pop() || p);
    return word ?? [];
  });
  if (left.length > 0) {
    useStore.getState().pushToast({ level: 'warn', message: translate('terminal.pathNotTyped', { name: left.join(', ') }) });
  }
  return words.join(' ');
}
