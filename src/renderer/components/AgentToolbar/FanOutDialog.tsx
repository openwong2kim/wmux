// J1 §7 Multi Task(병렬 작업) 다이얼로그. N(1~8) 격리 태스크를 동시에 연다.
//
// mode 토글(경쟁/병렬)은 순수 UI 강조 스위치다 — 서비스는 항상 공통+개별 프롬프트를
// 결합해서 발사하므로(compete는 개별 필드를 숨길 뿐 결합 규칙 자체는 동일), 토글이
// 상태 기계를 늘리지 않는다. 프롬프트가 전부 비어도 거부하지 않는다(§7 "환경만
// 조성" — worktree·에이전트 페인만 열고 사람이 직접 입력).
//
// 입력: 공통 프롬프트, 태스크별 title+프롬프트(자동 파생 + 편집), N(클릭형 1~8),
// repo 경로(기본: 활성 ws cwd), agentCmd(기본 claude), 브랜치 접두 미리보기, 멱등키
// 발급(제출 1회). 격리 해제 토글은 두지 않는다(§6 C10 — broadcast는 별개 진입).

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useStore } from '../../stores';
import { selectActiveWorkspace } from '../../stores/selectors/workspaceProjections';
import { openTaskDiff } from '../../utils/openTaskDiff';
import { generateId } from '../../../shared/types';
import { FANOUT_PROMPT_MAX_BYTES } from '../../../shared/workTask';
import { DEFAULT_FANOUT_TASKS_PER_CALL } from '../../../shared/fanoutTaskCaps';
import { ORCH_ROLES, promptFlagForLauncher } from '../../../shared/orchestratorRole';
import { promptArgumentPreview } from '../../../shared/promptFileArgument';
import { useT } from '../../hooks/useT';
import { useCustomAgentPickers } from '../../hooks/useCustomAgentPickers';
import { customAgentPickerReason } from '../customAgentPickerCopy';
import { customAgentPickerAvailable } from '../../../shared/customAgents';
import { t } from '../../i18n';
import Button from '../ui/Button';
import Input from '../ui/Input';
import Checkbox from '../ui/Checkbox';
import { FOCUS_RING } from '../focusRing';
import { IconWarning } from '../icons';
import {
  SKIP_PERMISSIONS_FLAG,
  applySkipPermissions,
  hasSkipPermissions,
  fanoutAgentStem,
  hasStaleSkipPermissions,
  loadLastAgentCmd,
  saveLastAgentCmd,
  supportsSkipPermissions,
} from './fanoutAgentCmd';

/** Count buttons this dialog shows at most (its row holds eight); a larger fan-out is an agent's call. */
const DIALOG_MAX_TASKS = 8;

// 리뷰 발견(Codex+GLM+Claude 3/3 합의) — compete 모드에서 `mode === 'parallel' ?
// taskPrompts : []`처럼 인라인 배열 리터럴을 useEffect 의존성에 넣으면 매 렌더마다
// 새 참조가 생겨 이펙트가 무한 재실행된다(effect→setState(새 배열)→리렌더→새 []→
// effect... "Maximum update depth exceeded"). 모듈 상수로 참조를 고정해 방지.
const EMPTY_TASK_PROMPTS: readonly string[] = [];

/** title 자동 파생: "{프롬프트 앞 24자} #k"(§7 G6). */
function deriveTitle(prompt: string, k: number): string {
  const head = prompt.trim().slice(0, 24).replace(/\s+/g, ' ').trim();
  return head.length > 0 ? `${head} #${k + 1}` : `task #${k + 1}`;
}

/** branch 미리보기용 slug(TaskWorktreeManager.titleToSlug 규칙 동형 — 미리보기 전용). */
function previewSlug(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
    .replace(/-+$/g, '');
}

interface FanOutDialogProps {
  onClose: () => void;
  /** Workspace this spawn belongs to. Falls back to the active workspace. */
  workspaceId?: string;
  /** 앵커 정렬 — 좁은 덱 컨트롤 바에서는 우측 정렬해 왼쪽 오버플로를 막는다. */
  align?: 'left' | 'right';
}

