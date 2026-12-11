import { useRef, useState } from 'react';
import { useStore } from '../../stores';
import type { LinkWarningRequest } from '../../stores/slices/uiSlice';
import { useT } from '../../hooks/useT';
import Dialog, { DialogBody, DialogFooter, DialogHeader } from '../ui/Dialog';
import Button from '../ui/Button';
import Checkbox from '../ui/Checkbox';

/** Mounted once per request, so the checkbox starts unticked every time. */
function LinkWarning({ request }: { request: LinkWarningRequest }) {
  const t = useT();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [dontShowAgain, setDontShowAgain] = useState(false);
  const dismiss = useStore((s) => s.dismissLinkWarning);

  const open = () => {
    if (dontShowAgain) {
      const s = useStore.getState();
      if (request.kind === 'remote') s.setRemoteLinkWarningEnabled(false);
      else s.setLinkWarningEnabled(false);
    }
    dismiss();
    // Synchronous: the web client may only open a window during the click.
    request.open();
  };

  return (
    <Dialog
      onClose={dismiss}
      width={440}
      initialFocusRef={cancelRef}
      closeOnBackdrop
      // Links in the floating pane (z-index 200) ask too, so sit above it.
      zIndexClassName="z-[var(--z-modal-top)]"
      role="alertdialog"
      data-testid="link-warning"
    >
      <DialogHeader title={t('linkWarning.title')} description={t('linkWarning.body')} />
      <DialogBody>
        <div className="max-h-32 overflow-y-auto break-all font-mono text-[12px] text-[var(--text-main)]">
          {request.href}
        </div>
        <label className="mt-3 flex items-center gap-2 text-[13px] text-[var(--text-sub)]">
          <Checkbox checked={dontShowAgain} onCheckedChange={setDontShowAgain} data-testid="link-warning-dont-show" />
          {t('linkWarning.dontShowAgain')}
        </label>
      </DialogBody>
      <DialogFooter>
        <Button ref={cancelRef} variant="secondary" size="sm" onClick={dismiss} data-testid="link-warning-cancel">
          {t('common.cancel')}
        </Button>
        <Button variant="primary" size="sm" onClick={open} data-testid="link-warning-open">
          {t('linkWarning.open')}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/** The one confirmation for OSC 8 terminal links, whose label can hide where
 *  they go. Cancel holds the initial focus; Escape cancels too. */
export default function LinkWarningDialog() {
  const request = useStore((s) => s.linkWarning);
  return request ? <LinkWarning key={request.href} request={request} /> : null;
}
