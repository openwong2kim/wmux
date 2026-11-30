/**
 * The workspace shell (WorkspaceProfile.shell / wslDistro) at create time.
 *
 * Every create of a new pane for a workspace goes through `withPaneShell`,
 * `withPaneShellThen` or `withPaneShellFrom` (or, where no await may sit
 * between the workspace and its create, the pure `resolvePaneShell`). The
 * detected shells are read only when the workspace names a shell, so a
 * create for a workspace without one asks main for nothing new and gets
 * exactly what withDefaultShell gave it.
 *
 * Nothing here is a new way to set a shell: the value is the profile the
 * user saved in the workspace's profile dialog, and it reaches main as the
 * pty.create `shell` / `wslDistro` options every create already carries,
 * where main applies its own checks.
 */
import type { WorkspaceProfile } from '../../shared/types';
import { isWslShellPath } from '../../shared/wslDistro';
import { useStore } from '../stores';
import { t } from '../i18n';
import { resolvePaneShell, shellDisplayName, type PaneShellResolution, type PtyCreateOptions, type ShellCatalog } from './ptyCreateOptions';

// Shell detection runs synchronous file probes on main's thread: a burst of
// creates (a restore, several splits) shares one answer for a few seconds.
const CATALOG_TTL_MS = 5_000;
const catalogCache = new Map<boolean, { at: number; value: Promise<ShellCatalog | null> }>();

/**
 * Read the shells (and, when `withDistros`, the WSL distributions) main
 * detects now. Null when it cannot answer. Answers are shared for a few
 * seconds; a failed read is not kept.
 */
export function readShellCatalog(withDistros: boolean): Promise<ShellCatalog | null> {
  const fresh = (key: boolean) => {
    const entry = catalogCache.get(key);
    return entry && Date.now() - entry.at < CATALOG_TTL_MS ? entry.value : null;
  };
  // A read with distributions answers one without them too.
  const cached = fresh(withDistros) ?? (withDistros ? null : fresh(true));
  if (cached) return cached;
  const value = fetchShellCatalog(withDistros);
  catalogCache.set(withDistros, { at: Date.now(), value });
  void value.then((v) => {
    if (v === null && catalogCache.get(withDistros)?.value === value) catalogCache.delete(withDistros);
  });
  return value;
}

/** Forget the shared catalog: the next create reads what main detects now (a profile was just saved). */
export function forgetShellCatalog(): void {
  catalogCache.clear();
}

async function fetchShellCatalog(withDistros: boolean): Promise<ShellCatalog | null> {
  const api = window.electronAPI?.shell;
  if (!api?.list) return null;
  try {
    const [shells, distros] = await Promise.all([
      api.list(),
      withDistros && api.wslDistros ? api.wslDistros().catch(() => null) : Promise.resolve(null),
    ]);
    return { shells: shells.map((s) => s.path), wslDistros: distros };
  } catch {
    return null;
  }
}

/** Test hook: drop the shared catalog. */
export function resetShellCatalogCacheForTest(): void {
  forgetShellCatalog();
}

/** How a workspace shell choice reads to the user: "PowerShell 7", "WSL (Ubuntu)". */
export function workspaceShellLabel(shell: string, wslDistro?: string, name?: string): string {
  const base = name || shellDisplayName(shell);
  return wslDistro ? `${base} (${wslDistro})` : base;
}

// Told once per workspace and choice in a run: every split would repeat it.
const staleTold = new Set<string>();

/** One warning toast: the workspace's shell (or its WSL distribution) is gone, new panes use the default shell. */
export function noticeStaleWorkspaceShell(workspaceId: string | undefined, stale: NonNullable<PaneShellResolution<unknown>['stale']>): void {
  const key = `${workspaceId ?? ''}\u0000${stale.shell}\u0000${stale.wslDistro ?? ''}`;
  if (staleTold.has(key)) return;
  staleTold.add(key);
  console.warn(`[Terminal] workspace ${workspaceId ?? '-'}: ${stale.reason === 'distro' ? `WSL distribution ${stale.wslDistro}` : `shell ${stale.shell}`} is no longer detected; using the default shell`);
  const message = stale.reason === 'distro' && stale.wslDistro
    ? t('workspaceProfile.distroStaleToast', { distro: stale.wslDistro })
    : t('workspaceProfile.shellStaleToast', { shell: workspaceShellLabel(stale.shell, stale.wslDistro) });
  useStore.getState().pushToast({ level: 'warn', message });
}

