import { driveTrouble, folderAnswers } from '../main/pty/networkRepo';
import type { DriveTrouble } from '../shared/suspendedSession';
import { isWslShell } from '../shared/wsl';

type Pane = { cmd: string; cwd: string };
/** How soon a drive is asked again for a pane that waits for it. */
const AGAIN_MS = 5_000;
/** Nothing to look at here: a WSL pane's folder is its distribution's. */
const isElsewhere = (pane: Pane): boolean => !pane.cwd || isWslShell(pane.cmd);

/**
 * Whether the drive of a pane's folder answers (folderAnswers). Asked before
 * every start in it, which holds every pane up for as long as the drive is
 * silent.
 */
export async function paneDriveAnswers(pane: Pane): Promise<boolean> {
  return isElsewhere(pane) || folderAnswers(pane.cwd);
}

/**
 * What a stored pane has to wait for before its folder is looked at and it
 * starts there again: a drive that does not answer, or one that is not
 * connected. Null when it can start; a folder that is gone from its drive is
 * the caller's to deal with. While `waits` says so the drive is asked again.
 */
export async function paneDriveTrouble(pane: Pane, waits: () => boolean = () => false): Promise<DriveTrouble | null> {
  if (isElsewhere(pane)) return null;
  for (;;) {
    const trouble = await driveTrouble(pane.cwd);
    if (!trouble || !waits()) return trouble;
    await new Promise((resolve) => setTimeout(resolve, AGAIN_MS));
  }
}

/** Why a pane does not start now. A stored one is kept as it is, for later. */
export class PaneWaitsForDrive extends Error {
  constructor(cwd: string, readonly trouble: DriveTrouble) {
    super(`${cwd} is not available: its drive ${trouble === 'silent' ? 'does not answer' : 'is not connected'}.`);
  }
}
