// Adapted from MonoCode (hardbeat920/monocode@6bd432ca, src/shared/lib/paths.ts), MIT License, Copyright (c) 2026 Nick
//
// Only the display helpers the transcript fold needs. Shared by the daemon and
// the renderer, so there is no platform probe: a path is treated as Windows by
// its own shape.

function windowsPath(path: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\") || path.startsWith("//");
}

export function slash(path: string): string {
  return windowsPath(path) ? path.replace(/\\/g, "/") : path;
}

function trimSlash(path: string): string {
  return slash(path).replace(/\/+$/, "") || "/";
}

/** Stable comparison key for Windows paths without changing their display case. */
export function pathKey(path: string): string {
  const normalized = trimSlash(path);
  return /^[A-Za-z]:(?:\/|$)/.test(normalized) || normalized.startsWith("//")
    ? normalized.toLowerCase()
    : normalized;
}

/** Path relative to cwd when it lives under the project, otherwise unchanged. */
export function displayPath(path: string, cwd?: string): string {
  const normalized = trimSlash(path);
  const base = cwd ? trimSlash(cwd) : undefined;
  if (base && base !== "~") {
    const key = pathKey(normalized);
    const baseKey = pathKey(base);
    if (key === baseKey) {
      return normalized.split("/").filter(Boolean).pop() || normalized;
    }
    const prefix = `${base}/`;
    if (key.startsWith(`${baseKey}/`)) {
      return normalized.slice(prefix.length);
    }
  }
  return normalized;
}

/**
 * A title or command with the chat's own directory left out of the paths in it
 * ("src/a.ts", not "/repo/src/a.ts"). On Windows either separator matches, and
 * the drive letter in either case; a drive root (C:\) is no prefix to drop,
 * and a UNC share (\\srv\share\repo) keeps its leading \\.
 */
export function relativeToCwd(text: string, cwd: string): string {
  const base = cwd.replace(/[\\/]+$/, '');
  if (!base || base === '~' || /^[A-Za-z]:$/.test(base)) return text;
  const escape = (part: string) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const drive = /^([A-Za-z]):/.exec(base);
  // A UNC share (\\srv\share) keeps its two leading separators.
  const unc = /^[\\/]{2}(?![\\/])/.test(base);
  const parts = (unc ? base.slice(2) : base).split(/[\\/]+/).map((part, index) =>
    index === 0 && drive ? `[${drive[1].toLowerCase()}${drive[1].toUpperCase()}]:` : escape(part)).join('[\\\\/]');
  const pattern = unc ? `[\\\\/]{2}${parts}` : parts;
  // Only where a path starts (line start, after a space, quote, = or paren): "/var/tmp/x" stays whole under "/tmp".
  return text.replace(new RegExp(`(^|[\\s'"=(:])${pattern}[\\\\/]`, 'g'), '$1');
}

// eslint-disable-next-line no-control-regex -- finding them is the point
const BREAKS_LINE = /[\x00-\x1f\x7f\u2028\u2029]/g;

/** Whether a path has a character that no line can show. */
export function pathBreaksLine(path: string): boolean {
  return path.search(BREAKS_LINE) >= 0;
}

/**
 * A path in quotes, on one line. Its backslashes stay single, as people write
 * them (JSON would double them); a character that would break the line is
 * written as `[U+000A]`.
 */
export function quotePath(path: string): string {
  return `"${path.replace(BREAKS_LINE, (char) => `[U+${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}]`)}"`;
}