/** Test hook: forget which stale choices were told. */
export function resetStaleShellNoticesForTest(): void {
  staleTold.clear();
}

/**
 * Fill in the shell a new pane of this workspace starts in (resolvePaneShell),
 * reading the detected shells first when the workspace names one. A choice
 * no longer detected falls back to the global default with one notice.
 */
export async function withPaneShell<T extends PtyCreateOptions>(
  options: T,
  profile: WorkspaceProfile | undefined,
  defaultShell: string | undefined,
): Promise<T & { shell?: string; wslDistro?: string }> {
  const decided = resolvePaneShell(options, profile, defaultShell, null);
  // Nothing to check: no workspace shell, or the create's own shell or a WSL
  // share folder already decided before the workspace's turn.
  if (decided.source !== 'workspace') return decided.options;
  return withPaneShellFrom(options, profile, defaultShell, await readWorkspaceShellCatalog(profile));
}

/**
 * withPaneShell for a create whose callers rely on its timing (the empty-leaf
 * funnel, a surface's self-create, the GitHub sign-in tab): with nothing to
 * check, `create` runs in the same tick, exactly as before the workspace
 * shell existed; only a workspace that names a shell waits for the catalog.
 */
export function withPaneShellThen<T extends PtyCreateOptions, R>(
  options: T,
  profile: WorkspaceProfile | undefined,
  defaultShell: string | undefined,
  create: (options: T & { shell?: string; wslDistro?: string }) => Promise<R>,
): Promise<R> {
  const decided = resolvePaneShell(options, profile, defaultShell, null);
  if (decided.source !== 'workspace') return create(decided.options);
  return readWorkspaceShellCatalog(profile).then((catalog) => create(withPaneShellFrom(options, profile, defaultShell, catalog)));
}

/** The catalog a create for this workspace needs: null (nothing read) when the workspace names no shell. */
export async function readWorkspaceShellCatalog(profile: WorkspaceProfile | undefined): Promise<ShellCatalog | null> {
  const wanted = profile?.shell;
  if (!wanted) return null;
  return readShellCatalog(isWslShellPath(wanted) && !!profile?.wslDistro);
}

/**
 * withPaneShell with a catalog read earlier (readWorkspaceShellCatalog), for
 * a create that must not await between its last check and its spawn. With
 * no catalog for a workspace that names a shell (main could not list its
 * shells, or the profile changed after the read), the choice cannot be
 * checked, so the create takes the global default rather than risk a failed
 * spawn; nothing is claimed missing, so no notice either.
 */
export function withPaneShellFrom<T extends PtyCreateOptions>(
  options: T,
  profile: WorkspaceProfile | undefined,
  defaultShell: string | undefined,
  catalog: ShellCatalog | null,
): T & { shell?: string; wslDistro?: string } {
  if (catalog === null && profile?.shell) {
    const unchecked = resolvePaneShell(options, { ...profile, shell: undefined, wslDistro: undefined }, defaultShell, null);
    if (resolvePaneShell(options, profile, defaultShell, null).source === 'workspace') {
      console.warn(`[Terminal] workspace ${options.workspaceId ?? '-'}: could not check its shell ${profile.shell}; using the default shell`);
    }
    return unchecked.options;
  }
  const resolved = resolvePaneShell(options, profile, defaultShell, catalog);
  if (resolved.stale) noticeStaleWorkspaceShell(options.workspaceId, resolved.stale);
  if (resolved.unchecked) console.warn(`[Terminal] workspace ${options.workspaceId ?? '-'}: could not confirm its shell ${profile?.shell ?? ''}${profile?.wslDistro ? ` (${profile.wslDistro})` : ''}; using the default shell`);
  return resolved.options;
}