export default function FanOutDialog({ onClose, workspaceId, align = 'left' }: FanOutDialogProps) {
  const t = useT();
  const customPickers = useCustomAgentPickers(true);
  const workspace = useStore((s) => {
    if (workspaceId) return s.workspaces.find((w) => w.id === workspaceId);
    return selectActiveWorkspace(s);
  });
  const pushToast = useStore((s) => s.pushToast);

  const defaultRepo = workspace?.metadata?.cwd ?? '';

  // 'compete' = 같은 작업 N번(경쟁 — 공통 프롬프트만), 'parallel' = 서로 다른 작업
  // N개(병렬 — 태스크별 프롬프트). 상호배타 UI는 아니고(서비스는 항상 공통+개별을
  // 결합) 다이얼로그가 어느 필드를 강조·노출할지만 바꾼다(§7 리뷰).
  const [mode, setMode] = useState<'compete' | 'parallel'>('parallel');
  const [prompt, setPrompt] = useState('');
  const [n, setN] = useState(2);
  // The owner's tasks-per-call setting bounds the choices (at most DIALOG_MAX_TASKS).
  const [perCall, setPerCall] = useState(DEFAULT_FANOUT_TASKS_PER_CALL);
  useEffect(() => {
    let cancelled = false;
    window.electronAPI?.fanout?.getTasksPerCall?.()
      .then((v) => {
        if (cancelled || typeof v !== 'number') return;
        setPerCall(v);
        setN((cur) => Math.min(cur, v));
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, []);
  const [titles, setTitles] = useState<string[]>([]);
  const [titlesEdited, setTitlesEdited] = useState<boolean[]>([]);
  const [taskPrompts, setTaskPrompts] = useState<string[]>([]);
  const [repoPath, setRepoPath] = useState(defaultRepo);
  // Prefilled with the command the last fan-out actually launched. wmux only
  // knows Claude Code's bypass flag, so a Codex (or other CLI) user types their
  // own flag once and it survives into the next fan-out.
  const [agentCmd, setAgentCmd] = useState(() => loadLastAgentCmd() || 'claude');
  // Per-task role, index-aligned with titles. '' = launch on agentCmd as typed.
  const [roles, setRoles] = useState<string[]>([]);
  const roleBindings = useStore((s) => s.orchestratorRoleBindings);
  // The task pane runs the default shell, which shapes the prompt argument.
  const defaultShell = useStore((s) => s.defaultShell);
  const platform = window.electronAPI?.platform ?? 'linux';
  const [submitting, setSubmitting] = useState(false);
  // Two-step launch for the all-empty case (see handleSubmit). Not a modal: the
  // dialog is already a popover, and a second popover over it would be a worse
  // place to read a warning than the button you are about to press again.
  const [confirmEmpty, setConfirmEmpty] = useState(false);

  // repo 기본값이 늦게 로드되면 반영.
  useEffect(() => {
    if (!repoPath && defaultRepo) setRepoPath(defaultRepo);
  }, [defaultRepo, repoPath]);

  // 경쟁 모드에선 태스크별 필드를 숨기므로 서비스에도 보내지 않는다(사용자가 이전에
  // 병렬 모드에서 입력해둔 값은 state에 보존 — 다시 전환하면 되살아난다). 리뷰 발견
  // (3/3 합의): 매 렌더 새 []를 만들면 안 되므로 안정 참조(EMPTY_TASK_PROMPTS)로 고정.
  const effectiveTaskPrompts = mode === 'parallel' ? taskPrompts : EMPTY_TASK_PROMPTS;

  // N·프롬프트 변경 시 미편집 title만 자동 파생(편집분은 보존). 태스크별 프롬프트가
  // 있으면 그쪽에서 파생(개별 작업의 정체성은 개별 프롬프트가 정본).
  useEffect(() => {
    setTitles((prev) => {
      const next = [...prev];
      const edited = titlesEdited;
      for (let k = 0; k < n; k++) {
        if (!edited[k] || next[k] === undefined) {
          const src = (effectiveTaskPrompts[k] ?? '').trim().length > 0 ? effectiveTaskPrompts[k] : prompt;
          next[k] = deriveTitle(src, k);
        }
      }
      next.length = n;
      return next;
    });
    setTitlesEdited((prev) => {
      const next = [...prev];
      next.length = n;
      return next.map((v) => v ?? false);
    });
  }, [n, prompt, effectiveTaskPrompts]); // eslint-disable-line react-hooks/exhaustive-deps

  const promptBytes = useMemo(() => new TextEncoder().encode(prompt).length, [prompt]);
  // 태스크 유효 프롬프트 = 공통 + 개별(빈 쪽 생략) — FanOutService 결합 규칙과 동형.
  const effectiveBytes = useMemo(() => {
    const enc = new TextEncoder();
    return Array.from({ length: n }, (_, k) => {
      const combined = [prompt.trim(), (effectiveTaskPrompts[k] ?? '').trim()].filter((p) => p.length > 0).join('\n\n');
      return enc.encode(combined).length;
    });
  }, [n, prompt, effectiveTaskPrompts]);
  const promptOverCap = effectiveBytes.some((b) => b > FANOUT_PROMPT_MAX_BYTES);
  // 정보성 힌트일 뿐 제출을 막지 않는다(§7 — 환경만 조성도 정당한 사용).
  const promptAllEmpty = effectiveBytes.every((b) => b === 0);

  // Typing a prompt withdraws the question — a stale "are you sure it's empty?"
  // sitting over a filled form is worse than no warning at all.
  useEffect(() => {
    if (!promptAllEmpty) setConfirmEmpty(false);
  }, [promptAllEmpty]);

  // The checkbox is a projection of the agentCmd string, not a second state:
  // typing the flag by hand ticks it, unchecking strips it. That is what keeps
  // the preview below identical to what the task pane will launch.
  const effectiveAgentCmd = agentCmd.trim() || 'claude';
  const canSkipPermissions = supportsSkipPermissions(effectiveAgentCmd);
  const skipPermissions = hasSkipPermissions(effectiveAgentCmd);
  // Switching `claude --dangerously-skip-permissions` over to another launcher
  // would otherwise hide the checkbox with the Claude-only flag still on the
  // line — and fire it at a CLI that rejects it (panel review, GLM).
  const staleSkipPermissions = hasStaleSkipPermissions(effectiveAgentCmd);
  // agy reads ignored files (owner decision C): warn when this fan-out can put
  // a task on agy, by the command above or by a task's role binding.
  const usesAgy =
    fanoutAgentStem(effectiveAgentCmd) === 'agy' ||
    roles.some((r) => !!r && roleBindings[r]?.agent === 'agy');

  const setTitleAt = useCallback((k: number, v: string) => {
    setTitles((prev) => {
      const next = [...prev];
      next[k] = v;
      return next;
    });
    setTitlesEdited((prev) => {
      const next = [...prev];
      next[k] = true;
      return next;
    });
  }, []);

  const setTaskPromptAt = useCallback((k: number, v: string) => {
    setTaskPrompts((prev) => {
      const next = [...prev];
      next[k] = v;
      return next;
    });
  }, []);

  const setRoleAt = useCallback((k: number, v: string) => {
    setRoles((prev) => {
      const next = [...prev];
      next[k] = v;
      return next;
    });
  }, []);

  const handleSubmit = useCallback(async () => {
    if (submitting) return;
    // §7: 프롬프트가 전부 비어도 거부하지 않는다 — "환경만 조성"(worktree·에이전트
    // 페인만 열고 사람이 직접 입력)도 정당한 사용이다. 캡 초과만 클라에서도 막는다.
    if (promptOverCap) {
      pushToast({ level: 'warn', message: t('fanout.errPromptTooLarge', { max: FANOUT_PROMPT_MAX_BYTES }) });
      return;
    }
    if (!repoPath.trim()) {
      pushToast({ level: 'warn', message: t('fanout.errRepoRequired') });
      return;
    }
    // §7 still holds — N environments with no prompt is a legitimate use — but
    // it is almost never what someone means when they have just filled in
    // titles and roles and forgotten the prompt. So it is confirmed, not
    // refused: press Launch again and it goes.
    if (promptAllEmpty && !confirmEmpty) {
      setConfirmEmpty(true);
      return;
    }
    setSubmitting(true);
    // 호출 단위 멱등키 1회 발급(§2 G1) — 더블클릭·재시도가 N배 worktree를 못 찍는다.
    const idempotencyKey = generateId('fanout');
    try {
      const res = await window.electronAPI.fanout.start({
        idempotencyKey,
        prompt,
        titles: titles.slice(0, n),
        taskPrompts: Array.from({ length: n }, (_, k) => effectiveTaskPrompts[k] ?? ''),
        roles: Array.from({ length: n }, (_, k) => roles[k] ?? ''),
        repoPath: repoPath.trim(),
        agentCmd: effectiveAgentCmd,
        // 렌더러 신뢰 신원(§2 — channelLocal과 동일 trust basis). owner = 생성자
        // (스펙 §5.1 born-owned=createdBy)라 활성 워크스페이스로 고정한다. CEO 자동
        // 승격은 하지 않는다(생성자 소유권을 CEO로 뭉개면 born-owned 계약 위반).
        verifiedWorkspaceId: workspace?.id ?? '',
      });
      // Remember the command that actually launched (next dialog prefills it).
      // Only when a task really started: a preflight rejection launches nothing,
      // and overwriting the memory with it would lose a working command.
      if (didLaunch(res)) saveLastAgentCmd(effectiveAgentCmd);
      // owner(부모) ws id = fan-out을 실행한 대상 워크스페이스(§5.1 born-owned).
      reportResult(res, pushToast, workspace?.id ?? '');
      // fan-out 완료 직후 미션 캐시 즉시 refetch(순수 pull이라 push가 없다 —
      // 배경 폴링을 기다리지 않고 사이드바 "Missions" 섹션을 바로 채운다).
      const parentId = workspace?.id;
      if (parentId) void useStore.getState().refreshMissions(parentId);
      // #1481 — the launch record now exists; pick up its provenance.
      void useStore.getState().refreshFanoutProvenance?.();
      onClose();
    } catch (err) {
      pushToast({ level: 'error', message: t('fanout.failed', { error: err instanceof Error ? err.message : String(err) }) });
    } finally {
      setSubmitting(false);
    }
  }, [submitting, prompt, promptOverCap, promptAllEmpty, confirmEmpty, repoPath, titles, effectiveTaskPrompts, roles, n, effectiveAgentCmd, workspace, pushToast, t]);

  const label = 'text-[13px] font-medium text-[var(--text-main)] mb-1.5 block';

  return (
    <div
      // Portaled by ComposeHost — relative so the host's fixed position owns placement.
      // overflow-x-hidden is explicit: the sticky footer's `-mx-3` reaches past
      // the padding box, and `overflow-y-auto` alone computes overflow-x to
      // `auto` — which would hand a 420px dialog a horizontal scrollbar.
      className={`${align === 'right' ? 'ml-auto' : ''} ui-popover ui-surface relative z-50 max-h-[70vh] overflow-y-auto overflow-x-hidden`}
      style={{ width: 'min(420px, calc(100vw - 24px))', padding: 16 }}
      data-testid="fanout-dialog"
    >
      <div className="text-[14px] font-semibold text-[var(--text-main)] mb-3">{t('fanout.title')}</div>

      <div className="flex rounded-full p-[3px] mb-2 bg-[color-mix(in_srgb,var(--text-main)_6%,transparent)]" role="tablist" data-testid="fanout-mode">
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'compete'}
          className={`flex-1 text-[13px] font-medium rounded-full py-1 transition-colors ${FOCUS_RING} ${mode === 'compete' ? 'bg-[color-mix(in_srgb,var(--text-main)_12%,transparent)] text-[var(--text-main)]' : 'text-[var(--text-sub)] hover:text-[var(--text-main)]'}`}
          onClick={() => setMode('compete')}
          data-testid="fanout-mode-compete"
        >
          {t('fanout.modeCompete')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'parallel'}
          className={`flex-1 text-[13px] font-medium rounded-full py-1 transition-colors ${FOCUS_RING} ${mode === 'parallel' ? 'bg-[color-mix(in_srgb,var(--text-main)_12%,transparent)] text-[var(--text-main)]' : 'text-[var(--text-sub)] hover:text-[var(--text-main)]'}`}
          onClick={() => setMode('parallel')}
          data-testid="fanout-mode-parallel"
        >
          {t('fanout.modeParallel')}
        </button>
      </div>
      <div className="text-[11px] text-[var(--text-sub)] mb-3">
        {mode === 'compete' ? t('fanout.modeCompeteHint') : t('fanout.modeParallelHint')}
      </div>

      <label className={label}>{t('fanout.promptLabel')}</label>
      <textarea
        className="ui-input h-20 resize-none text-[13px]"
        value={prompt}
        onChange={(e) => setPrompt(e.target.value)}
        placeholder={t('fanout.promptPlaceholder')}
        data-testid="fanout-prompt"
      />
      <div className={`text-[11px] mt-1 mb-3 tabular-nums ${promptOverCap ? 'text-[var(--accent-red)]' : 'text-[var(--text-sub)]'}`}>
        {t('fanout.bytes', { bytes: promptBytes, max: FANOUT_PROMPT_MAX_BYTES })}
      </div>

      <label className={label}>{t('fanout.taskCount', { n })}</label>
      <div className="flex gap-1 mb-3" data-testid="fanout-n">
        {Array.from({ length: Math.min(perCall, DIALOG_MAX_TASKS) }, (_, i) => i + 1).map((count) => (
          <button
            key={count}
            type="button"
            aria-pressed={n === count}
            // Neutral selection: the warm fill is kept for Launch.
            className={`flex-1 h-7 rounded-[8px] text-[13px] tabular-nums border transition-colors ${FOCUS_RING} ${
              n === count
                ? 'border-transparent bg-[color-mix(in_srgb,var(--text-main)_12%,transparent)] text-[var(--text-main)] font-medium'
                : 'border-[var(--surface-hairline)] text-[var(--text-sub)] hover:bg-[var(--surface-fill-hover)]'
            }`}
            onClick={() => setN(count)}
            data-testid={`fanout-n-${count}`}
          >
            {count}
          </button>
        ))}
      </div>

      <label className={label}>{t('fanout.titlesLabel')}</label>
      <div className="space-y-2 mb-3">
        {Array.from({ length: n }, (_, k) => (
          <div key={k} className="rounded-[12px] border border-[var(--surface-hairline)] bg-[var(--surface-fill)] p-2.5">
            {/* Title + role on one row, the derived branch name on its own line
                below. All three competed for a 420px dialog: the title Input
                was `flex-1` WITHOUT `min-w-0` (so its `min-width: auto` refused
                to shrink), the role select sizes to its longest option text,
                and the slug was `shrink-0` — the row overflowed the card, the
                title field collapsed to a sliver, and the slug left the dialog
                entirely. The slug is derived feedback, not an input, so it does
                not belong in the same competition. */}
            <div className="flex items-center gap-2 mb-1">
              <Input
                className="min-w-0 flex-1 text-[13px]"
                value={titles[k] ?? ''}
                onChange={(e) => setTitleAt(k, e.target.value)}
                data-testid={`fanout-title-${k}`}
              />
              {/* Per-task role. The agent + model each role launches on is the
                  operator's own binding (Settings → role bindings), so the
                  option text names the bound agent: picking "Reviewer" here is
                  how one fan-out puts its review task on a different CLI than
                  its build tasks. Unbound roles stay selectable — the task then
                  launches on the command above, unchanged. */}
              {/* Bounded at both ends. The old floor (92px) was narrow enough
                  that a bound role — "Reviewer — claude" — was cut mid-word in
                  the closed select, which is the one state you read it in; the
                  ceiling stays so it cannot squeeze the title field. */}
              <select
                aria-label={t('fanout.roleLabel', { k: k + 1 })}
                className="ui-input shrink-0 text-[12px] py-1"
                style={{ minWidth: 132, maxWidth: 168 }}
                value={roles[k] ?? ''}
                onChange={(e) => setRoleAt(k, e.target.value)}
                data-testid={`fanout-role-${k}`}
              >
                <option value="">{t('fanout.roleNone')}</option>
                {ORCH_ROLES.map((r) => (
                  <option key={r} value={r}>
                    {roleBindings[r]?.agent ? `${r} — ${roleBindings[r]?.agent}` : r}
                  </option>
                ))}
              </select>
            </div>
            <div
              className="mb-1.5 truncate text-[11px] text-[var(--text-sub)] font-mono"
              title={`wtask/${previewSlug(titles[k] ?? '')}`}
              data-testid={`fanout-slug-${k}`}
            >
              wtask/{previewSlug(titles[k] ?? '') || '…'}
            </div>
            {mode === 'parallel' && (
              <>
                <textarea
                  className="ui-input h-14 resize-none text-[12px]"
                  value={taskPrompts[k] ?? ''}
                  onChange={(e) => setTaskPromptAt(k, e.target.value)}
                  placeholder={t('fanout.taskPromptPlaceholder', { k: k + 1 })}
                  data-testid={`fanout-task-prompt-${k}`}
                />
                {effectiveBytes[k] > FANOUT_PROMPT_MAX_BYTES && (
                  <div className="text-[11px] tabular-nums text-[var(--accent-red)]">
                    {t('fanout.bytes', { bytes: effectiveBytes[k], max: FANOUT_PROMPT_MAX_BYTES })}
                  </div>
                )}
              </>
            )}
          </div>
        ))}
      </div>

      {promptAllEmpty && (
        <div className="text-[11px] text-[var(--text-sub)] mb-3" data-testid="fanout-empty-hint">
          {t('fanout.envOnlyHint')}
        </div>
      )}

      <label className={label}>{t('fanout.repoLabel')}</label>
      <Input className="mb-3 font-mono text-[12px]" value={repoPath} onChange={(e) => setRepoPath(e.target.value)} data-testid="fanout-repo" />

      <label className={label}>{t('fanout.agentLabel')}</label>
      <Input className="mb-2 font-mono text-[12px]" value={agentCmd} onChange={(e) => setAgentCmd(e.target.value)} data-testid="fanout-agent" />
      {customPickers.length > 0 && (
        // The operator's custom agents, listed but not choosable here: a
        // fan-out runs one from a preset row only.
        <div className="mb-2 text-[11px] text-[var(--text-muted)]" data-testid="fanout-custom-agents">
          <span>{t('customAgentPicker.group')}: </span>
          {customPickers.map((entry, i) => (
            <span
              key={entry.stem}
              aria-disabled="true"
              // Removed or unreadable: why, then the fan-out rule.
              title={customAgentPickerAvailable(entry) ? t('customAgentPicker.fanoutDisabled') : `${customAgentPickerReason(t, entry)}. ${t('customAgentPicker.fanoutDisabled')}`} data-custom-agent={entry.stem} data-state={entry.state}>
              {i > 0 ? ', ' : ''}{entry.name}
            </span>
          ))}
          <span> · {t('customAgentPicker.fanoutDisabled')}</span>
        </div>
      )}

      {canSkipPermissions ? (
        <label className="mb-1 flex items-center gap-2 cursor-pointer select-none text-[12px] text-[var(--text-sub)]">
          <Checkbox
            checked={skipPermissions}
            // Toggle the EFFECTIVE command, not the raw field: with the field
            // empty the preview already reads `claude`, so toggling the raw ''
            // silently did nothing (panel review, Codex).
            onCheckedChange={(next) => setAgentCmd(applySkipPermissions(effectiveAgentCmd, next))}
            data-testid="fanout-skip-permissions"
          />
          <span className="font-mono">{SKIP_PERMISSIONS_FLAG}</span>
        </label>
      ) : staleSkipPermissions ? (
        <div className="mb-1 flex items-center gap-2 text-[11px] text-[var(--accent-red)]" data-testid="fanout-skip-permissions-stale">
          <span>{t('fanout.skipPermissionsStale', { agent: fanoutAgentStem(effectiveAgentCmd) })}</span>
          <Button
            size="sm"
            variant="secondary"
            className="shrink-0"
            onClick={() => setAgentCmd(applySkipPermissions(effectiveAgentCmd, false))}
            data-testid="fanout-skip-permissions-strip"
          >
            {t('fanout.skipPermissionsStrip')}
          </Button>
        </div>
      ) : (
        <div className="mb-1 text-[11px] text-[var(--text-sub)]" data-testid="fanout-skip-permissions-unsupported">
          {t('fanout.skipPermissionsUnsupported')}
        </div>
      )}
      {skipPermissions && canSkipPermissions && (
        <div className="mb-1 text-[11px] text-[var(--accent-red)]">{t('fanout.skipPermissionsWarning')}</div>
      )}
      {usesAgy && (
        <div className="mb-1 text-[11px] text-[var(--accent-red)]" data-testid="fanout-agy-warning">
          {t('fanout.agyReadsIgnoredFiles')}
        </div>
      )}

      {/* Launch command — the line the task pane fires, and the value remembered
          for the next fan-out. main appends the prompt file as one argument
          (FanOutService.buildInitialCommand), so show that too rather than
          claiming a bare agent command is the whole line (panel review, 2/2). */}
      <label className={`${label} mt-3`}>{t('fanout.commandPreviewLabel')}</label>
      <code
        className="mb-3 block rounded-[10px] border border-[var(--surface-hairline)] bg-[var(--surface-fill)] px-2.5 py-2 font-mono text-[12px] text-[var(--text-main)] select-text"
        style={{ overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}
        data-testid="fanout-command-preview"
      >
        {effectiveAgentCmd}
        {/* agy takes its prompt only from -i: main puts it there, so does the preview. */}
        {!promptAllEmpty && promptFlagForLauncher(effectiveAgentCmd) && ` ${promptFlagForLauncher(effectiveAgentCmd)}`}
        {!promptAllEmpty && (
          <span className="text-[var(--text-sub)]" data-testid="fanout-command-preview-prompt">
            {' '}
            {promptArgumentPreview(effectiveAgentCmd, t('fanout.commandPreviewPromptFile'), platform, defaultShell)}
          </span>
        )}
      </code>

      {confirmEmpty && (
        <div
          className="ui-notice mb-3 flex items-start gap-2 px-3 py-2 text-[11px] leading-4 text-[var(--text-main)]"
          role="alert"
          data-testid="fanout-confirm-empty"
        >
          <span className="shrink-0 pt-px" style={{ color: 'var(--accent-yellow)' }} aria-hidden="true">
            <IconWarning size={12} />
          </span>
          {t('fanout.confirmEmpty', { n })}
        </div>
      )}

      {/* Pinned footer. The dialog is a 70vh scroll container, so with the
          actions in normal flow the primary action sat below the fold — you
          had to scroll a form to find out how to submit it. Sticky keeps
          Launch reachable at every scroll position; the negative margins undo
          the dialog's own padding so the bar spans the full width and content
          scrolls under it rather than beside it. */}
      <div className="sticky -bottom-4 -mx-4 -mb-4 flex items-center justify-end gap-2 border-t border-[var(--surface-hairline)] bg-[var(--bg-base)] px-4 py-3">
        <Button size="md" variant="secondary" onClick={onClose}>
          {t('fanout.cancel')}
        </Button>
        <Button
          size="md"
          variant="primary"
          disabled={submitting || promptOverCap}
          onClick={handleSubmit}
          data-testid="fanout-submit"
        >
          {submitting ? t('fanout.spawning') : t('fanout.spawn', { n })}
        </Button>
      </div>
    </div>
  );
}

/** Whether the call actually started a task — a rejected or all-failed fan-out
 *  must not overwrite the remembered command. */
function didLaunch(res: unknown): boolean {
  const r = (res ?? {}) as FanOutResultLike;
  if (r.error) return false;
  return (r.tasks ?? []).some((task) => task.ok);
}

/** 결과 리포트 → 토스트(미물질화·채널 미연결·프롬프트 미발사 구분 — §7). */
interface FanOutResultLike {
  ok?: boolean;
  error?: string;
  /** T3 — e.g. the tasks branched from HEAD because origin could not be fetched. */
  warnings?: string[];
  tasks?: Array<{
    ok?: boolean;
    title?: string;
    error?: string;
    unmaterialized?: boolean;
    channelDisconnected?: boolean;
    // F5 — diff 진입 재료(FanOutTaskResult에서 반환).
    taskId?: string;
    workspaceId?: string;
    worktreePath?: string;
    // J3 §3 — onExhausted 토스트 매핑 재료(ptyId→태스크).
    ptyId?: string;
    // F2 — 재발사용 원래 initialCommand(에이전트 기동+프롬프트 주입).
    initialCommand?: string;
  }>;
}

type PushToast = (t: {
  level: 'info' | 'warn' | 'error';
  message: string;
  action?: { label: string; onClick: () => void };
}) => string;

function reportResult(res: unknown, pushToast: PushToast, ownerWorkspaceId: string): void {
  const r = (res ?? {}) as FanOutResultLike;
  if (r.error) {
    pushToast({ level: 'error', message: t('fanout.rejected', { error: r.error }) });
    return;
  }
  const tasks = r.tasks ?? [];

  // J3 §3 — onExhausted 토스트가 소비할 ptyId→태스크 매핑을 등록(발사 실패 통지는
  // fan-out 반환 이후 비동기로 오므로 store에 남겨둔다). ptyId 없는 태스크는 생략.
  // F2: 재발사가 원문 프롬프트가 아니라 원래 initialCommand(에이전트 기동+프롬프트
  // 주입)를 재전송해야 하므로 initialCommand도 함께 싣는다.
  const ptyEntries = tasks
    .filter((t) => t.ptyId && t.taskId)
    .map((t) => ({
      ptyId: t.ptyId as string,
      taskId: t.taskId as string,
      title: t.title ?? (t.taskId as string),
      ...(t.worktreePath ? { worktreePath: t.worktreePath } : {}),
      ...(t.initialCommand ? { initialCommand: t.initialCommand } : {}),
    }));
  if (ptyEntries.length > 0) useStore.getState().registerTaskPtys(ptyEntries);

  const ok = tasks.filter((t) => t.ok).length;
  const fail = tasks.length - ok;
  const unmaterialized = tasks.filter((t) => t.unmaterialized).length;
  const disconnected = tasks.filter((t) => t.ok && t.channelDisconnected).length;

  const parts: string[] = [t('fanout.summarySuccess', { ok }) + (fail > 0 ? ` · ${t('fanout.summaryFailed', { fail })}` : '')];
  if (unmaterialized > 0) parts.push(t('fanout.summaryUnmaterialized', { count: unmaterialized }));
  if (disconnected > 0) parts.push(t('fanout.summaryDisconnected', { count: disconnected }));
  pushToast({
    level: fail > 0 ? 'error' : disconnected > 0 || unmaterialized > 0 ? 'warn' : 'info',
    message: parts.join(' · '),
  });
  for (const w of r.warnings ?? []) {
    if (typeof w === 'string' && w.trim()) pushToast({ level: 'warn', message: w });
  }

  // F5 — ONE toast for the diff entry point, not one per task. A fan-out of 8
  // pushed 8 identical-looking cards on top of the summary that had just been
  // posted, so the summary was off-screen before it could be read and the
  // "open diff" action was 8 races to click the right card. The action now
  // opens the first ready task's diff; the rest are one click away in the
  // sidebar's task list, which is where they live permanently anyway.
  const ready = tasks.filter((task) => task.ok && task.taskId && task.workspaceId);
  const first = ready[0];
  if (!first) return;
  const taskId = first.taskId as string;
  const workspaceId = first.workspaceId as string;
  const title = first.title ?? taskId;
  pushToast({
    level: 'info',
    message: ready.length === 1 ? t('fanout.taskReady', { title }) : t('fanout.tasksReady', { count: ready.length }),
    action: {
      label: ready.length === 1 ? t('fanout.openDiff') : t('fanout.openFirstDiff'),
      onClick: () => openTaskDiff(taskId, workspaceId, title, ownerWorkspaceId),
    },
  });
}
