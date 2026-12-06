// Adapted from stablyai/orca@0d01757c8 (src/shared/bots/bot-access-reach.ts, src/shared/bots/bot-access-copy.ts), MIT
//
// ─── The confirm a connection tick shows before it widens a bot's reach ────
//
// Ticking a connection on for a bot gives its workers that connection. When
// the connection reaches anything (shared/botReach.ts: tier medium or high)
// the tick asks first: one row per thing it reaches, then, where it reaches
// far, what the owner could narrow and a way to edit the connection. Words
// only, no colour: the tier is said, never painted. Unticking never asks.
import { useRef } from 'react';
import type { ReactElement } from 'react';
import Dialog, { DialogBody, DialogFooter, DialogHeader } from '../ui/Dialog';
import Button from '../ui/Button';
import {
  BOT_REACH_FIX_COPY,
  botReachLineCopy,
  connectorReachAdvice,
  connectorReachConfirm,
  type BotReachLine,
  type ReachConnector,
} from '../../../shared/botReach';

type T = (key: string, vars?: Record<string, string | number>) => string;

/** Whether ticking `c` on asks first: it reaches something. Pure. */
export function tickNeedsConfirm(c: ReachConnector): boolean {
  return connectorReachConfirm(c).tone !== 'none';
}

/** One row's main text and its muted line, in the owner's language. */
function rowText(line: BotReachLine, t: T, bot: string): { title: string; detail?: string } {
  const { id, values } = botReachLineCopy(line);
  const vars = { ...values, bot };
  // A remote whose URL names no host still says it sends over the network.
  const title = line.kind === 'network' && !line.host ? t('botReach.reachNetworkUnknown') : t(`botReach.${id}`, vars);
  return line.kind === 'program' ? { title, detail: t('botReach.reachProgramDetail') } : { title };
}

export function BotReachConfirm({ t, connector, connectionName, botName, refused, onConfirm, onCancel, onEdit }: {
  t: T;
  connector: ReachConnector;
  connectionName: string;
  botName: string;
  /** Why the last Turn on was refused (the dialog stays open). */
  refused?: string | null;
  onConfirm: () => void;
  onCancel: () => void;
  /** Open the connection's own dialog (offered with the advice). */
  onEdit?: () => void;
}): ReactElement {
  const { tone, rows } = connectorReachConfirm(connector);
  const advice = connectorReachAdvice(connector);
  // Focus lands on Cancel: a stray Enter turns nothing on, and the focus
  // trap's tab cycle starts from a control inside the dialog.
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <Dialog role="alertdialog" width={460} onClose={onCancel} initialFocusRef={cancelRef} data-testid="bot-reach-confirm">
      <DialogHeader
        title={t('botReach.title', { connection: connectionName, bot: botName })}
        description={tone === 'high' ? t('botReach.reachesFar') : undefined}
      />
      <DialogBody>
        <div className="flex flex-col gap-3">
          <ul className="m-0 list-none rounded-[12px] border border-[var(--line)] p-0" data-testid="bot-reach-rows">
            {rows.map((line, i) => {
              const { title, detail } = rowText(line, t, botName);
              return (
                <li key={`${line.kind}-${i}`} data-reach={line.kind} className={`flex flex-col gap-0.5 px-3 py-2 ${i > 0 ? 'border-t border-[var(--line)]' : ''}`}>
                  <span className="text-[13px] text-[var(--text-main)]">{title}</span>
                  {detail && <span className="text-[11px] text-[var(--text-muted)]">{detail}</span>}
                </li>
              );
            })}
          </ul>
          {refused && <p role="alert" data-testid="bot-reach-refused" className="m-0 text-[12px] text-[var(--text-sub)]">{refused}</p>}
          {advice.open && advice.fixes.length > 0 && (
            <div className="flex flex-col gap-1" data-testid="bot-reach-advice">
              <span className="text-[13px] font-medium text-[var(--text-main)]">{t('botReach.adviceHeading')}</span>
              <ul className="m-0 list-disc pl-5 text-[12px] leading-snug text-[var(--text-sub)]">
                {advice.fixes.map((fix) => <li key={fix} data-fix={fix}>{t(`botReach.${BOT_REACH_FIX_COPY[fix]}`)}</li>)}
              </ul>
            </div>
          )}
        </div>
      </DialogBody>
      <DialogFooter>
        {advice.open && advice.fixes.length > 0 && onEdit && (
          <Button size="md" variant="ghost" data-testid="bot-reach-edit" onClick={onEdit}>{t('botReach.edit')}</Button>
        )}
        <Button ref={cancelRef} size="md" variant="secondary" data-testid="bot-reach-cancel" onClick={onCancel}>{t('botReach.cancel')}</Button>
        <Button size="md" variant="primary" data-testid="bot-reach-confirm-on" onClick={onConfirm}>{t('botReach.confirm', { bot: botName })}</Button>
      </DialogFooter>
    </Dialog>
  );
}
