import { useEffect, useLayoutEffect, useRef, useCallback, useState, type CSSProperties } from 'react';
import { useCustomAgentPickers } from '../../hooks/useCustomAgentPickers';
import { launchCustomAgentFromPicker } from '../../utils/customAgentPickerLaunch';
import { customAgentPickerLabel, customAgentPickerReason } from '../customAgentPickerCopy';
import { customAgentPickerAvailable } from '../../../shared/customAgents';
import { handleRpcMethod } from '../../hooks/useRpcBridge';
import { LAYOUT_PRESETS } from '../../../shared/layoutPresets';
import { useStore } from '../../stores';
import { useT } from '../../hooks/useT';
import { createWorkspaceWithRemotePane } from '../../utils/remotePaneWorkspace';
import { destroyRemoteSessions } from '../../utils/remoteSessionTeardown';
import AttachRemoteModal from './AttachRemoteModal';
import { selectPcRailVisible } from '../../stores/selectors/pcRail';
import AddRemotePaneModal from '../Remote/AddRemotePaneModal';
import { showWorkspaces } from '../../utils/showWorkspaces';
import { BUILTIN_COMPANY_PRESETS, type CompanyPreset } from '../../../shared/companyPreset';
import { companyNeedsReview, type WmuxProjectCompany } from '../../../shared/wmuxProjectConfig';
import { companyFileFolder } from '../../utils/makeCompany';
import { probeProjectConfig } from '../../utils/projectConfigProbe';
import { shortDir } from '../../utils/shortDir';
import CompanyPresetDialog from './CompanyPresetDialog';
import CompanyFileReviewDialog from './CompanyFileReviewDialog';
import { isValidWslDistroName } from '../../../shared/wslDistro';
import { wslShareToLinux } from '../../../shared/wslPaths';
import { fixedFlyoutPosition } from '../../utils/fixedFlyoutPosition';
import { IconChevron } from '../icons';

interface PresetPickerProps {
  onClose: () => void;
  /** Viewport-fixed anchor (left/top px). The default `absolute right-2
   *  top-10` placement predates the Bridge titlebar (#409) and only works
   *  inside the sidebar's positioning context — rendered from the titlebar
   *  it resolved against the full-width header and the menu opened at the
   *  far RIGHT edge of the window (owner-reported). The titlebar measures
   *  its + button and passes the anchor instead. */
  anchorStyle?: CSSProperties;
}

