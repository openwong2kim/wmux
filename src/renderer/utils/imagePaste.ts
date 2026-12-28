import { useStore } from '../stores';
import { t } from '../i18n';
import {
  nativeImagePasteSequence,
  quoteImagePathForPty,
  resolveImagePasteStrategy,
  shouldCheckRemoteShell,
} from '../../shared/imagePaste';
import { quotePathForPane } from '../../shared/panePath';
import { ptyShell } from './panePaths';

/**
 * Paste an image-only clipboard into a PTY (issue #1196).
 *
 * The five paste entry points (⌘V, Ctrl+V, Ctrl+Shift+V, right-click, and the
 * DOM paste event) all reach the clipboard image the same way, so they all call
 * this. Callers check for TEXT first and only fall through to here when the
 * clipboard has no text — a mixed clipboard (browsers put both a paragraph and
 * a screenshot of it on the board) must still paste the text.
 *
 * Two routes, chosen by `imagePasteMode` (see shared/imagePaste.ts):
 *   • native — hand the agent its own image-paste key and let it read the
 *     clipboard itself, producing a real inline attachment. No temp file is
 *     written at all in this case.
 *   • path — the historical route: main saves a PNG temp file and we type its
 *     path, quoted on spaces and wrapped in bracketed paste so the foreground
 *     app sees one paste rather than a stream of keystrokes.
 *
 * Returns true when something was written to the PTY.
 */
export async function pasteClipboardImage(opts: {
  ptyId: string;
  write: (data: string) => void;
  bracketedPasteMode: boolean;
  /** xterm alternate-screen bit. `false` means a shell, not a TUI (#1210). */
  screenIsAlternate?: boolean;
}): Promise<boolean> {
  const { ptyId, write, bracketedPasteMode } = opts;

  const state = useStore.getState();

  // A pane whose foreground is `ssh` is a session on another machine: a local
  // temp PNG path is dead there, and the native key makes a remote agent read
  // the REMOTE clipboard. Say so instead of pasting either. Unknown (Windows,
  // web client, no pid) keeps the routes below unchanged.
  if (shouldCheckRemoteShell({ mode: state.imagePasteMode })) {
    const remote = await window.clipboardAPI.paneRemoteShell?.(ptyId).catch(() => null);
    if (remote) {
      if (await window.clipboardAPI.hasImage?.()) {
        state.pushToast({ level: 'warn', message: t('terminal.imagePasteRemote', { program: remote }) });
      }
      return false;
    }
  }

  const strategy = resolveImagePasteStrategy({
    mode: state.imagePasteMode,
    agentSlug: state.surfaceAgent[ptyId]?.slug,
    screenIsAlternate: opts.screenIsAlternate,
    agentProcessAlive: state.agentAliveByPtyId[ptyId],
    commandRunning: state.commandRunningByPtyId[ptyId],
  });

  // No platform means no way to know WHICH key the agent listens on, and the
  // wrong one is a silent no-op — fall through to the path route instead.
  const platform = window.electronAPI?.platform;
  if (strategy === 'native' && platform) {
    // The one place an emptiness check is required: the key is a keystroke, so
    // sending it with nothing on the clipboard would put the agent (or a shell)
    // into a state the user never asked for.
    if (!(await window.clipboardAPI.hasImage?.())) return false;
    write(nativeImagePasteSequence(platform));
    return true;
  }

  // Path route: probe readImage directly rather than gating on hasImage. The
  // two answers can disagree (hasImage reads the format list, readImage reads
  // the bitmap), and the keyboard paste sites historically called readImage
  // with no gate — adding one here would drop images those clipboards used to
  // paste.
  if (!window.clipboardAPI.readImage) return false;
  const imagePath = await window.clipboardAPI.readImage(ptyId);
  if (!imagePath) return false;
  const quoted = quotePathForPane(imagePath, platform, (await ptyShell(ptyId)).shell) ?? quoteImagePathForPty(imagePath);
  write(bracketedPasteMode ? `\x1b[200~${quoted}\x1b[201~` : quoted);
  return true;
}
