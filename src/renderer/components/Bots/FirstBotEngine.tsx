// ─── The first screen's engine block (DESIGN.md › Bots › First run) ────────
//
// Why a bot cannot start yet, and the way out without leaving the page:
// install Claude Code (the first-run wizard's card), log in, or save a Claude
// API key. The install and the sign-in run in a terminal tab, so the owner is
// taken there with a notice that leads back; the panel asks the engine again
// when it is mounted.
import { useEffect, useState } from 'react';
import { useStore } from '../../stores';
import type { useT } from '../../hooks/useT';
import { FOCUS_RING } from '../focusRing';
import Button from '../ui/Button';
import Input from '../ui/Input';
import { AgentCard } from '../FirstRunAgentCards';
import { agentStatusOf, getAgentSetupState, refreshAgentStatus, subscribeAgentSetup, useAgentSetup } from '../../utils/agentSetupRuns';
import { claudeKeyCheckText, type ClaudeAuthPort, type ClaudeKeyCheckView, type ClaudeKeyStatusView } from '../Settings/ClaudeAuthSection';
import type { FactorySettingsPort } from '../Room/factoryPorts';
import type { EngineReadiness } from './botsEngine';
import { CLAUDE_CODE_INSTALL_URL } from '../../../shared/factoryEngine';
import { openFactorySettings } from './botsAddBot';

type T = ReturnType<typeof useT>;
type Note = { text: string; tone: 'muted' | 'danger' };

let awayToast: string | null = null;

function clearAwayToast(): void {
  if (awayToast) useStore.getState().dismissToast(awayToast);
  awayToast = null;
}

/** Say what goes on in the terminal tab the owner was taken to, with the way
 *  back. It stays until they come back: an install takes minutes. */
export function pushAwayToast(message: string, t: T): void {
  clearAwayToast();
  awayToast = useStore.getState().pushToast({
    message,
    level: 'info',
    persist: true,
    action: { label: t('botsPage.onboarding.backToBots'), onClick: () => useStore.getState().setAppRoute('bots') },
  });
}

function openClaudeInstallPage(): void {
  void window.electronAPI?.shell?.openExternal?.(CLAUDE_CODE_INSTALL_URL)?.catch?.(() => undefined);
}

/** Save `key` (null: use the saved one), check it, then set bots to it. A key
 *  the API refuses is never switched to, and is removed again only when none
 *  was saved before it. `noUsable`: bots are on a key already and none is
 *  readable, so nothing saved is worth keeping, and a refused key left there
 *  would read as ready. A check that gets no answer does not stop the switch.
 *  Resolves what to tell the owner, or null when there is nothing to say. */
export async function applyClaudeKey(
  key: string | null,
  auth: ClaudeAuthPort,
  settings: Pick<FactorySettingsPort, 'get' | 'set'>,
  t: T,
  noUsable = false,
): Promise<Note | null> {
  // Unread status: assume one was saved, so no key of the owner's is removed.
  const hadKey = !noUsable && (key === null || (await auth.status().catch(() => null))?.set !== false);
  if (key !== null) {
    const saved = await auth.setKey(key).catch((err: unknown) => ({ ok: false as const, message: err instanceof Error ? err.message : String(err) }));
    if (!saved.ok) return { text: t('settings.factory.claudeAuth.saveFailed', { message: saved.message }), tone: 'danger' };
  }
  const checked: ClaudeKeyCheckView = await auth.check().catch(() => ({ ok: false as const, code: 'error' }));
  if (!checked.ok && checked.code === 'no_key') return { text: t('botsPage.onboarding.keyUnreadable'), tone: 'danger' };
  if (!checked.ok && checked.code === 'invalid_key') {
    if (!hadKey) await auth.removeKey().catch(() => undefined);
    return claudeKeyCheckText(checked, t);
  }
  const set = await settings.set({ claudeAuth: 'apiKey' }).catch(() => null);
  if (set?.claudeAuth !== 'apiKey') {
    // Main applies a setting before it writes it, so a failed write can still
    // have switched: say the mode bots really run on.
    const real = await settings.get().catch(() => null);
    return { text: t(real?.claudeAuth === 'apiKey' ? 'botsPage.onboarding.keyNotKept' : 'botsPage.onboarding.keyNotApplied'), tone: 'danger' };
  }
  return checked.ok ? null : { text: t('botsPage.onboarding.keyUnchecked'), tone: 'muted' };
}