export default function PresetPicker({ onClose, anchorStyle }: PresetPickerProps) {
  const t = useT();
  const addWorkspace = useStore((s) => s.addWorkspace);
  const addWorkspaceWithPreset = useStore((s) => s.addWorkspaceWithPreset);
  const ref = useRef<HTMLDivElement>(null);
  // Selecting "Attach remote workspace…" swaps this dropdown for the modal
  // rather than closing it — AttachRemoteModal owns its own full-screen
  // backdrop dismissal, and the whole thing closes via the same onClose the
  // picker itself uses once the modal is done.
  const [attachRemoteOpen, setAttachRemoteOpen] = useState(false);
  // A "Pair again" opens AppLayout's own copy of the attach dialog; two
  // stacked copies would fight over focus and Escape, so this one yields.
  const remoteRepairHostId = useStore((s) => s.remoteRepairHostId);
  // The sidebar's Remote hub owns "Other computers"; this entry opens it
  // there. Only when no hub is mounted (the sidebar nav is not rendered) does
  // the attach dialog open here instead, so the entry never goes dead.
  const remoteHubMounted = useStore((s) => s.remoteHubMounted > 0);
  const openRemoteHub = useStore((s) => s.openRemoteHub);
  // PC rail: with a computer paired, the computer column lists its
  // workspaces, so the one-by-one attach entry is retired. With none it stays
  // as the way in, exactly as before.
  const pcColumnShown = useStore(selectPcRailVisible);
  const handleAttachRemote = useCallback(() => {
    if (remoteHubMounted) {
      openRemoteHub();
      onClose();
    } else {
      setAttachRemoteOpen(true);
    }
  }, [remoteHubMounted, openRemoteHub, onClose]);
  useEffect(() => {
    if (remoteRepairHostId) onClose();
  }, [remoteRepairHostId, onClose]);

  // #1323 — "Empty — remote" is offered only while at least one host is
  // paired; with none, this menu renders exactly the rows it always did.
  // Pairing is app-wide, so the question is asked of the host list, not of a
  // workspace. A rejected read leaves the row out rather than surfacing here.
  const [hasPairedHost, setHasPairedHost] = useState(false);
  useEffect(() => {
    let cancelled = false;
    window.electronAPI?.remote?.hostsList?.()
      .then((list) => { if (!cancelled) setHasPairedHost(list.length > 0); })
      .catch(() => { /* no row */ });
    return () => { cancelled = true; };
  }, []);
  // Same swap as attachRemoteOpen: the dropdown gives way to the host picker
  // the ⋮ menu's remote entries open (AddRemotePaneModal).
  const [remotePaneOpen, setRemotePaneOpen] = useState(false);
  // A company preset picked: its dialog replaces the dropdown.
  const [companyPreset, setCompanyPreset] = useState<CompanyPreset | null>(null);
  // The active workspace's folder keeps a company in its wmux.json: the row
  // first under Company. The menu reads the file again when it opens.
  const activeWorkspaceId = useStore((s) => s.activeWorkspaceId);
  const project = useStore((s) => s.projectConfigs[s.activeWorkspaceId]);
  useEffect(() => {
    void probeProjectConfig(activeWorkspaceId);
  }, [activeWorkspaceId]);
  const fileFolder = project?.configPath ? companyFileFolder(project.configPath) : undefined;
  const fileCompany = project?.config?.company;
  // Picked: its review while it waits for one, else the dialog filled from it.
  // Nothing is made from the menu itself.
  const [fileCompanyOpen, setFileCompanyOpen] = useState<
    { review: string } | { company: WmuxProjectCompany; folder: string } | null
  >(null);
  // Branches on the file as it is now, not on the menu's copy of it.
  const pickFileCompany = async () => {
    const fresh = await probeProjectConfig(activeWorkspaceId);
    const picked = fresh?.config?.company;
    if (dismissedRef.current || !fresh?.configPath || !picked) return;
    setFileCompanyOpen(companyNeedsReview(fresh)
      ? { review: activeWorkspaceId }
      : { company: picked, folder: companyFileFolder(fresh.configPath) });
  };
  // The modal calls onCreated after its host round-trip (up to the request
  // timeout) with no check that it is still on screen, and every way out of it
  // (Escape, backdrop, a repair) unmounts this picker. A mint that lands after
  // that was cancelled: creating the workspace then would switch the user's
  // screen to something they backed out of, and a retry would leave two. The
  // session exists on the host by then, so it is destroyed rather than left
  // running (#1129). The happy path never sees the flag — the modal calls
  // onCreated before onClose. Reset on mount so a StrictMode re-mount counts
  // as mounted.
  const dismissedRef = useRef(false);
  useEffect(() => {
    dismissedRef.current = false;
    return () => { dismissedRef.current = true; };
  }, []);
  const handleRemotePaneCreated = useCallback((hostId: string, sessionId: string, remoteWorkspaceId: string) => {
    if (dismissedRef.current) {
      destroyRemoteSessions([{ hostId, sessionId }]);
      return;
    }
    createWorkspaceWithRemotePane(useStore.getState, destroyRemoteSessions, { hostId, sessionId, remoteWorkspaceId });
    showWorkspaces(useStore.getState());
  }, []);
  // After a late onCreated the modal calls onClose too, and onClose is the
  // parent's: one open state per + button. A dismissed picker's call would
  // close the picker the user has since reopened from the same + — mid-retry,
  // which would then throw the retry's own session away. Once dismissed, this
  // picker's modal closes nothing.
  const handleRemotePaneClose = useCallback(() => {
    if (!dismissedRef.current) onClose();
  }, [onClose]);

  // The operator's custom agents offered in the pickers, read again on open.
  const customPickers = useCustomAgentPickers(true);
  const pickCustomAgent = useCallback(async (stem: string) => {
    onClose();
    const result = await launchCustomAgentFromPicker(stem, {
      readAgents: async () => (await window.electronAPI?.fanout?.getCustomAgents?.())?.agents,
      askApproval: async (s) => window.electronAPI?.fanout?.askCustomAgentApproval?.(s),
      spawn: async (params) => (await handleRpcMethod('fanout.spawnWorkspace', params)) as { workspaceId?: string; error?: string },
    });
    // Opened from Fleet's "New agent" too: the person lands on the new workspace.
    if (result.ok) {
      showWorkspaces(useStore.getState());
      return;
    }
    if (result.reason === 'cancelled') return;
    useStore.getState().pushToast({
      level: 'error',
      message: result.reason === 'no-folder' ? t('customAgentPicker.noFolder') : result.reason === 'unavailable' ? t('customAgentPicker.reasonRemoved') : t('customAgentPicker.failed', { error: result.error ?? '' }),
    });
  }, [onClose, t]);

  const handleSelect = useCallback((presetId: string | null) => {
    if (presetId === null) {
      // Empty workspace (single leaf, same as before)
      addWorkspace();
    } else {
      addWorkspaceWithPreset(presetId);
    }
    showWorkspaces(useStore.getState());
    onClose();
  }, [addWorkspace, addWorkspaceWithPreset, onClose]);

  const handleBrowseFolder = useCallback(async () => {
    const folders = await window.electronAPI?.dialog?.pickFolder();
    if (folders && folders.length > 0) {
      const folderPath = folders[0];
      const folderName = folderPath.split(/[/\\]/).filter(Boolean).pop() || 'Workspace';
      addWorkspace(folderName, { startupCwd: folderPath });
      showWorkspaces(useStore.getState());
      onClose();
    }
  }, [addWorkspace, onClose]);

  // "Browse WSL folder…": Windows only, and only while `wsl --list` names at
  // least one distro. A rejected read (or a name that is not a plain distro
  // name) leaves the row out, like the paired-host probe above.
  const [wslDistros, setWslDistros] = useState<string[]>([]);
  const [wslListOpen, setWslListOpen] = useState(false);
  const wslListOpenRef = useRef(false);
  wslListOpenRef.current = wslListOpen;
  const wslTriggerRef = useRef<HTMLButtonElement>(null);
  const wslFlyoutRef = useRef<HTMLDivElement>(null);
  // The menu clips overflow (it scrolls), which would hide an absolute flyout,
  // so the flyout is position: fixed and placed from the trigger row's
  // viewport rect: when it opens, and again on window resize or menu scroll.
  const placeWslFlyout = useCallback(() => {
    const flyout = wslFlyoutRef.current;
    const trigger = wslTriggerRef.current;
    if (!flyout || !trigger) return;
    const r = trigger.getBoundingClientRect();
    const pos = fixedFlyoutPosition(
      { left: r.left, right: r.right, top: r.top },
      { width: flyout.offsetWidth, height: flyout.offsetHeight },
      { width: window.innerWidth, height: window.innerHeight },
    );
    flyout.style.left = `${pos.left}px`;
    flyout.style.top = `${pos.top}px`;
  }, []);
  // Before paint, so the flyout's first frame is already beside its row.
  useLayoutEffect(() => {
    if (!wslListOpen) return;
    placeWslFlyout();
    const menu = ref.current;
    window.addEventListener('resize', placeWslFlyout);
    menu?.addEventListener('scroll', placeWslFlyout);
    return () => {
      window.removeEventListener('resize', placeWslFlyout);
      menu?.removeEventListener('scroll', placeWslFlyout);
    };
  }, [wslListOpen, placeWslFlyout]);
  // Keyboard opens move focus into the flyout; hover opens leave it alone.
  const wslFocusFirst = useRef(false);
  useEffect(() => {
    if (wslListOpen && wslFocusFirst.current) {
      wslFocusFirst.current = false;
      wslFlyoutRef.current?.querySelector<HTMLButtonElement>('[data-wsl-distro]')?.focus();
    }
  }, [wslListOpen]);
  useEffect(() => {
    if (window.electronAPI?.platform !== 'win32') return;
    let cancelled = false;
    window.electronAPI?.shell?.wslDistros?.()
      .then((names) => { if (!cancelled) setWslDistros(names.filter(isValidWslDistroName)); })
      .catch(() => { /* no row */ });
    return () => { cancelled = true; };
  }, []);
  const browseWslFolder = useCallback(async (distro: string) => {
    if (!isValidWslDistroName(distro)) return;
    // Close the menu on the click, not after the dialog: the dialog is modal
    // and a cancelled pick would otherwise leave the menu open behind it.
    onClose();
    const folders = await window.electronAPI?.dialog?.pickFolder(`\\\\wsl.localhost\\${distro}\\home`);
    if (folders && folders.length > 0) {
      const folderPath = folders[0];
      const share = wslShareToLinux(folderPath);
      const folderName = (share && share.linuxPath === '/')
        ? share.distro
        : folderPath.split(/[/\\]/).filter(Boolean).pop() || 'Workspace';
      addWorkspace(folderName, { startupCwd: folderPath });
      showWorkspaces(useStore.getState());
    }
  }, [addWorkspace, onClose]);
  const handleBrowseWsl = useCallback(() => {
    if (wslDistros.length === 1) void browseWslFolder(wslDistros[0]);
    else setWslListOpen(true);
  }, [wslDistros, browseWslFolder]);

  // Close on outside click
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        onClose();
      }
    };
    // Delay to avoid the click that opened the picker from immediately closing it
    const timer = setTimeout(() => {
      document.addEventListener('mousedown', handler);
    }, 0);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('mousedown', handler);
    };
  }, [onClose]);

  // Close on ESC
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // An open distro flyout folds first; the next Escape closes the menu.
      if (wslListOpenRef.current) {
        setWslListOpen(false);
        wslTriggerRef.current?.focus();
        return;
      }
      onClose();
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [onClose]);

  if (attachRemoteOpen) {
    return <AttachRemoteModal onClose={onClose} />;
  }
  if (companyPreset) {
    return <CompanyPresetDialog preset={companyPreset} onClose={onClose} />;
  }
  if (fileCompanyOpen) {
    return 'review' in fileCompanyOpen
      ? <CompanyFileReviewDialog workspaceId={fileCompanyOpen.review} onClose={onClose} />
      : <CompanyPresetDialog fromFile={fileCompanyOpen} onClose={onClose} />;
  }
  if (remotePaneOpen) {
    // The heading is the row's own label (#1148: the dialog names the entry
    // that opened it).
    return (
      <AddRemotePaneModal
        title={t('sidebar.emptyRemote')}
        onClose={handleRemotePaneClose}
        onCreated={handleRemotePaneCreated}
      />
    );
  }

  return (
    <div
      ref={ref}
      style={{ ...anchorStyle, '--wmux-menu-top': typeof anchorStyle?.top === 'number' ? `${anchorStyle.top}px` : anchorStyle?.top } as CSSProperties}
      className={`wmux-workspace-menu ${anchorStyle ? 'fixed' : 'absolute right-2 top-10'} z-50 w-52 bg-[var(--bg-overlay)] border border-[var(--bg-surface)] rounded-md shadow-lg py-1 text-[13px]`}
    >
      {/* Browse folder option */}
      <button
        className="w-full text-left px-3 py-1.5 hover:bg-[var(--bg-surface)] text-[var(--text-main)] transition-colors"
        onClick={handleBrowseFolder}
      >
        {/* Every other row in this menu is label + description, so dropping this
            one's sub-line entirely left it reading as a section header. It says
            something now instead of restating the label: the old line was "Pick
            a folder as workspace" in a menu whose only job is making one. */}
        <div className="font-semibold">{t('sidebar.browseFolder')}</div>
        <div className="text-[var(--text-sub)] text-[11px]">{t('sidebar.browseFolderDesc')}</div>
      </button>

      {wslDistros.length > 0 && (
        <div
          className="relative"
          onMouseEnter={wslDistros.length > 1 ? () => setWslListOpen(true) : undefined}
          onMouseLeave={wslDistros.length > 1 ? () => setWslListOpen(false) : undefined}
        >
          <button
            ref={wslTriggerRef}
            className="w-full text-left px-3 py-1.5 hover:bg-[var(--bg-surface)] text-[var(--text-main)] transition-colors"
            onClick={handleBrowseWsl}
            onKeyDown={wslDistros.length > 1 ? (e) => {
              if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'ArrowRight') return;
              e.preventDefault();
              // Already open (hover): the effect will not re-run, so focus now.
              if (wslListOpenRef.current) {
                wslFlyoutRef.current?.querySelector<HTMLButtonElement>('[data-wsl-distro]')?.focus();
                return;
              }
              wslFocusFirst.current = true;
              setWslListOpen(true);
            } : undefined}
            data-browse-wsl
            aria-haspopup={wslDistros.length > 1 ? 'menu' : undefined}
            aria-expanded={wslDistros.length > 1 ? wslListOpen : undefined}
          >
            <div className="flex items-center gap-2">
              <div className="min-w-0 flex-1">
                <div className="font-semibold">{t('sidebar.browseWslFolder')}</div>
                <div className="text-[var(--text-sub)] text-[11px]">{t('sidebar.browseWslFolderDesc')}</div>
              </div>
              {wslDistros.length > 1 && <span className="text-[var(--text-muted)]"><IconChevron /></span>}
            </div>
          </button>
          {wslListOpen && wslDistros.length > 1 && (
            <div
              ref={wslFlyoutRef}
              role="menu"
              className="fixed z-50 min-w-[140px] py-1 rounded-xl shadow-xl sidebar-popover-enter"
              style={{ position: 'fixed', background: 'var(--bg-surface)', border: '1px solid color-mix(in srgb, var(--bg-overlay) 70%, transparent)' }}
              onKeyDown={(e) => {
                const items = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('[data-wsl-distro]')];
                const at = items.indexOf(document.activeElement as HTMLButtonElement);
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                  e.preventDefault();
                  const step = e.key === 'ArrowDown' ? 1 : -1;
                  items[(at + step + items.length) % items.length]?.focus();
                } else if (e.key === 'ArrowLeft') {
                  e.preventDefault();
                  setWslListOpen(false);
                  wslTriggerRef.current?.focus();
                }
              }}
            >
              {wslDistros.map((name) => (
                <button
                  key={name}
                  role="menuitem"
                  className="w-full text-left px-3 py-1.5 text-xs transition-colors hover:bg-[var(--bg-overlay)]"
                  style={{ color: 'var(--text-main)' }}
                  onClick={() => void browseWslFolder(name)}
                  data-wsl-distro
                  aria-label={name}
                >
                  {name}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="border-t border-[var(--bg-surface)] my-0.5" />

      {/* Empty workspace option */}
      <button
        className="w-full text-left px-3 py-1.5 hover:bg-[var(--bg-surface)] text-[var(--text-main)] transition-colors"
        onClick={() => handleSelect(null)}
      >
        <div className="font-semibold">{t('sidebar.emptyWorkspace')}</div>
        <div className="text-[var(--text-sub)] text-[11px]">{t('sidebar.blankSinglePane')}</div>
      </button>

      <div className="border-t border-[var(--bg-surface)] my-0.5" />

      {/* Preset options */}
      {LAYOUT_PRESETS.filter((p) => p.id !== 'single').map((preset) => (
        <button
          key={preset.id}
          className="w-full text-left px-3 py-1.5 hover:bg-[var(--bg-surface)] text-[var(--text-main)] transition-colors"
          onClick={() => handleSelect(preset.id)}
        >
          <div className="font-semibold">{t(`preset.${preset.id}.name`)}</div>
          <div className="text-[var(--text-sub)] text-[11px]">{t(`preset.${preset.id}.description`)}</div>
        </button>
      ))}

      {customPickers.length > 0 && (
        <>
          <div className="border-t border-[var(--bg-surface)] my-0.5" />
          {/* The operator's custom agents offered in the pickers. A pick opens a
              workspace in the active folder; main checks the definition and
              asks before the first start. */}
          <div className="px-3 pt-1 text-[11px] text-[var(--text-muted)]" data-testid="preset-custom-group">{t('customAgentPicker.group')}</div>
          {customPickers.map((entry) => {
            const available = customAgentPickerAvailable(entry);
            return (
              <button
                key={entry.stem}
                className={`w-full text-left px-3 py-1.5 transition-colors ${available ? 'hover:bg-[var(--bg-surface)] text-[var(--text-main)]' : 'text-[var(--text-muted)] cursor-not-allowed'}`}
                disabled={!available}
                aria-disabled={!available}
                title={customAgentPickerReason(t, entry)}
                aria-label={customAgentPickerLabel(t, entry)}
                onClick={() => void pickCustomAgent(entry.stem)}
                data-custom-agent={entry.stem}
                data-state={entry.state}
              >
                <div className="font-semibold">{customAgentPickerLabel(t, entry)}</div>
                <div className="text-[var(--text-sub)] text-[11px]">{customAgentPickerReason(t, entry)}</div>
              </button>
            );
          })}
        </>
      )}

      <div className="border-t border-[var(--bg-surface)] my-0.5" />

      {/* Company presets: a workspace that is a company from the start. */}
      <div className="px-3 pt-1 text-[11px] text-[var(--text-muted)]">{t('companyPreset.section')}</div>
      {project && fileFolder && fileCompany && (
        <button
          className="w-full text-left px-3 py-1.5 hover:bg-[var(--bg-surface)] text-[var(--text-main)] transition-colors"
          onClick={() => void pickFileCompany()}
          data-company-file
        >
          <div className="flex items-baseline gap-2">
            <span className="min-w-0 flex-1 truncate font-semibold">{fileCompany.name}</span>
            <span className="shrink-0 text-[var(--text-muted)] text-[11px]">
              {fileCompany.seats.length === 1 ? t('companyFile.seatsOne') : t('companyFile.seats', { count: fileCompany.seats.length })}
            </span>
          </div>
          <div className="text-[var(--text-sub)] text-[11px]">{t('companyFile.menuLine', { folder: shortDir(fileFolder) })}</div>
          {companyNeedsReview(project) && <div className="text-[var(--text-sub)] text-[11px]">{t('companyFile.menuReview')}</div>}
        </button>
      )}
      {fileFolder && !fileCompany && project?.config?.companyInvalid && (
        <div className="px-3 py-1.5 text-[var(--text-sub)]" data-company-file-invalid>
          <div className="font-semibold">{t('companyFile.menuInvalid')}</div>
          <div className="text-[var(--text-muted)] text-[11px]">{t('companyFile.menuInvalidLine', { folder: shortDir(fileFolder) })}</div>
        </div>
      )}
      {BUILTIN_COMPANY_PRESETS.map((preset) => (
        <button
          key={preset.id}
          className="w-full text-left px-3 py-1.5 hover:bg-[var(--bg-surface)] text-[var(--text-main)] transition-colors"
          onClick={() => setCompanyPreset(preset)}
          data-company-preset={preset.id}
        >
          <div className="font-semibold">{t(`companyPreset.${preset.id}.name`)}</div>
          <div className="text-[var(--text-sub)] text-[11px]">{t(`companyPreset.${preset.id}.description`)}</div>
        </button>
      ))}

      <div className="border-t border-[var(--bg-surface)] my-0.5" />

      {/* Remote Workspace Attach entry — opens the Remote hub on "Other
          computers" (or, with no hub mounted, AttachRemoteModal in place of
          this dropdown; see attachRemoteOpen above). */}
      {!pcColumnShown && <button
        className="w-full text-left px-3 py-1.5 hover:bg-[var(--bg-surface)] text-[var(--text-main)] transition-colors"
        onClick={handleAttachRemote}
      >
        <div className="font-semibold">{t('remote.attachTitle')}…</div>
        <div className="text-[var(--text-sub)] text-[11px]">{t('remote.mirrorDescription')}</div>
      </button>}

      {/* #1323 — a blank single pane that runs on a paired computer: the
          remote twin of "Empty" above. Last, so arriving after the host list
          resolves moves no row already on screen; beside "Attach", so
          watching (mirror) and working (a real pane) read as the two remote
          choices they are. */}
      {hasPairedHost && (
        <button
          className="w-full text-left px-3 py-1.5 hover:bg-[var(--bg-surface)] text-[var(--text-main)] transition-colors"
          onClick={() => setRemotePaneOpen(true)}
          data-preset-remote-pane
        >
          <div className="font-semibold">{t('sidebar.emptyRemote')}…</div>
          <div className="text-[var(--text-sub)] text-[11px]">{t('sidebar.blankSingleRemotePane')}</div>
        </button>
      )}
    </div>
  );
}
