// ─── Plugins › Skills: every skill in one place ─────────────────────────────
//
// The ones that come with wmux (shared/botEverydaySkills.ts), the owner's own
// (Bots/SkillLibrary.tsx) and what each bot has. Give to bots opens the skill
// window, which shows the text whole; a bot's own list, with Archive and what
// changed on disk, stays in its settings. What bots have comes from main's
// records alone, so opening the page reads no skill's files.
import { useCallback, useEffect, useState } from 'react';
import { BOT_EVERYDAY_SKILL_NAMES, type BotEverydaySkillName } from '../../../shared/botEverydaySkills';
import { SKILLS_PER_BOT_ADVISED, type BotSkillsOverview, type SkillOverviewResult } from '../../../shared/botSkill';
import { useT } from '../../hooks/useT';
import { getLocale } from '../../i18n';
import { useStore } from '../../stores';
import { SkillLibraryDialog, skillLibraryPort } from '../Bots/SkillLibrary';
import { SkillWindow, skillWindowPort } from '../Bots/SkillWindow';
import { FOCUS_RING } from '../focusRing';
import { getFactoryBotPort } from '../Room/factoryPorts';
import Button from '../ui/Button';

type OverviewPort = () => Promise<SkillOverviewResult>;

function overviewPort(): OverviewPort | null {
  return (globalThis as { electronAPI?: { factory?: { skills?: { overview?: OverviewPort } } } }).electronAPI?.factory?.skills?.overview ?? null;
}

/** False: no skills in this window (a web client, an older bridge). */
export function skillsPageAvailable(): boolean {
  return !!overviewPort() && !!skillLibraryPort() && !!skillWindowPort();
}

export default function SkillsDetail(): React.ReactElement | null {
  const t = useT() as (key: string, vars?: Record<string, string | number>) => string;
  const [bots, setBots] = useState<BotSkillsOverview[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [giving, setGiving] = useState<BotEverydaySkillName | null>(null);
  const reload = useCallback(() => {
    overviewPort()?.().then((r) => {
      setFailed(!r.ok);
      if (r.ok) setBots(r.bots);
    }, () => setFailed(true));
  }, []);
  useEffect(() => {
    reload();
    return getFactoryBotPort().subscribe(reload);
  }, [reload]);
  const library = skillLibraryPort();
  const window = skillWindowPort();
  if (!library || !window) return null;
  const holders = (name: string): string | null => {
    const has = (bots ?? []).flatMap((b) => b.skills.filter((s) => s.name === name).map((s) => `${b.name} ${s.version}`));
    return has.length > 0 ? t('plugins.skills.has', { names: has.join(', ') }) : null;
  };
  const head = 'm-0 text-[12px] font-medium text-[var(--text-main)]';
  return (
    <div className="wmux-plugins-detail-body" data-plugin-detail="skills">
      <div className="flex flex-col gap-1.5">
        <h2 className="wmux-plugins-detail-title">{t('plugins.skills.name')}</h2>
        <p className="wmux-plugins-description">{t('plugins.skills.hint')}</p>
      </div>
      <section className="flex flex-col gap-3" data-skills-section="ready">
        <h3 className={head}>{t('plugins.skills.ready')}</h3>
        <ul className="m-0 flex list-none flex-col gap-3 p-0">
          {BOT_EVERYDAY_SKILL_NAMES.map((name) => (
            <li key={name} data-ready-skill={name} className="flex items-start gap-3">
              <div className="min-w-0 flex-1">
                <p className="m-0 text-[13px] text-[var(--text-main)]">{t(`bots.everyday.${name}.title`)}</p>
                <p className="m-0 text-[12px] text-[var(--text-sub)]">{t(`bots.everyday.${name}.line`)}</p>
                {holders(name) && <p className="m-0 text-[12px] text-[var(--text-muted)]">{holders(name)}</p>}
              </div>
              <Button size="sm" variant="secondary" data-testid={`ready-give-${name}`} aria-haspopup="dialog" aria-label={t('plugins.skills.giveNamed', { skill: t(`bots.everyday.${name}.title`) })} onClick={() => setGiving(name)}>{t('bots.skillLibrary.give')}</Button>
            </li>
          ))}
        </ul>
      </section>
      <section className="flex flex-col gap-3" data-skills-section="mine">
        <h3 className={head}>{t('plugins.skills.mine')}</h3>
        <SkillLibraryDialog port={library} window={window} t={t} onClose={() => undefined} page={{ holders }} />
      </section>
      <section className="flex flex-col gap-3" data-skills-section="bots">
        <h3 className={head}>{t('plugins.skills.bots')}</h3>
        {failed && <p role="alert" className="m-0 text-[12px] text-[var(--accent-red)]">{t('bots.skillLibrary.failed')}</p>}
        {bots?.length === 0 && <p className="wmux-plugins-muted">{t('plugins.skills.noBots')}</p>}
        <ul className="m-0 flex list-none flex-col gap-3 p-0">
          {(bots ?? []).map((b) => (
            <li key={b.botId} data-skills-bot={b.name} className="flex flex-col items-start">
              <button type="button" aria-label={t('plugins.skills.openBot', { name: b.name })} onClick={() => useStore.getState().openBotSettings(b.botId)} className={`rounded-[4px] text-[13px] text-[var(--text-main)] hover:underline ${FOCUS_RING}`}>{b.name}</button>
              <p className="m-0 text-[12px] text-[var(--text-sub)]">{b.skills.length > 0 ? b.skills.map((s) => `${s.ready ? t(`bots.everyday.${s.name}.title`) : s.name} ${s.version}`).join(', ') : t('plugins.skills.none')}</p>
              {b.skills.length > SKILLS_PER_BOT_ADVISED && <p data-skills-many className="m-0 text-[12px] text-[var(--text-muted)]">{t('plugins.skills.many', { n: b.skills.length, max: SKILLS_PER_BOT_ADVISED })}</p>}
            </li>
          ))}
        </ul>
      </section>
      {giving && <SkillWindow req={{ kind: 'ready', name: giving, locale: getLocale() }} port={window} t={t} onClose={() => setGiving(null)} />}
    </div>
  );
}
