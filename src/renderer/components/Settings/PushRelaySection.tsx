// ─── Settings › Remote & phone › Phone notifications ───────────────────────
//
// The push relay of one's own. The daemon keeps its address and secret
// (shared/pushRelay.ts); the secret is typed here once, goes out with the
// save, and never comes back.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useT } from '../../hooks/useT';
import { useStore } from '../../stores';
import type { PushRelayChange, PushRelayStatus, PushTestAnswer } from '../../../shared/pushRelay';
import Button from '../ui/Button';
import Dialog, { DialogBody, DialogFooter, DialogHeader } from '../ui/Dialog';
import Field from '../ui/Field';
import Input from '../ui/Input';
import Switch from '../ui/Switch';
import { SettingNote, SettingRow, SettingsSection, useOwnedDialog } from './SettingsLayout';
import { pushTestLine } from './pushTestLine';

const STEPS_URL = 'https://github.com/openwong2kim/wmux/blob/main/docs/how-to/notify-a-locked-iphone.md';
const openSteps = (): void => { void window.electronAPI?.shell?.openExternal?.(STEPS_URL)?.catch?.(() => undefined); };

type T = (key: string, vars?: Record<string, string | number>) => string;
type Refusal = Extract<PushRelayChange, { ok: false }>['reason'] | 'unreachable';

/** One spelling, to tell whether the saved secret still belongs to what is typed. The daemon decides. */
const sameAddress = (a: string, b: string): boolean => {
  const plain = (s: string): string => s.trim().replace(/\/+$/, '').toLowerCase();
  return plain(a) === plain(b);
};

export function PushRelaySection() {
  const t = useT();
  const locale = useStore((s) => s.locale);
  const [status, setStatus] = useState<PushRelayStatus | 'older-daemon' | 'loading' | 'unreachable'>('loading');
  const [open, setOpen] = useState<'edit' | 'remove' | null>(null);
  const [refused, setRefused] = useState<Refusal | null>(null);
  const [test, setTest] = useState<PushTestAnswer | 'sending' | 'unreachable' | null>(null);
  const [busy, setBusy] = useState(false);
  useOwnedDialog(open !== null);

  // A change made while an older read is on its way is the newer word.
  const latest = useRef(0);
  const read = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const next = await window.electronAPI.pushRelay.status();
      if (mine === latest.current) setStatus(next);
    } catch {
      // What was known stays: a dialog may be open on it, half filled in.
      if (mine === latest.current) setStatus((was) => (typeof was === 'object' ? was : 'unreachable'));
    }
  }, []);
  useEffect(() => {
    void read();
    const again = (): void => { void read(); };
    window.addEventListener('focus', again);
    return () => { latest.current = -1; window.removeEventListener('focus', again); };
  }, [read]);

  // A test asks the relay there was when it began.
  const testRun = useRef(0);
  const change = async (call: () => Promise<PushRelayChange>): Promise<Refusal | null> => {
    setBusy(true);
    latest.current++;
    const answer = await call().catch((): { ok: false; reason: Refusal } => ({ ok: false, reason: 'unreachable' }));
    setBusy(false);
    if (!answer.ok) return answer.reason;
    setStatus(answer.status);
    testRun.current++;
    setTest(null);
    return null;
  };
  const sendTest = async (): Promise<void> => {
    const mine = ++testRun.current;
    setTest('sending');
    const answer = await window.electronAPI.pushRelay.test().catch(() => 'unreachable' as const);
    if (mine === testRun.current) setTest(answer);
  };

  const known = typeof status === 'object' ? status : null;
  const relay = known?.relayUrl ?? null;
  const edit = (label: string) => <Button variant="secondary" size="md" data-testid="push-relay-edit" onClick={() => setOpen('edit')}>{t(label)}</Button>;
  const steps = <Button variant="ghost" size="md" data-testid="push-relay-steps" onClick={openSteps}>{t('settings.push.steps')}</Button>;
  const remove = <Button variant="ghost" size="md" data-testid="push-relay-remove" onClick={() => setOpen('remove')}>{t('settings.push.remove')}</Button>;

  return (
    <SettingsSection id="pushrelay" title={t('settings.push.title')} data-testid="push-relay">
      {status === 'loading' && <SettingNote>{t('settings.push.loading')}</SettingNote>}
      {status === 'unreachable' && <SettingNote>{t('settings.push.unreachable')}</SettingNote>}
      {status === 'older-daemon' && <SettingNote>{t('settings.push.olderService')}</SettingNote>}
      {known && !relay && (
        <SettingRow
          label={t(known.off === 'unreadable' ? 'settings.push.unreadable' : 'settings.push.none')}
          description={known.killSwitch ? t('settings.push.killSwitch') : known.off === 'unreadable' ? t('settings.push.unreadableDesc') : undefined}
        >
          <span className="flex items-center gap-1.5">
            {known.off === 'unreadable' ? remove : steps}
            {edit('settings.push.enter')}
          </span>
        </SettingRow>
      )}
      {known && relay && (
        <>
          <SettingRow label={t('settings.push.switch')} description={t(known.killSwitch ? 'settings.push.killSwitch' : 'settings.push.switchDesc')}>
            <Switch
              data-testid="push-relay-switch"
              checked={known.on && !known.killSwitch}
              disabled={busy || known.killSwitch}
              onCheckedChange={(on) => { void change(() => window.electronAPI.pushRelay.setOn(on)).then(setRefused); }}
            />
          </SettingRow>
          {refused && <SettingNote role="alert" tone="danger">{t(`settings.push.refused.${refused}`)}</SettingNote>}
          <SettingRow label={t('settings.push.relay')} description={known.source === 'environment' ? t('settings.push.fromEnvironment', { url: relay }) : relay}>
            <span className="flex items-center gap-1.5">
              {known.source === 'settings' && remove}
              {edit(known.source === 'settings' ? 'settings.push.change' : 'settings.push.enter')}
            </span>
          </SettingRow>
          <SettingRow label={t('settings.push.test')} description={t('settings.push.testDesc')}>
            <Button variant="secondary" size="md" data-testid="push-relay-test" disabled={known.killSwitch || known.off !== null || busy || test === 'sending'} onClick={() => void sendTest()}>
              {t(test === 'sending' ? 'settings.push.test.sending' : 'settings.push.test.send')}
            </Button>
          </SettingRow>
          <div role="status" data-testid="push-relay-results">
            {test !== null && test !== 'sending' && <TestLines t={t} locale={locale} answer={test} />}
          </div>
        </>
      )}
      {open === 'edit' && known && (
        <RelayDialog t={t} status={known} busy={busy} onSave={(url, secret) => change(() => window.electronAPI.pushRelay.save(url, secret))} onClose={() => setOpen(null)} />
      )}
      {open === 'remove' && known && (
        <RemoveDialog t={t} busy={busy} onRemove={() => change(() => window.electronAPI.pushRelay.remove())} onClose={() => setOpen(null)} />
      )}
    </SettingsSection>
  );
}

