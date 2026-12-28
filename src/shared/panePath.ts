/**
 * A file path as text for a pane: dropped, pasted or inserted, it has to reach
 * the program there as one path, whatever is in the name. The pane's shell
 * decides the quoting. An agent running in the pane gets the same text, so a
 * name stays in one plain pair of quotes wherever the shell allows it: that is
 * the form Claude Code and Codex take a picture in.
 */
import { isWslShell, toWslPath } from './imagePaste';
import { wslShareToLinux } from './wslPaths';

export type PaneShellKind = 'posix' | 'powershell' | 'cmd' | 'unknown';

/** C0 (incl. \t \n \r ESC), DEL and C1. A path holding one is never typed. */
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;

/** Characters every POSIX shell (and fish) reads literally in a bare word. */
const BARE_POSIX_RE = /^[\p{L}\p{M}0-9_@%+=:,./-]+$/u;
/** Characters PowerShell and cmd.exe both read literally in a bare argument. */
const BARE_WINDOWS_RE = /^[\p{L}\p{M}0-9_.:\\/-]+$/u;

/** Not literal between double quotes in a POSIX shell (`!`: bash and zsh history). */
const POSIX_DOUBLE_QUOTE_UNSAFE_RE = /[$`"\\!]/;

/**
 * Characters that are not literal inside double quotes in PowerShell (`$`, a
 * backtick, `"` and the Unicode double quotes it also ends a string on) or in
 * cmd.exe (`%`, and `!` under delayed expansion). Without any of them a
 * double-quoted path reads the same in both.
 */
const WINDOWS_DOUBLE_QUOTE_UNSAFE_RE = /[$`%!"\u201C-\u201E]/;

/** What cmd.exe cannot read literally even inside double quotes. */
const CMD_UNQUOTABLE_RE = /"|%[^%]+%/;

/** PowerShell treats all four of these as a single quote inside '...'. */
const POWERSHELL_SINGLE_QUOTES_RE = /['\u2018\u2019\u201A\u201B]/g;

/** The rules a shell executable reads by. Outside Windows a shell we do not know is taken for a POSIX one. */
export function paneShellKind(platform: string | undefined, shell: string | undefined): PaneShellKind {
  const base = (shell ?? '').toLowerCase().split(/[\\/]/).pop() ?? '';
  if (base.includes('pwsh') || base.includes('powershell')) return 'powershell';
  if (platform !== 'win32') return 'posix';
  if (base === 'cmd' || base === 'cmd.exe') return 'cmd';
  if (base.includes('bash') || /^(sh|zsh|fish|dash|ksh)(\.exe)?$/.test(base) || isWslShell(shell)) return 'posix';
  return 'unknown';
}

function quotePosix(p: string, drivePath = false): string {
  if (BARE_POSIX_RE.test(p)) return p;
  if (!POSIX_DOUBLE_QUOTE_UNSAFE_RE.test(p)) return `"${p}"`;
  // A backslash goes outside the quotes, where fish reads it like bash and zsh.
  // After a drive letter it is only the separator and stays, so the path is one
  // quoted word for an agent too.
  return `'${p.replace(drivePath ? /'/g : /['\\]/g, (c) => (c === "'" ? `'\\''` : `'\\\\'`))}'`;
}

/** Null: this shell cannot read the path literally, or it is not known and the two Windows rules disagree. */
function quoteWindows(p: string, kind: PaneShellKind): string | null {
  if (BARE_WINDOWS_RE.test(p)) return p;
  if (!WINDOWS_DOUBLE_QUOTE_UNSAFE_RE.test(p)) return `"${p}"`;
  if (kind === 'powershell') return `'${p.replace(POWERSHELL_SINGLE_QUOTES_RE, '$&$&')}'`;
  if (kind === 'cmd' && !CMD_UNQUOTABLE_RE.test(p)) return `"${p}"`;
  return null;
}

/**
 * `p` as one word for the pane's shell, or null when it cannot be typed there
 * as it is. `wslDistro`: the distribution a WSL pane runs, when known.
 */
export function quotePathForPane(p: string, platform: string | undefined, shell?: string, wslDistro?: string): string | null {
  if (!p || CONTROL_CHAR_RE.test(p)) return null;
  const kind = paneShellKind(platform, shell);
  if (kind !== 'posix') return quoteWindows(p, kind);
  if (platform !== 'win32') return quotePosix(p);
  if (isWslShell(shell)) {
    // Explorer names a file inside WSL by its share; the pane by its Linux
    // path, unless the file is in another distribution, which it cannot see.
    const share = wslShareToLinux(p);
    if (share) {
      const other = wslDistro && wslDistro.toLowerCase() !== share.distro.toLowerCase();
      return other ? null : quotePosix(share.linuxPath);
    }
    // WSL sees a Windows drive under /mnt only, as for a pasted picture.
    const mounted = toWslPath(p);
    if (mounted) return quotePosix(mounted);
  }
  return quotePosix(p, !p.startsWith('\\\\'));
}
