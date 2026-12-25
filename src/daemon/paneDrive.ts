import { folderAnswers } from '../main/pty/networkRepo';
import { isWslShell } from '../shared/wsl';

/**
 * Whether the drive of a pane's folder answers (folderAnswers). Asked before
 * the daemon looks at that folder, or starts a program in it: both hold every
 * pane up for as long as the drive is silent. True where there is nothing to
 * look at here: a WSL pane's folder is its distribution's.
 */
export async function paneDriveAnswers(pane: { cmd: string; cwd: string }, patience?: number | (() => boolean)): Promise<boolean> {
  return !pane.cwd || isWslShell(pane.cmd) || folderAnswers(pane.cwd, patience);
}

/** Why a pane does not start. A stored one is kept as it is, for later. */
export class PaneDriveSilent extends Error {
  constructor(cwd: string) { super(`${cwd} is not available: its drive does not answer.`); }
}