function TestLines({ t, locale, answer }: { t: T; locale: string; answer: PushTestAnswer | 'unreachable' }) {
  if (answer === 'unreachable') return <SettingNote tone="danger">{t('settings.push.unreachable')}</SettingNote>;
  if (!answer.results) return <SettingNote tone="danger">{t('settings.push.test.notTried')}</SettingNote>;
  if (answer.results.length === 0) return <SettingNote>{t('settings.push.test.noPhone')}</SettingNote>;
  const time = new Date(answer.at).toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' });
  return (
    <>
      {answer.results.map((r) => {
        const line = pushTestLine(r);
        return (
          <SettingNote key={r.deviceId} tone={line.ok ? 'muted' : 'danger'} data-push-test={line.key}>
            {t('settings.push.test.line', { name: r.name, text: t(line.key, { time, ...line.vars }) })}
          </SettingNote>
        );
      })}
    </>
  );
}

function RelayDialog({ t, status, busy, onSave, onClose }: {
  t: T;
  status: PushRelayStatus;
  busy: boolean;
  onSave: (relayUrl: string, secret?: string) => Promise<Refusal | null>;
  onClose: () => void;
}) {
  // Only a relay entered here has a secret that can stay.
  const saved = status.source === 'settings' ? status.relayUrl : null;
  const [url, setUrl] = useState(saved ?? '');
  const [secret, setSecret] = useState('');
  const [refused, setRefused] = useState<Refusal | null>(null);
  const keeps = saved !== null && sameAddress(url, saved);
  const canSave = !busy && url.trim() !== '' && (secret.trim() !== '' || keeps);
  const save = async (): Promise<void> => {
    if (!canSave) return;
    const reason = await onSave(url.trim(), secret.trim() === '' ? undefined : secret);
    if (reason) setRefused(reason);
    else onClose();
  };
  return (
    <Dialog onClose={onClose} width={460}>
      <DialogHeader title={t('settings.push.dialogTitle')} description={t('settings.push.dialogDesc')} closeLabel={t('common.cancel')} />
      <DialogBody>
        <form id="push-relay-form" className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <Field label={t('settings.push.address')} layout="stacked">
            <Input data-testid="push-relay-url" value={url} maxLength={2048} spellCheck={false} autoComplete="off" placeholder="https://wmux-push-relay.example.workers.dev" onChange={(e) => { setUrl(e.target.value); setRefused(null); }} className="w-full font-mono text-[12px]" />
          </Field>
          <Field label={t('settings.push.secret')} description={t(keeps ? 'settings.push.secretKept' : saved ? 'settings.push.secretAgain' : 'settings.push.secretOnce')} layout="stacked">
            <Input type="password" data-testid="push-relay-secret" value={secret} maxLength={600} spellCheck={false} autoComplete="off" onChange={(e) => { setSecret(e.target.value); setRefused(null); }} className="w-full text-[13px]" />
          </Field>
          {refused && <p role="alert" data-testid="push-relay-refused" className="text-[12px] text-[var(--accent-red)]">{t(`settings.push.refused.${refused}`)}</p>}
        </form>
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" size="md" className="mr-auto" onClick={openSteps}>{t('settings.push.steps')}</Button>
        <Button variant="ghost" size="md" onClick={onClose}>{t('common.cancel')}</Button>
        <Button variant="primary" size="md" type="submit" form="push-relay-form" data-testid="push-relay-save" disabled={!canSave}>{t('settings.push.save')}</Button>
      </DialogFooter>
    </Dialog>
  );
}

function RemoveDialog({ t, busy, onRemove, onClose }: { t: T; busy: boolean; onRemove: () => Promise<Refusal | null>; onClose: () => void }) {
  const [refused, setRefused] = useState<Refusal | null>(null);
  return (
    <Dialog onClose={onClose} width={420}>
      <DialogHeader title={t('settings.push.removeTitle')} description={t('settings.push.removeDesc')} closeLabel={t('common.cancel')} />
      {refused && <DialogBody><p role="alert" className="text-[12px] text-[var(--accent-red)]">{t(`settings.push.refused.${refused}`)}</p></DialogBody>}
      <DialogFooter>
        <Button variant="ghost" size="md" onClick={onClose}>{t('common.cancel')}</Button>
        <Button variant="danger" size="md" data-testid="push-relay-remove-confirm" disabled={busy} onClick={() => void onRemove().then((reason) => (reason ? setRefused(reason) : onClose()))}>{t('settings.push.remove')}</Button>
      </DialogFooter>
    </Dialog>
  );
}
