import { execFile, type ExecFileOptions } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveExecutable } from '../../shared/exeSearch';
import { networkRepoRefusal } from '../pty/networkRepo';

const execFileAsync = promisify(execFile);

/** `code` of the error a call fails with where the repository is at a network address that is not read. */
export const NETWORK_REPO = 'NETWORK_REPO';
/** The same for each reason git is not started. */
const CODE = { network: NETWORK_REPO, silent: 'ETIMEDOUT', unknown: 'UNREAD_REPO' } as const;

/**
 * Runs `git` or `gh` where wmux asks about a pane's folder on its own (branch,
 * change counts, pull request). A repository at a network address is not read,
 * as in the branch watcher (networkServers.ts): there the call fails and
 * nothing is started, nor in a folder that does not answer.
 */
export async function execInPaneFolder(
  cmd: string,
  args: string[],
  opts: ExecFileOptions & { cwd: string },
): Promise<{ stdout: string }> {
  const refusal = await networkRepoRefusal(opts.cwd);
  if (refusal) throw Object.assign(new Error(`${cmd} is not started in this folder (${refusal})`), { code: CODE[refusal] });
  // By its absolute path, as found on PATH (exeSearch.ts).
  const { stdout } = await execFileAsync(resolveExecutable(cmd, { env: opts.env }), args, { ...opts, encoding: 'utf8', windowsHide: true });
  return { stdout };
}
