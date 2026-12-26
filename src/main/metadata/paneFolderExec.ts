import { execFile, type ExecFileOptions } from 'node:child_process';
import { promisify } from 'node:util';
import { gitSlots } from '../git/gitSlots';
import { resolveExecutable } from '../../shared/exeSearch';
import { GIT_KNOWN_READ_SETTINGS, GIT_READ_ENV, GIT_READ_SETTINGS, NO_COMMAND_HOOKS, programArgsIn } from '../../shared/gitReads';
import { within } from '../pty/gitContextWatch';
import { networkRepoRefusal } from '../pty/networkRepo';

const execFileAsync = promisify(execFile);

/** `code` of the error a call fails with where the repository is at a network address that is not read. */
export const NETWORK_REPO = 'NETWORK_REPO';
/** The same for each reason git is not started. */
const CODE = { network: NETWORK_REPO, silent: 'ETIMEDOUT', unknown: 'UNREAD_REPO' } as const;

/** A bare repository is used only where it is named. */
const BARE = ['safe.bareRepository', 'explicit'] as const;
/** How long the look at a repository's own settings may take. */
const SETTINGS_TIMEOUT_MS = 10_000;

type PaneFolderOptions = ExecFileOptions & {
  cwd: string;
  /** The person asked for this folder: its repository is read wherever it is. */
  requested?: boolean;
  /** Someone waits for this read: it is started at once. Where a repository may be read stays as it is. */
  asked?: boolean;
};

/** A read someone waits for starts at once, any other when git has room (gitSlots.ts). */
const inTurn = <T>({ requested, asked }: PaneFolderOptions, work: () => Promise<T>): Promise<T> =>
  requested || asked ? gitSlots.runAsked(work) : gitSlots.runBackground(work);

/** Fails where git is not to be started. */
async function checkFolder(cmd: string, { cwd, requested }: PaneFolderOptions): Promise<void> {
  const refusal = requested ? null : await networkRepoRefusal(cwd);
  if (refusal) throw Object.assign(new Error(`${cmd} is not started in this folder (${refusal})`), { code: CODE[refusal] });
}

/**
 * Runs `git` or `gh` where wmux asks about a pane's folder on its own (branch,
 * change counts, pull request, files two worktrees both change). A repository
 * at a network address is not read, as in the branch watcher
 * (networkServers.ts): there the call fails and nothing is started, nor in a
 * folder that does not answer. git runs with the settings of wmux's own reads
 * (gitReads.ts), and like the git that gh runs it uses a bare repository only
 * where it is named.
 */
export async function execInPaneFolder(cmd: string, args: string[], opts: PaneFolderOptions, settings = GIT_READ_SETTINGS): Promise<{ stdout: string }> {
  await checkFolder(cmd, opts);
  const env = { ...(opts.env ?? process.env) };
  if (cmd === 'git') {
    args = [...settings, '-c', BARE.join('='), ...args];
    Object.assign(env, GIT_READ_ENV);
  } else {
    const n = Number(env.GIT_CONFIG_COUNT) || 0;
    Object.assign(env, NO_COMMAND_HOOKS, { GIT_CONFIG_COUNT: String(n + 1), [`GIT_CONFIG_KEY_${n}`]: BARE[0], [`GIT_CONFIG_VALUE_${n}`]: BARE[1] });
  }
  // By its absolute path, as found on PATH (exeSearch.ts).
  const run = () => execFileAsync(resolveExecutable(cmd, { env }), args, { ...opts, env, encoding: 'utf8', windowsHide: true });
  // gh waits for the network, not for the disk: it takes no slot.
  const { stdout } = await (cmd === 'git' ? inTurn(opts, run) : run());
  return { stdout };
}

/**
 * execInPaneFolder for a git command that reads or merges the files
 * themselves (status, diff, a dry-run merge): without the content filters and
 * merge drivers the repository's own settings define.
 */
export async function readFilesInPaneFolder(cmd: string, args: string[], opts: PaneFolderOptions): Promise<{ stdout: string }> {
  await checkFolder(cmd, opts);
  // One turn for both: the look's time limit does not run while this waits for it.
  return inTurn(opts, () => lookThenRead(cmd, args, opts));
}

async function lookThenRead(cmd: string, args: string[], opts: PaneFolderOptions): Promise<{ stdout: string }> {
  let failure: unknown = Object.assign(new Error('the folder does not answer'), { code: 'ETIMEDOUT' });
  const look = programArgsIn(opts.cwd, async (a) => (await execInPaneFolder(cmd, a, opts)).stdout).catch((err: unknown) => { failure = err; });
  const programs = await within(look, SETTINGS_TIMEOUT_MS);
  if (!programs) throw failure;
  return execInPaneFolder(cmd, [...programs, ...args], opts, GIT_KNOWN_READ_SETTINGS);
}
