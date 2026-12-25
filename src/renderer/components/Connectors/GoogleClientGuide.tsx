import { useState } from 'react';
import { GOOGLE_CLIENT_SETUP, OWN_CLIENT_REDIRECT } from '../../../shared/connectorServices';
import { useT } from '../../hooks/useT';
import Button from '../ui/Button';
import Input from '../ui/Input';

export interface GoogleClientValues { clientId: string; clientSecret: string }

/** The one-time setup at Google, in three steps with two values to paste
 *  (GOOGLE_CLIENT_SETUP). The values are the caller's to send to main, once;
 *  nothing here reads them back. */
export default function GoogleClientGuide({ value, onChange }: { value: GoogleClientValues; onChange: (next: GoogleClientValues) => void }): React.ReactElement {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const [swapped, setSwapped] = useState(false);
  // Google's secrets begin so: one pasted here would stay readable.
  const setId = (clientId: string) => {
    const secret = clientId.trim().startsWith('GOCSPX-');
    setSwapped(secret);
    onChange({ ...value, clientId: secret ? '' : clientId });
  };
  const copy = async () => {
    try { await window.clipboardAPI?.writeText(OWN_CLIENT_REDIRECT); setCopied(true); } catch { /* the address stays on screen */ }
  };
  return (
    <ol className="m-0 flex w-full list-decimal flex-col gap-3 pl-5 text-[13px] text-[var(--text-sub)]" data-testid="google-guide">
      <li>
        <p className="m-0 mb-1.5">{t('googleGuide.open')}</p>
        <Button size="sm" variant="secondary" data-testid="google-guide-open" onClick={() => { void window.electronAPI?.shell?.openExternal(GOOGLE_CLIENT_SETUP).catch(() => undefined); }}>{t('googleGuide.openButton')}</Button>
      </li>
      <li>
        <p className="m-0 mb-1.5">{t('googleGuide.address')}</p>
        <div className="flex flex-wrap items-center gap-2">
          <code className="break-all font-mono text-[12px] text-[var(--text-main)]">{OWN_CLIENT_REDIRECT}</code>
          <Button size="sm" variant="secondary" data-testid="google-guide-copy" onClick={() => void copy()}>{t(copied ? 'botSecret.copied' : 'botSecret.copy')}</Button>
        </div>
      </li>
      <li>
        <p className="m-0 mb-1.5">{t('googleGuide.values')}</p>
        <div className="flex flex-col gap-2">
          <label className="flex flex-col gap-1">{t('connectors.oauth.clientId')}
            <Input autoComplete="off" spellCheck={false} maxLength={2048} value={value.clientId} data-testid="google-guide-id" onChange={(e) => setId(e.target.value)} />
            {swapped && <span role="status" className="text-[12px] text-[var(--text-main)]" data-testid="google-guide-swapped">{t('googleGuide.swapped')}</span>}
          </label>
          <label className="flex flex-col gap-1">{t('connectors.oauth.clientSecret')}
            <Input type="password" autoComplete="off" spellCheck={false} maxLength={4096} value={value.clientSecret} data-testid="google-guide-secret" onChange={(e) => onChange({ ...value, clientSecret: e.target.value })} />
          </label>
        </div>
      </li>
    </ol>
  );
}
