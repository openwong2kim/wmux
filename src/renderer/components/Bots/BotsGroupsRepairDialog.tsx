// Repair… on the Bots page's line about a damaged list of group chats: what the
// repair does (main/factory/groupStore.ts), and the button that does it.

import { useState } from 'react';
import type { BotGroupPort } from '../Room/botGroups';
import Dialog, { DialogBody, DialogHeader } from '../ui/Dialog';
import Button from '../ui/Button';

export default function BotsGroupsRepairDialog({ port, t, onClose }: {
  port: BotGroupPort;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const repair = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await port.repair(t('botsPage.repair.unnamed'));
      if (r.ok) return onClose();
      setError(r.message);
    } catch {
      setError(t('botsPage.group.failed'));
    }
    setBusy(false);
  };
  return (
    <Dialog onClose={onClose} ariaLabel={t('botsPage.repair.title')} testId="bots-groups-repair-dialog" width={440}>
      <DialogHeader title={t('botsPage.repair.title')} closeLabel={t('settings.close')} />
      <DialogBody>
        <div className="flex flex-col gap-3 text-[12px] text-[var(--text-sub)]">
          <p>{t('botsPage.repair.what')}</p>
          <p className="text-[var(--text-main)]">{t('botsPage.repair.bots')}</p>
          <p>{t('botsPage.repair.gone')}</p>
          {error && <p role="alert" data-bots-repair-error className="text-[var(--accent-red)]">{error}</p>}
          <div className="flex justify-end">
            <Button variant="primary" disabled={busy} data-bots-repair-run onClick={() => void repair()}>{t('botsPage.repair.run')}</Button>
          </div>
        </div>
      </DialogBody>
    </Dialog>
  );
}