export function FirstBotEngine({ t, text, readiness, checking, recheck, onLogin, workersHere, auth, settings }: {
  t: T;
  /** Why Start waits, or null when it does not. */
  text: string | null;
  readiness: EngineReadiness | null;
  checking: boolean;
  recheck: () => void;
  /** Absent: this build cannot open the sign-in. */
  onLogin?: () => void;
  /** Workers run on this computer's own Claude Code (not the one in WSL). */
  workersHere: boolean;
  auth: ClaudeAuthPort;
  settings: Pick<FactorySettingsPort, 'get' | 'set'>;
}): React.ReactElement {
  const reason = text ? readiness?.reason : undefined;
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note | null>(null);
  const [status, setStatus] = useState<ClaudeKeyStatusView | null>(null);
  const { statuses, runs } = useAgentSetup();
  const claude = agentStatusOf('claude', statuses);
  const missing = reason === 'claude-not-installed';
  const canInstall = missing && !!window.electronAPI?.firstRun?.agentStatus;
  const needsKey = reason === 'claude-key-missing';
  const canKey = auth.available && (needsKey || reason === 'claude-not-logged-in');

  // Back on the page: the notice that led here is done.
  useEffect(clearAwayToast, []);
  useEffect(() => {
    if (!canKey) return undefined;
    let live = true;
    auth.status().then((s) => { if (live) setStatus(s); }, () => undefined);
    return () => { live = false; };
  }, [auth, canKey, busy]);
  // The card reads its own detection; when that finds Claude Code, ask the
  // engine again.
  useEffect(() => { if (canInstall) void refreshAgentStatus({ fresh: true }); }, [canInstall]);
  const found = !!claude && claude.readiness !== 'not-installed';
  useEffect(() => { if (canInstall && found) recheck(); }, [canInstall, found, recheck]);
  // Starting the install leaves this page in the same tick, before an effect
  // could see the run: hear it from the runs themselves.
  useEffect(() => {
    if (!canInstall) return undefined;
    let seen = getAgentSetupState().runs.claude?.id;
    return subscribeAgentSetup(() => {
      const run = getAgentSetupState().runs.claude;
      if (!run || run.id === seen || run.kind !== 'install' || run.phase !== 'running') return;
      seen = run.id;
      pushAwayToast(t('botsPage.onboarding.installOpened'), t);
    });
  }, [canInstall, t]);

  const useKey = async (key: string | null) => {
    setDraft('');
    setNote(null);
    setBusy(true);
    try {
      setNote(await applyClaudeKey(key, auth, settings, t, needsKey));
    } finally {
      setBusy(false);
      recheck();
    }
  };
  const cannotStore = status?.cannotStore
    ? t(status.cannotStore.code === 'basic_text' ? 'botSecret.noKeyring' : 'botSecret.noEncryption')
    : null;
  // A saved key in use already is one this computer cannot read (needsKey).
  const saved = !needsKey && status?.set === true && !cannotStore;
  const installing = runs.claude?.kind === 'install' && runs.claude.phase === 'running';

  // With no readable key the field is the first way on, so it is there at once.
  const keyForm = canKey && (open || needsKey) && (
    <form data-bots-key-form className="flex flex-col gap-2" onSubmit={(e) => { e.preventDefault(); if (draft.trim() && !busy && !cannotStore) void useKey(draft); }}>
      <div className="flex items-center gap-2">
        <Input
          type="password"
          autoComplete="off"
          spellCheck={false}
          autoFocus={open}
          data-bots-key-input
          aria-label={t('settings.factory.claudeAuth.key')}
          placeholder={t('settings.factory.claudeAuth.keyPlaceholder')}
          value={draft}
          disabled={busy || !!cannotStore}
          onChange={(e) => setDraft(e.target.value)}
          className="min-w-0 flex-1 text-[13px]"
        />
        <Button type="submit" size="sm" variant="primary" data-bots-key-save disabled={busy || !draft.trim() || !!cannotStore}>
          {t(busy ? 'botsPage.onboarding.keyChecking' : 'botsPage.onboarding.keySubmit')}
        </Button>
      </div>
      {saved && (
        <Button size="sm" variant="secondary" className="self-start" data-bots-key-saved disabled={busy} onClick={() => void useKey(null)}>
          {t('botsPage.onboarding.keySaved', { last4: status?.last4 ?? '····' })}
        </Button>
      )}
      {cannotStore && <p data-bots-key-cannot className="text-[11px] leading-snug text-[var(--text-sub)]">{cannotStore}</p>}
      <p className="text-[11px] leading-snug text-[var(--text-muted)]">{t('botsPage.onboarding.keyBilling')}</p>
    </form>
  );

  return (
    <>
      {text && (
        <div data-bots-engine={reason} role="status" className="flex flex-col gap-2 rounded-[10px] bg-[var(--selection-subtle)] px-3 py-2">
          <p className="text-[12px] leading-snug text-[var(--text-sub)]">{text}</p>
          {canInstall && (!found || installing) && (
            // On the sentence's left edge: no inset, and no circle for a lone row.
            <div className="[&_.ui-row]:px-0 [&_.ui-row[data-status=todo]_.ui-row-icon]:hidden">
              <AgentCard agent="claude" status={claude} loaded={statuses !== null} run={runs.claude} primary onShowPane={() => pushAwayToast(t('botsPage.onboarding.installOpened'), t)} />
            </div>
          )}
          {needsKey && keyForm}
          <div className="flex flex-wrap items-center gap-2">
            {missing && !canInstall && (
              <Button size="sm" variant="primary" data-bots-engine-install onClick={openClaudeInstallPage}>{t('botsPage.onboarding.install')}</Button>
            )}
            {reason === 'claude-not-logged-in' && onLogin && (
              <Button size="sm" variant={open ? 'secondary' : 'primary'} data-bots-engine-login onClick={onLogin}>{t('botsPage.onboarding.login')}</Button>
            )}
            {canKey && !needsKey && !open && (
              <Button size="sm" variant="secondary" data-bots-engine-key onClick={() => setOpen(true)}>{t('botsPage.onboarding.useKey')}</Button>
            )}
            {needsKey && (
              <Button size="sm" variant={canKey ? 'secondary' : 'primary'} data-bots-engine-settings onClick={openFactorySettings}>{t('botsPage.openSettings')}</Button>
            )}
            <Button size="sm" variant="ghost" data-bots-engine-recheck className={canInstall ? '-ml-2.5' : undefined} disabled={checking} onClick={() => { recheck(); if (canInstall) void refreshAgentStatus({ fresh: true }); }}>{t('botsPage.onboarding.checkAgain')}</Button>
          </div>
          {!needsKey && keyForm}
        </div>
      )}
      {!text && readiness?.claudeSignedOut && workersHere && (
        <p data-bots-workers-signed-out className="text-[11px] leading-snug text-[var(--text-muted)]">
          {t('botsPage.onboarding.workersSignedOut')}
          {onLogin && (
            <>
              {' '}
              <button type="button" data-bots-engine-login onClick={onLogin} className={`underline hover:text-[var(--text-main)] ${FOCUS_RING}`}>{t('botsPage.onboarding.login')}</button>
            </>
          )}
        </p>
      )}
      {note && <p role={note.tone === 'danger' ? 'alert' : 'status'} data-bots-key-note className={`text-[12px] ${note.tone === 'danger' ? 'text-[var(--accent-red)]' : 'text-[var(--text-muted)]'}`}>{note.text}</p>}
    </>
  );
}
