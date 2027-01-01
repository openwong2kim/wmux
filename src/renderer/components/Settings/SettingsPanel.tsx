import type { FinishedPaneMode } from '../../../shared/finishedPane';
import { TerminalEngineSetting } from './TerminalEngineSetting';
import { KeptDaemonRow } from './KeptDaemonRow';
import { PR_FIX_CYCLE_CAP_MAX, PR_FIX_CYCLE_CAP_MIN } from '../../../shared/prFixCycleCap';
import { REVIEW_NUDGE_HOLD_MINUTES_MAX, REVIEW_NUDGE_HOLD_MINUTES_MIN } from '../../../shared/reviewNudgeHold';
import { DEFAULT_FANOUT_ACCOUNT_POOL_SETTINGS, normalizeFanoutAccountPoolSettings, type FanoutAccountPoolSettings } from '../../../shared/fanoutAccountPool';
import { QuickCommandsSection } from './QuickCommandsSection';
import { SecretHookSetting } from './SecretHookSetting';
import { TaskSupervisorSetting } from './TaskSupervisorSetting';
import { CredentialEnvSetting } from './CredentialEnvSetting';
import { useEffect, useMemo, useRef, useState, useCallback, type ReactNode } from 'react';
import type { LabsStatus } from '../../../shared/labsSettings';
import { BROWSER_BACKENDS, isBrowserBackend } from '../../../shared/browserBackend';
import { isWslShellPath } from '../../../shared/wslDistro';
import type { ImagePasteMode } from '../../../shared/imagePaste';
import { useShallow } from 'zustand/react/shallow';
import { workspaceCloseRefusal } from '../Moa/moaHqGuard';
import { useStore } from '../../stores';
import { selectWorkspaceMuteRows } from '../../stores/selectors/workspaceProjections';
import { LOCALE_OPTIONS, type Locale } from '../../i18n';
import { useT } from '../../hooks/useT';
import { useIpc, type UseIpcReturn } from '../../hooks/useIpc';
import { THEME_OPTIONS, THEME_STYLES, type ThemeStyle, XTERM_PALETTE_OPTIONS, XTERM_PALETTES, builtinToCustom, DEFAULT_CUSTOM_THEME, PRE_CONTRAST_LIFT_TEXT, deriveBuiltinPalette, deriveFullPalette, tokenAttrs, type BuiltinThemeId, type ThemeId, type XtermPaletteId, type UIThemeTokenKey, type TokenRole, type FullCssPalette } from '../../themes';
import {
  TAILWIND_PALETTE,
  TAILWIND_SHADES,
  TAILWIND_HUES,
  TAILWIND_NEUTRAL_HUES,
  TAILWIND_COLOR_HUES,
  nearestTailwindSwatch,
  type TailwindHue,
} from '../../tailwindPalette';
import {
  evaluateToken,
  nudgeForReport,
  type ForegroundTokenKey,
  type ContrastReport,
} from '../../contrastSafety';
import type { CustomThemeColors, NotificationCategory, Workspace, XtermThemeColors } from '../../../shared/types';
import { getWorkspacePtyIds } from '../../../shared/paneUtils';
import { destroyWorkspaceRemoteSessions } from '../../utils/remoteSessionTeardown';
import type { ChromePreset } from '../../../shared/chromePresets';
import { ROLE_PRESET_SPECS, applyRolePreset, hasRolePreset, rolePresetApplied, rolePresetSkipsPermissions } from '../../../shared/rolePresets';
import { NOTIFICATION_CATEGORIES } from '../../../shared/types';
import { ORCH_ROLES, applyRoleBinding, launcherSupportsModelFlag, type RoleBinding } from '../../../shared/orchestratorRole';
import { customAgentLaunchLine, customAgentStem, findCustomAgent, type CustomAgent } from '../../../shared/customAgents';
import {
  DEFAULT_FANOUT_WORKER_PERMISSION_MODE,
  FANOUT_WORKER_PERMISSION_MODES,
  isFanoutWorkerPermissionMode,
  type FanoutWorkerPermissionMode,
} from '../../../shared/workerLaunch';
import {
  DEFAULT_FANOUT_DEPTH,
  DEFAULT_FANOUT_TASKS_PER_CALL,
  MAX_FANOUT_DEPTH,
  MAX_FANOUT_HOURLY_TASK_CAP,
  MAX_FANOUT_LIVE_TASK_CAP,
  MAX_FANOUT_TASKS_PER_CALL,
} from '../../../shared/fanoutTaskCaps';
import { SettingLimitInput } from './SettingLimitInput';
import { A2A_TASK_RETENTION_MAX_DAYS } from '../../../shared/a2aTaskCleanup';
import {
  ADVERTISED_SHORTCUTS,
  builtinCombosFor,
  comboFromEvent,
  concreteCombo,
  effectiveBindings,
  defaultRowsFor,
  displayCombo,
  isPluginPageShortcut,
  pluginPageShortcut,
  settingsUnboundRows,
  type ShortcutActionId,
} from '../../../shared/keymap';
import { usePlugins } from '../../plugins/usePlugins';
import { railPagePlugins } from '../../plugins/railPagePlugins';
import { shortcutPressGuard } from '../../utils/shortcutBindings';
import {
  builtinKeyConflict,
  customKeyConflict,
  describeShortcut,
  rebindProblemText,
  type KeyConflict,
} from '../../utils/shortcutRebind';
import KeyConflictConfirm from '../shared/KeyConflictConfirm';
import { CLAUDE_EFFORT_LEVELS } from '../../../shared/claudeModels';
import { agentRow, ROLE_PICKER_AGENTS } from '../../../shared/agentIdentity';
import { PROMPT_CACHE_TTL_AGENTS, PROMPT_CACHE_TTL_DEFAULT_MINUTES, PROMPT_CACHE_TTL_MAX_MINUTES } from '../FleetView/promptCacheWarmth';
import {
  agyEffortOf,
  agyFamilyOf,
  CATALOG_AGENTS,
  staticClaudeModels,
  type CatalogModel,
  type ModelCatalogResult,
} from '../../../shared/modelCatalog';
import { freshContextGrammarFor, launchGrammarFor } from '../../../shared/agentLaunchOptions';
import { ModelCombobox } from './ModelCombobox';
import { MULTIVIEW_ARRANGEMENTS } from '../../utils/multiviewGrid';
import type { NicInfo, LanLinkNic, LanLinkStatus, LanLinkStopReason } from '../../../shared/lanlink';
import { lanLinkStopReasonKey } from '../Remote/lanLinkStopReason';
import { FirewallNoticeView, ListenProblemView, useFirewall, useListenProblem } from '../Remote/FirewallNotice';
import type { FirstRunCheckResult } from '../../../shared/firstRun';
import { FIRST_RUN_REOPEN_EVENT } from '../../../shared/firstRun';
import { ClaudeIntegrationSection } from './ClaudeIntegrationSection';
import { IntegrationSetupSectionContainer, MCP_STATUS_CHANGED_EVENT } from './IntegrationSetupSection';
import { McpStatusSection } from './McpStatusSection';
import { AccountsSection } from './AccountsSection';
import { AgyAccountsSection } from './AgyAccountsSection';
import { FanoutPresetsSection } from './FanoutPresetsSection';
import { CustomAgentsSection } from './CustomAgentsSection';
import { A2aRemoteSection } from './A2aRemoteSection';
import { RemoteSpawnSection } from './RemoteSpawnSection';
import { terminalFontFamilyCss } from '../../utils/terminalFont';
import { hasBareFunctionKeyBinding } from '../../utils/functionKeyBinding';
import { Icon, IconX, IconCheck, IconChevron, IconExternalLink, IconBrowser, IconComputer, IconUsers, IconRobot, IconRemoteDevices, IconPlus, IconWarning } from '../icons';
import { TabComputerUse } from './ComputerUseSection';
import { QuickLaunchSection } from './QuickLaunchSection';
import PairedDevicesModal from '../StatusBar/PairedDevicesModal';
import { FOCUS_RING } from '../focusRing';
import { SETTINGS_CATALOG, SETTINGS_NAV_GROUPS, catalogEntryFor, catalogEntryOnPlatform, catalogKeysOn, resolveSettingsTab, type SettingsTabId } from '../../settings/catalog';
import { themeBlocksWindowGlass, windowGlassSupported, type WindowGlassLevel } from '../../utils/windowGlass';
import { matchSettings, tabHitCount } from '../../settings/searchSettings';
import { CursorShapePicker } from './CursorShapePicker';
import { SettingsSearchResults } from './SettingsSearchResults';
import UiButton from '../ui/Button';
import Switch from '../ui/Switch';
import Checkbox from '../ui/Checkbox';
import Select from '../ui/Select';
import { SIBLING_COLLISION_INTERVAL_CHOICES_MIN } from '../../../shared/siblingCollision';
import Input from '../ui/Input';
import SegmentedControl from '../ui/SegmentedControl';
import { themePolarity } from '../../themeMode';
import { resolveAttentionRemindMs } from '../Sidebar/attentionBlink';
import Badge from '../ui/Badge';
import TokenUsageTab from './tabs/TokenUsageTab';
import './settings.css';
import {
  DEFAULT_MACHINE_HEALTH_AUTO_PAUSE,
  DEFAULT_MACHINE_HEALTH_SPAWN_POLICY,
  MACHINE_HEALTH_SPAWN_POLICIES,
  isMachineHealthAutoPause,
  isMachineHealthSpawnPolicy,
  type MachineHealthAutoPause,
  type MachineHealthSpawnPolicy,
} from '../../../shared/machineHealth';
import { SettingsSection, SettingRow, SettingNote, OwnedDialogContext, useOwnedDialog } from './SettingsLayout';
import { MAX_WORKSPACE_IDLE_DAYS, MIN_WORKSPACE_IDLE_DAYS } from '../../../shared/workspaceSettle';
import { sendWorkspaceSettleIdleDays } from '../../hooks/useWorkspaceSettleBridge';
import { FactoryTab } from './FactoryTab';
import { PushRelaySection } from './PushRelaySection';
import { matchesShortcutQuery } from './shortcutSearch';
import { runStarAction } from '../../utils/starPrompt';
import { verifyFailedAfterAvailable, verifyFailedAfterNotice, verifyFailedDisplayVersion } from './updateVerifyNotice';

// ─── Types ────────────────────────────────────────────────────────────────────

type TabId = SettingsTabId;
type ShellInfo = { name: string; path: string; args?: string[] };

// ─── Card primitive ────────────────────────────────────────────────────────────
//
// A free-form quiet container (12px radius, surface hairline + fill) for the
// few blocks that are not a list of rows: the About header, the role-binding
// grid, the custom theme editor's panels. Lists of settings use
// SettingsSection, which draws ONE container around its rows.

function Card({
  className = '',
  style,
  children,
  ...rest
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={`rounded-[12px] ${className}`}
      style={{ backgroundColor: 'var(--surface-fill)', border: '1px solid var(--surface-hairline)', ...style }}
      {...rest}
    >
      {children}
    </div>
  );
}

// ─── Button primitive ──────────────────────────────────────────────────────────
//
// The shared ui/Button at the row size (32px, 13px). Settings is a quiet
// surface: secondary is flat, and a tab carries at most one primary — the
// action that unblocks the user first (DESIGN.md "One primary per surface").

type ButtonVariant = 'secondary' | 'primary' | 'destructive' | 'ghost';

function Button({
  variant = 'secondary',
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant }) {
  return <UiButton variant={variant} size="md" {...rest} />;
}

// ─── Status badge ──────────────────────────────────────────────────────────────
//
// A check (ok) / cross (fail) status mark. Carries an aria-label so the state
// is exposed to assistive tech.

function StatusBadge({ ok, okLabel = 'OK', failLabel = 'Not OK' }: { ok: boolean; okLabel?: string; failLabel?: string }) {
  return (
    <span
      role="img"
      aria-label={ok ? okLabel : failLabel}
      className="shrink-0 inline-flex items-center justify-center"
      style={{ color: ok ? 'var(--accent-green)' : 'var(--text-muted)', width: 14, height: 14 }}
    >
      {ok ? <IconCheck /> : <IconX />}
    </span>
  );
}

// ─── Contrast safety badge (custom theme editor, PR1) ───────────────────────
//
// Fixed high-contrast styling on purpose: this badge warns when the user's
// chosen colors are hard to read, so it must stay legible even if the live
// theme tokens are broken. It therefore NEVER uses var(--*) — every color here
// is a hardcoded, self-sufficient pair (dark glyphs on light chips). See
// plans/color-customization-inspect-mode.md §4.4.

// Self-contained palettes (no theme tokens). amber = warning, red = severe.
const CONTRAST_BADGE_STYLE = {
  ok:     { bg: '#0B3D1E', fg: '#7DE6A3', border: '#1F7A45' }, // green on near-black
  warn:   { bg: '#3D2A00', fg: '#FFC247', border: '#A06A00' }, // amber on dark amber
  severe: { bg: '#4A0F0F', fg: '#FF8A80', border: '#B02A2A' }, // red on dark red
} as const;

/**
 * Live WCAG badge for one foreground token. Renders an OK check when every
 * background pair clears AA, otherwise an amber (or red, if any pair is below
 * the 3:1 floor) warning chip describing the worst pair. Severe cases announce
 * via aria-live="assertive". Warning only — no clamping happens here.
 */
export function ContrastBadge({
  report,
  t,
  surfaceLabel,
}: {
  report: ContrastReport;
  t: (key: string, vars?: Record<string, string | number>) => string;
  surfaceLabel: (bg: string) => string;
}) {
  if (report.allPass) {
    const s = CONTRAST_BADGE_STYLE.ok;
    return (
      <span
        role="img"
        aria-label={t('settings.contrast.ok')}
        data-testid={`contrast-badge-${report.token}`}
        data-contrast-state="ok"
        className="shrink-0 inline-flex items-center justify-center rounded"
        style={{ backgroundColor: s.bg, color: s.fg, border: `1px solid ${s.border}`, width: 16, height: 16 }}
      >
        <IconCheck />
      </span>
    );
  }

  const severe = report.anySevere;
  const s = severe ? CONTRAST_BADGE_STYLE.severe : CONTRAST_BADGE_STYLE.warn;
  const ratio = report.worstRatio.toFixed(1);
  const surface = surfaceLabel(report.worstBg);
  const msg = t(severe ? 'settings.contrast.severe' : 'settings.contrast.warn', { ratio, surface });

  return (
    <span
      role="img"
      aria-label={msg}
      // Severe failures (<3:1) are announced assertively; AA misses stay polite.
      aria-live={severe ? 'assertive' : 'polite'}
      data-testid={`contrast-badge-${report.token}`}
      data-contrast-state={severe ? 'severe' : 'warn'}
      className="shrink-0 inline-flex items-center gap-1 rounded px-1 font-mono tabular-nums"
      style={{ backgroundColor: s.bg, color: s.fg, border: `1px solid ${s.border}`, height: 18, fontSize: 10, lineHeight: '16px' }}
    >
      <span aria-hidden="true" style={{ width: 10, height: 10, display: 'inline-flex' }}><IconX /></span>
      <span aria-hidden="true">{ratio}:1</span>
    </span>
  );
}

// ─── Tab icons (stroke line icons — 14px, currentColor) ───────────────────────

function IconGeneral() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true" xmlns="http://www.w3.org/2000/svg">
      <line x1="2" y1="3.5" x2="12" y2="3.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <line x1="2" y1="7" x2="12" y2="7" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <line x1="2" y1="10.5" x2="12" y2="10.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <circle cx="4.5" cy="3.5" r="1.6" fill="currentColor" />
      <circle cx="9.5" cy="7" r="1.6" fill="currentColor" />
      <circle cx="5.5" cy="10.5" r="1.6" fill="currentColor" />
    </svg>
  );
}

function IconAppearance() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true" xmlns="http://www.w3.org/2000/svg">
      <circle cx="7" cy="7" r="5" stroke="currentColor" strokeWidth="1.3" />
      <path d="M7 2a5 5 0 0 1 0 10z" fill="currentColor" />
    </svg>
  );
}

function IconNotifications() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true" xmlns="http://www.w3.org/2000/svg">
      <path d="M3.5 9.5c.7-.7.9-1.7.9-2.9a2.6 2.6 0 0 1 5.2 0c0 1.2.2 2.2.9 2.9z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <path d="M5.9 11.2a1.2 1.2 0 0 0 2.2 0" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  );
}

function IconLabs() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true" xmlns="http://www.w3.org/2000/svg">
      <path d="M5.4 2h3.2M6 2v3.6L2.8 11a.7.7 0 0 0 .6 1h7.2a.7.7 0 0 0 .6-1L8 5.6V2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function IconShortcuts() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true" xmlns="http://www.w3.org/2000/svg">
      <rect x="1.5" y="3.5" width="11" height="7" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
      <line x1="3.7" y1="5.9" x2="3.7" y2="5.9" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <line x1="5.7" y1="5.9" x2="5.7" y2="5.9" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <line x1="7.7" y1="5.9" x2="7.7" y2="5.9" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <line x1="9.7" y1="5.9" x2="9.7" y2="5.9" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <line x1="4.5" y1="8.3" x2="9.5" y2="8.3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  );
}

function IconClaude() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true" xmlns="http://www.w3.org/2000/svg">
      <path d="M7 1.5 8.3 5.7 12.5 7 8.3 8.3 7 12.5 5.7 8.3 1.5 7 5.7 5.7Z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
    </svg>
  );
}

function IconTerminal() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true" xmlns="http://www.w3.org/2000/svg">
      <rect x="1.5" y="2.5" width="11" height="9" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
      <path d="M4 5.5 5.8 7 4 8.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
      <line x1="7.2" y1="8.7" x2="10" y2="8.7" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  );
}

function IconAgents() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true" xmlns="http://www.w3.org/2000/svg">
      <line x1="7" y1="4.2" x2="4" y2="9" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <line x1="7" y1="4.2" x2="10" y2="9" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <circle cx="7" cy="3.2" r="1.7" stroke="currentColor" strokeWidth="1.3" />
      <circle cx="3.5" cy="10.2" r="1.7" stroke="currentColor" strokeWidth="1.3" />
      <circle cx="10.5" cy="10.2" r="1.7" stroke="currentColor" strokeWidth="1.3" />
    </svg>
  );
}

function IconAbout() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true" xmlns="http://www.w3.org/2000/svg">
      <circle cx="7" cy="7" r="5" stroke="currentColor" strokeWidth="1.3" />
      <line x1="7" y1="6.4" x2="7" y2="9.8" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <line x1="7" y1="4.3" x2="7" y2="4.3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  );
}

function IconLanLink() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true" xmlns="http://www.w3.org/2000/svg">
      <rect x="1.5" y="2.2" width="5" height="3.4" rx="0.6" stroke="currentColor" strokeWidth="1.2" />
      <rect x="7.5" y="8.4" width="5" height="3.4" rx="0.6" stroke="currentColor" strokeWidth="1.2" />
      <path d="M4 5.6v1.7h6V8.4" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

// ─── Toggle switch ─────────────────────────────────────────────────────────────

interface ToggleProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  /** Inert + dimmed. For a setting the CURRENT vendor/mode ignores, so the row
   *  explains itself instead of silently doing nothing when clicked. */
  disabled?: boolean;
}

/** ui/Switch with an explicit name, so a switch outside a SettingRow (a
 *  keybinding row) is still named. Inside a row the Field label names it too. */
function Toggle({ checked, onChange, label, disabled }: ToggleProps) {
  return <Switch checked={checked} onCheckedChange={onChange} aria-label={label} disabled={disabled} />;
}

// ─── Select dropdown ──────────────────────────────────────────────────────────

function SettingSelect({
  value,
  onChange,
  options,
  label,
  disabled,
}: {
  value: string;
  onChange: (v: string) => void;
  options: { value: string; label: string }[];
  label: string;
  disabled?: boolean;
}) {
  return (
    <Select
      aria-label={label}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
      className="settings-select"
    >
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </Select>
  );
}

// ─── Number input ─────────────────────────────────────────────────────────────

function SettingNumberInput({
  value,
  onChange,
  min,
  max,
  label,
  disabled,
}: {
  value: number;
  onChange: (v: number) => void;
  min: number;
  max: number;
  label: string;
  disabled?: boolean;
}) {
  return (
    <Input
      type="number"
      aria-label={label}
      disabled={disabled}
      value={value}
      min={min}
      max={max}
      onChange={(e) => {
        const n = parseInt(e.target.value, 10);
        if (!isNaN(n) && n >= min && n <= max) onChange(n);
      }}
      className="settings-input tabular-nums text-center"
      style={{ width: 96 }}
    />
  );
}

// ─── Path text input (commit on blur/Enter so typing isn't trimmed live) ─────

function SettingPathInput({
  value,
  onCommit,
  placeholder,
  label,
}: {
  value: string;
  onCommit: (v: string) => void;
  placeholder: string;
  label: string;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => { setDraft(value); }, [value]);
  return (
    <Input
      type="text"
      aria-label={label}
      value={draft}
      placeholder={placeholder}
      spellCheck={false}
      autoCapitalize="off"
      autoCorrect="off"
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => onCommit(draft)}
      onKeyDown={(e) => { if (e.key === 'Enter') onCommit(draft); }}
      // A path is machine evidence: mono, per DESIGN.md Type.
      className="settings-input font-mono"
      style={{ width: 240 }}
    />
  );
}

// ─── Keyboard shortcut badge ──────────────────────────────────────────────────

function KbdRow({
  keys, description, disabled, onToggleDisabled, toggleTitle,
  onChangeKey, changeKeyTitle, onReset, resetLabel, note, unset,
}: {
  keys: string;
  description: string;
  /** No key bound (yet): `keys` is a placeholder, shown muted. */
  unset?: boolean;
  /** #1152 — undefined hides the toggle (rows that cannot be disabled). */
  disabled?: boolean;
  onToggleDisabled?: () => void;
  toggleTitle?: string;
  /** #1455 — makes the key badge a button that records a new combo. */
  onChangeKey?: () => void;
  changeKeyTitle?: string;
  /** Shown only while the row differs from its default. */
  onReset?: () => void;
  resetLabel?: string;
  /** Why the last change was refused, under the row. */
  note?: string;
}) {
  const badgeStyle = {
    backgroundColor: 'var(--bg-surface)',
    color: disabled ? 'var(--text-subtle)' : 'var(--accent-blue)',
    border: '1px solid var(--bg-overlay)',
    ...(disabled ? { textDecoration: 'line-through' } : {}),
  };
  return (
    <div className="settings-row settings-kbd-row" style={{ flexWrap: 'wrap' }}>
      <span
        className="settings-kbd-desc"
        style={disabled ? { textDecoration: 'line-through', opacity: 0.5 } : undefined}
      >
        {description}
      </span>
      <span className="flex items-center gap-3">
        {onReset !== undefined && (
          <UiButton variant="ghost" size="sm" onClick={onReset} aria-label={`${resetLabel ?? ''}: ${description}`}>
            {resetLabel}
          </UiButton>
        )}
        {onChangeKey !== undefined ? (
          <button
            type="button"
            className={`settings-kbd settings-kbd-hint ${FOCUS_RING}`}
            data-disabled={disabled || undefined}
            data-unset={unset || undefined}
            onClick={onChangeKey}
            title={changeKeyTitle}
            aria-label={`${description} (${keys}) — ${changeKeyTitle ?? ''}`}
          >
            {keys}
          </button>
        ) : (
          <kbd className="ui-kbd settings-kbd-hint" data-disabled={disabled || undefined}>
            {keys}
          </kbd>
        )}
        {onToggleDisabled !== undefined && (
          <Switch
            checked={!disabled}
            onCheckedChange={() => onToggleDisabled()}
            title={toggleTitle}
            // Unique per row — a list of switches all reading the same hint
            // would be indistinguishable to a screen reader.
            aria-label={`${description} (${keys})`}
          />
        )}
      </span>
      {note && (
        <p role="status" className="settings-note" style={{ flexBasis: '100%', textAlign: 'right', color: 'var(--accent-yellow)' }}>{note}</p>
      )}
    </div>
  );
}

// ─── Static config (product names — no translation needed) ───────────────────

function resolveDefaultShellPath(current: string, shells: ShellInfo[]): string {
  const existing = shells.find((shell) => shell.path === current);
  if (existing) return existing.path;

  const lower = current.toLowerCase();
  const basename = (shell: ShellInfo) => shell.path.replace(/\\/g, '/').split('/').pop()?.toLowerCase() || '';

  if (lower === 'powershell') {
    return shells.find((shell) => basename(shell) === 'powershell.exe')?.path || shells[0].path;
  }
  if (lower === 'cmd') {
    return shells.find((shell) => basename(shell) === 'cmd.exe')?.path || shells[0].path;
  }
  if (lower === 'gitbash') {
    return shells.find((shell) => shell.name === 'Git Bash')?.path || shells[0].path;
  }
  if (lower === 'wsl') {
    return shells.find((shell) => basename(shell) === 'wsl.exe')?.path || shells[0].path;
  }

  return shells[0].path;
}

const FONT_FAMILY_OPTIONS = [
  { value: 'Cascadia Code',       label: 'Cascadia Code' },
  { value: 'JetBrainsMonoHangul', label: 'JetBrainsMonoHangul' },
  { value: 'Consolas',            label: 'Consolas' },
  { value: 'Fira Code',           label: 'Fira Code' },
  { value: 'JetBrains Mono',      label: 'JetBrains Mono' },
];

// Fonts shipped inside the app via @font-face (see styles/globals.css). They
// render correctly even when not installed on the machine, so the picker must
// never tag them "not installed" — unlike a system-only font like Consolas,
// which falls back to another face when absent. Keep in sync with the
// @font-face declarations in globals.css.
const BUNDLED_FONTS = new Set([
  'Cascadia Code',
  'Cascadia Mono',
  'JetBrains Mono',
  'Fira Code',
  'JetBrainsMonoHangul',
]);

// ─── Reset section ───────────────────────────────────────────────────────────

function ResetRow() {
  const t = useT();
  // A1: workspaces는 이 콜백 안에서만 명령형으로 쓰인다(렌더에 미사용) — 구독을
  // 없애고 getState()로 읽어 불필요한 리렌더를 제거한다.
  const removeWorkspace = useStore((s) => s.removeWorkspace);
  const addWorkspace = useStore((s) => s.addWorkspace);
  const setVisible = useStore((s) => s.setSettingsPanelVisible);
  const [confirming, setConfirming] = useState(false);
  const { invoke: ipcInvoke } = useIpc();

  const handleReset = useCallback(async () => {
    const workspaces = useStore.getState().workspaces;
    // Add a fresh workspace first, so every old one passes the shared close
    // check (the operator always keeps one workspace of their own).
    addWorkspace('Workspace 1');
    // Then dispose and remove each old one, asking the close check before any
    // dispose so a refused removal never leaves a dead, empty workspace.
    for (const ws of workspaces) {
      if (workspaceCloseRefusal(useStore.getState(), ws.id)) continue;
      disposeWorkspacePtys(ws);
      removeWorkspace(ws.id);
    }

    // Save the clean session — surface IPC errors via toast (daemon may be down).
    const state = useStore.getState();
    await ipcInvoke(() => window.electronAPI.session.save({
      workspaces: state.workspaces,
      activeWorkspaceId: state.activeWorkspaceId,
    }));

    setConfirming(false);
    setVisible(false);
  }, [removeWorkspace, addWorkspace, setVisible, ipcInvoke]);

  return (
    <SettingRow id="reset" label={t('settings.resetWorkspaces')} description={t('settings.resetWorkspacesDesc')}>
      {confirming ? (
        <div className="flex items-center gap-2 shrink-0">
          <Button variant="ghost" onClick={() => setConfirming(false)}>
            {t('settings.close')}
          </Button>
          {/* The final confirm of a destructive flow: solid red. */}
          <UiButton variant="danger" size="md" onClick={handleReset}>
            {t('settings.resetButton')}
          </UiButton>
        </div>
      ) : (
        <Button variant="destructive" onClick={() => setConfirming(true)}>
          {t('settings.resetButton')}
        </Button>
      )}
    </SettingRow>
  );
}

/** Dispose every PTY a workspace owns — visible tree AND stash (#977).
 *  (traversal is the shared canonical walk; the dispose policy stays local)
 *  "Reset everything" that quietly spares stashed sessions would leave orphans
 *  behind the one action whose whole promise is a clean slate. */
function disposeWorkspacePtys(ws: Workspace) {
  for (const ptyId of getWorkspacePtyIds(ws)) window.electronAPI.pty.dispose(ptyId);
  // #1129 — remote-terminal surfaces have no ptyId; a "clean slate" that
  // leaves sessions running on a paired host is not one.
  destroyWorkspaceRemoteSessions(ws);
}

// ─── Orchestrator (deck brain) settings ──────────────────────────────────────
//
// Model picker for the Command Deck orchestrator. The value is a claude model
// alias handed to the Agent SDK ('' = the subscription's default). Applied
// between turns: main swaps the brain adapter on the next send after a change —
// the conversation itself survives via the persisted session id.


// D2 — global role→model enforcement editor. One compact row per built-in role
// (v1 binds only the 4 fixed roles; a custom-role combobox is deferred): an
// agent select, a model combobox, and a free-text extra-args field. Writing
// through setOrchestratorRoleBinding normalizes + persists; clearing every field
// unbinds the role.
//
// The agent list keeps launchers with no verified `--model` grammar
// (opencode/gemini) because an args-only binding is still enforceable for them —
// but a row that cannot do what it looks like it does says so INLINE rather than
// no-op'ing silently. Model entry is a datalist combobox, not a <select>: only
// claude's aliases are known to us, and a codex model id (`gpt-5.5`) must be
// typeable. agy takes its fan-out prompt through `-i` (applyRoleAgent) and its
// task folder is pre-trusted by main (main/agents/agyTrust). A curated, ORDERED
// picker subset, so it is a literal list rather than derived from the registry;
// `satisfies` rejects any entry that is not a registry slug.
const ROLE_BINDING_AGENTS = ROLE_PICKER_AGENTS;

// Model ids and CLI args are machine evidence, so the free-text fields are mono.
const ROLE_BINDING_FIELD_CLASS = 'settings-input font-mono';

/** The one honest thing to say about a row's current state, or none when the
 *  row does exactly what it appears to. Keeps a mis-set binding from looking
 *  bound while enforcing nothing. */
export function roleBindingHint(b: RoleBinding, customAgents?: readonly CustomAgent[]):
  | { key: string; params?: Record<string, string> }
  | undefined {
  if (b.model && !b.agent) return { key: 'settings.roleBindingHintNoAgent' };
  if (b.model && b.agent && !launcherSupportsModelFlag(b.agent) && !findCustomAgent(b.agent, customAgents)?.modelFlag) {
    return { key: 'settings.roleBindingHintNoGrammar', params: { agent: b.agent } };
  }
  // #1680 — the checkbox is only offered for an agent with a verified command,
  // so a stored `freshContext` left behind by an agent change is invisible
  // unless the row says so.
  if (b.freshContext && !freshContextGrammarFor(b.agent)) {
    return { key: 'settings.roleBindingHintFreshContextInert' };
  }
  if (b.agent && !b.model && !b.args && !b.effort && !b.skipPermissions && !b.freshContext) {
    return { key: 'settings.roleBindingHintInert' };
  }
  return undefined;
}

/**
 * A text input whose DISPLAYED text survives normalization while you type.
 *
 * Every write to a binding is normalized on the way into the store
 * (normalizeBindingField collapses whitespace runs and trims), so a plainly
 * controlled input re-rendered from the store ate the space the instant you
 * typed it: `--foo ` came back as `--foo`, and the next character landed as
 * `--foob`. A two-token args value could be pasted but never typed.
 *
 * So while the field has focus we render the RAW keystrokes. The persisted value
 * is still normalized on every keystroke — committing per keystroke rather than
 * on blur is deliberate, since it means no edit can be stranded by an unmount
 * (the panel closing, the section collapsing) with nothing to flush. Dropping
 * the draft on blur or Enter snaps the field back to the canonical spelling that
 * was actually stored, so the operator sees what wmux kept. A paste is just a
 * change event, and rides the same path.
 */
function DraftTextInput({
  value,
  onChange,
  ...rest
}: {
  value: string;
  onChange: (e: { target: { value: string } }) => void;
  'aria-label': string;
  type: string;
  placeholder?: string;
  list?: string;
  className?: string;
  style?: React.CSSProperties;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <Input
      {...rest}
      value={draft ?? value}
      onChange={(e) => {
        setDraft(e.target.value);
        onChange(e);
      }}
      onBlur={() => setDraft(null)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          setDraft(null);
          e.currentTarget.blur();
        }
      }}
    />
  );
}

export interface RoleBindingsViewProps {
  bindings: Record<string, RoleBinding>;
  /** Called with the FULL next binding for a role (the view merges the patch). */
  onChange: (role: string, next: RoleBinding) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
  /** Discovered models per agent (ModelCatalog); absent = none loaded yet. */
  catalog?: Record<string, ModelCatalogResult>;
  /** Re-run an agent's model discovery (the refresh button). */
  onRefreshModels?: (agent: string) => void;
  /** Ask before a preset that turns on skip permissions (default window.confirm). */
  confirm?: (message: string) => boolean;
  /** The operator's custom agents, offered after the registry agents. */
  customAgents?: readonly CustomAgent[];
}

/** Models to offer for an agent: the discovered list, or claude's static one. */
function modelsFor(agent: string | undefined, catalog: RoleBindingsViewProps['catalog']): CatalogModel[] {
  if (!agent) return [];
  return catalog?.[agent]?.models ?? (agent === 'claude' ? staticClaudeModels() : []);
}

/** Effort choices for a binding, per agent grammar. agy: the suffixes its
 *  catalog offers for the chosen model family (the effort IS the id suffix). */
export function effortChoicesFor(b: RoleBinding, models: readonly CatalogModel[]): string[] {
  if (b.agent === 'claude') return [...CLAUDE_EFFORT_LEVELS];
  if (b.agent === 'codex') {
    const m = models.find((x) => x.id === b.model);
    if (m?.efforts?.length) return m.efforts;
    const all = new Set(models.flatMap((x) => x.efforts ?? []));
    return all.size ? [...all] : ['low', 'medium', 'high', 'xhigh'];
  }
  if (b.agent === 'agy' && b.model && agyEffortOf(b.model)) {
    const family = agyFamilyOf(b.model);
    return models
      .filter((x) => agyFamilyOf(x.id) === family && agyEffortOf(x.id))
      .map((x) => agyEffortOf(x.id) as string);
  }
  return [];
}

/** Presentational half — the container below owns the store. Split so the view
 *  is renderable (and assertable) without a live store, matching NotificationsView. */
export function RoleBindingsView({ bindings, onChange, t, catalog, onRefreshModels, confirm, customAgents }: RoleBindingsViewProps) {
  const update = (role: string, patch: Partial<RoleBinding>) => {
    onChange(role, { ...(bindings[role] ?? {}), ...patch });
  };

  return (
    <SettingsSection id="roles" title={t('settings.roleBindings')} description={t('settings.roleBindingsDesc')} overflowVisible>
      {ORCH_ROLES.map((role) => {
        const b = bindings[role] ?? {};
        const hint = roleBindingHint(b, customAgents);
        const custom = b.agent ? findCustomAgent(b.agent, customAgents) : undefined;
        const models = modelsFor(b.agent, catalog);
        const efforts = effortChoicesFor(b, models);
        const grammar = launchGrammarFor(b.agent);
        // agy's effort is the model id suffix: show it as the selected effort.
        const effortValue =
          b.agent === 'agy' ? (b.model ? agyEffortOf(b.model) ?? '' : '') : b.effort ?? '';
        // What a bare launch of the bound agent becomes (machine evidence, mono).
        // A custom agent launches as the operator typed it.
        const preview = b.agent
          ? applyRoleBinding(custom ? customAgentLaunchLine(custom) : b.agent, b, {
            spawnedProcess: true,
            ...(custom ? { customAgents } : {}),
          }).command
          : '';
        return (
          <div key={role} className="settings-row" data-role-binding-row={role}>
            <div className="flex items-center gap-2">
              <span className="ui-field-label w-[76px] shrink-0">{role}</span>
              <Select
                aria-label={t('settings.roleBindingAgentLabel', { role })}
                value={b.agent ?? ''}
                onChange={(e) => update(role, { agent: e.target.value })}
                className="settings-role-agent"
              >
                <option value="">{t('settings.roleBindingAgentPlaceholder')}</option>
                {ROLE_BINDING_AGENTS.map((a) => (
                  <option key={a} value={a}>{a}</option>
                ))}
                {customAgents?.map((a) => (
                  <option key={customAgentStem(a)} value={customAgentStem(a)}>{a.name}</option>
                ))}
              </Select>
              {/* Discovered models (ModelCatalog); free text stays allowed. */}
              <ModelCombobox
                aria-label={t('settings.roleBindingModelLabel', { role })}
                value={b.model ?? ''}
                models={models}
                placeholder={t('settings.roleBindingModelPlaceholder')}
                onChange={(model) => update(role, { model })}
                className={ROLE_BINDING_FIELD_CLASS}
                style={{ width: 200 }}
              />
              <DraftTextInput
                aria-label={t('settings.roleBindingArgsLabel', { role })}
                type="text"
                value={b.args ?? ''}
                placeholder={t('settings.roleBindingArgsPlaceholder')}
                onChange={(e) => update(role, { args: e.target.value })}
                className={`flex-1 min-w-0 ${ROLE_BINDING_FIELD_CLASS}`}
              />
            </div>
            {b.agent && (
              <div className="flex items-center gap-3 mt-1.5 pl-[84px]" data-role-binding-options={role}>
                {efforts.length > 0 && (
                  <Select
                    aria-label={t('settings.roleBindingEffortLabel', { role })}
                    value={effortValue}
                    onChange={(e) => {
                      const next = e.target.value;
                      if (b.agent === 'agy' && b.model) {
                        update(role, { model: `${agyFamilyOf(b.model)}-${next}` });
                      } else {
                        update(role, { effort: next || undefined });
                      }
                    }}
                    className="settings-role-effort"
                  >
                    {b.agent !== 'agy' && <option value="">{t('settings.roleBindingEffortDefault')}</option>}
                    {efforts.map((e) => (
                      <option key={e} value={e}>{e}</option>
                    ))}
                  </Select>
                )}
                {grammar?.skipPermissionsFlag && (
                  <label className="flex items-center gap-1.5 text-[12px] text-[var(--text-sub)]">
                    <Checkbox
                      checked={!!b.skipPermissions}
                      onCheckedChange={(v) => update(role, { skipPermissions: v || undefined })}
                      aria-label={t('settings.roleBindingSkipPermissions')}
                    />
                    {t('settings.roleBindingSkipPermissions')}
                  </label>
                )}
                {/* #1680 — only for an agent whose fresh-context command is verified. */}
                {grammar?.freshContext && (
                  <label
                    className="flex items-center gap-1.5 text-[12px] text-[var(--text-sub)]"
                    title={t('settings.roleBindingFreshContextTooltip', { command: grammar.freshContext.command })}
                    data-role-binding-fresh-context={role}
                  >
                    <Checkbox
                      checked={!!b.freshContext}
                      onCheckedChange={(v) => update(role, { freshContext: v || undefined })}
                      aria-label={t('settings.roleBindingFreshContext')}
                    />
                    {t('settings.roleBindingFreshContext')}
                  </label>
                )}
                {onRefreshModels && b.agent !== 'claude' && !custom && (
                  <UiButton
                    variant="ghost"
                    size="sm"
                    className="ml-auto"
                    onClick={() => onRefreshModels(b.agent as string)}
                    data-role-binding-refresh={role}
                  >
                    {t('settings.roleBindingRefreshModels')}
                  </UiButton>
                )}
              </div>
            )}
            {hasRolePreset(role) && (() => {
              // Bypass is part of the preset: the label names it and a click
              // asks first, so one click cannot silently turn every launch of
              // this role (role-routed fan-out included) to skip permissions.
              const skips = rolePresetSkipsPermissions(role, bindings[role]);
              const applied = rolePresetApplied(role, bindings);
              const tier = ROLE_PRESET_SPECS[role].tier;
              return (
                <div className="mt-1.5 pl-[84px]" data-role-binding-preset={role}>
                  <UiButton
                    variant="secondary"
                    size="sm"
                    disabled={applied}
                    title={skips
                      ? t('settings.rolePresetTooltip', { tier, role })
                      : t('settings.rolePresetTooltipNoSkip', { tier })}
                    data-role-preset-bypass={skips ? 'true' : undefined}
                    onClick={() => {
                      if (skips) {
                        const ask = confirm ?? ((m: string) => window.confirm(m));
                        if (!ask(t('settings.rolePresetConfirmBypass', { role }))) return;
                      }
                      onChange(role, applyRolePreset(role, bindings[role]));
                    }}
                  >
                    {applied
                      ? t('settings.rolePresetApplied', { role })
                      : skips
                        ? t('settings.rolePresetApplyBypass', { role })
                        : t('settings.rolePresetApply', { role })}
                  </UiButton>
                </div>
              );
            })()}
            {preview && (
              <p
                className="ui-code m-0 mt-1 pl-[84px] text-[11px] text-[var(--text-sub)]"
                data-role-binding-preview={role}
              >
                {preview}
              </p>
            )}
            {hint && (
              <p
                className="ui-field-description m-0 mt-1 pl-[84px]"
                data-role-binding-hint={role}
              >
                {t(hint.key, hint.params)}
              </p>
            )}
            {/* Owner decision C: wmux cannot mitigate it, so say it where agy is picked. */}
            {b.agent === 'agy' && (
              <p
                className="ui-field-description m-0 mt-1 pl-[84px] text-[var(--accent-red)]"
                data-role-binding-agy-warning={role}
              >
                {t('fanout.agyReadsIgnoredFiles')}
              </p>
            )}
          </div>
        );
      })}
    </SettingsSection>
  );
}

function RoleBindingEditor() {
  const t = useT();
  const bindings = useStore((s) => s.orchestratorRoleBindings);
  const setBinding = useStore((s) => s.setOrchestratorRoleBinding);
  const customAgents = useStore((s) => s.customAgents);
  const [catalog, setCatalog] = useState<Record<string, ModelCatalogResult>>({});
  const load = useCallback((agent: string, refresh = false) => {
    window.electronAPI.agentModels
      ?.list(agent, refresh)
      .then((r) => setCatalog((c) => ({ ...c, [agent]: r })))
      .catch(() => undefined); // free text still works without a list
  }, []);
  // Discover only for the agents a role actually uses.
  const agentsKey = [...new Set(Object.values(bindings).map((b) => b.agent).filter((a): a is string => !!a))]
    .sort()
    .join(',');
  useEffect(() => {
    for (const a of agentsKey.split(',')) {
      if ((CATALOG_AGENTS as readonly string[]).includes(a)) load(a);
    }
  }, [agentsKey, load]);
  return (
    <RoleBindingsView
      bindings={bindings}
      onChange={setBinding}
      t={t}
      catalog={catalog}
      onRefreshModels={(a) => load(a, true)}
      customAgents={customAgents}
    />
  );
}

// ─── MCP integration status ──────────────────────────────────────────────────

/** Mirror of McpStatusPayload in main/ipc/handlers/mcp.handler.ts. */
interface McpServerState {
  registered: boolean;
  path: string | null;
}
interface McpTargetStatusPayload {
  id: string;
  displayName: string;
  format: 'json' | 'toml';
  configPath: string;
  configExists: boolean;
  configModified: string | null;
  verified: boolean;
  wmux: McpServerState;
}
interface McpStatusPayload {
  targets: McpTargetStatusPayload[];
}



// ─── LanLink control plane (PR-3) ───────────────────────────────────────────────
//
// Daemon-backed Settings section: an OFF-by-default enable toggle + a NIC picker.
// The daemon is the source of truth — `lanlink.status` is read on mount, and the
// toggle/picker write through `lanlink.configure`, updating from the response.
// Network-0: nothing here opens a port; PR-4's listener subscribes to the daemon's
// config-changed signal. The section hides itself when the control-plane RPC is
// unavailable (local mode / no daemon).

/** Sentinel select value meaning "no NIC selected". */
export const LANLINK_NIC_NONE = '';

/** Stable select-value key for a NIC identity (US separator can't appear in a name/MAC). */
function nicKey(nic: LanLinkNic): string {
  return `${nic.name}\x1f${nic.mac}`;
}

export interface NicOption {
  value: string;
  label: string;
  nic: LanLinkNic | null;
}

/**
 * Build the NIC dropdown options from the live NIC list plus the currently
 * persisted selection. Pure (testable): always leads with a "none" option, lists
 * each live NIC, and — crucially — keeps a persisted-but-currently-absent NIC
 * visible as a labelled stale option so a momentarily-unplugged NIC doesn't
 * silently vanish from the user's selection.
 */
export function nicOptions(
  nics: NicInfo[],
  selectedNic: LanLinkNic | null,
  t: (key: string) => string,
): NicOption[] {
  const opts: NicOption[] = [{ value: LANLINK_NIC_NONE, label: t('settings.lanlinkNicNone'), nic: null }];
  const seen = new Set<string>();
  for (const n of nics) {
    const value = nicKey(n);
    seen.add(value);
    const addrs = n.addresses.length > 0 ? ` (${n.addresses.join(', ')})` : '';
    opts.push({ value, label: `${n.name}${addrs}`, nic: { name: n.name, mac: n.mac } });
  }
  if (selectedNic) {
    const value = nicKey(selectedNic);
    if (!seen.has(value)) {
      opts.push({
        value,
        label: `${selectedNic.name} — ${t('settings.lanlinkNicUnavailable')}`,
        nic: { name: selectedNic.name, mac: selectedNic.mac },
      });
    }
  }
  return opts;
}

export interface LanLinkViewProps {
  enabled: boolean;
  onToggleEnabled: (v: boolean) => void;
  options: NicOption[];
  selectedValue: string;
  onChangeNic: (value: string) => void;
  busy: boolean;
  /** Why LanLink is on but not listening; null while it listens, is off, or has no NIC. */
  stopReason: LanLinkStopReason | null;
  /** Windows: LanLink is gated on the network category. macOS/Linux have none. */
  hasNetworkCategory: boolean;
  /** A failed bind explained (who holds the port, Use port N), in place of the listen-failed line. */
  listenNotice?: ReactNode;
  /** The firewall check of the open listener. */
  firewallNotice?: ReactNode;
  t: (key: string) => string;
}

/**
 * Pure presentational view (node-env testable via renderToStaticMarkup). Holds no
 * IPC/store wiring — the container passes derived props and setter callbacks.
 */
export function LanLinkView({
  enabled,
  onToggleEnabled,
  options,
  selectedValue,
  onChangeNic,
  busy,
  stopReason,
  hasNetworkCategory,
  listenNotice,
  firewallNotice,
  t,
}: LanLinkViewProps) {
  return (
    <SettingsSection title={t('settings.lanlink')} data-testid="lanlink-section">
      <SettingRow id="lanenable" label={t('settings.lanlinkEnable')} description={t('settings.lanlinkEnableDesc')}>
        <Toggle checked={enabled} onChange={onToggleEnabled} label={t('settings.lanlinkEnable')} />
      </SettingRow>
      <SettingRow id="lannic" label={t('settings.lanlinkNic')} description={t('settings.lanlinkNicDesc')}>
        <SettingSelect
          value={selectedValue}
          onChange={onChangeNic}
          options={options.map((o) => ({ value: o.value, label: o.label }))}
          label={t('settings.lanlinkNic')}
        />
      </SettingRow>
      {enabled && stopReason && (stopReason !== 'listen-failed' || !listenNotice) && (
        <SettingNote tone="warning" role="status" data-testid="lanlink-stop-reason">
          {t(lanLinkStopReasonKey(stopReason))}
        </SettingNote>
      )}
      {enabled && stopReason === 'listen-failed' && listenNotice}
      {enabled && !stopReason && firewallNotice}
      <SettingNote data-testid="lanlink-warning">
        {t(hasNetworkCategory ? 'settings.lanlinkWarning' : 'settings.lanlinkWarningNoCategory')}
      </SettingNote>
      {busy && (
        <SettingNote>{t('settings.lanlinkApplying')}</SettingNote>
      )}
    </SettingsSection>
  );
}

function LanLinkSection() {
  const t = useT();
  const [status, setStatus] = useState<LanLinkStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);
  // NOT_FOUND / DAEMON_DISCONNECTED are expected in local mode (no daemon control
  // pipe) — silence those toasts and just hide the section.
  const { invoke: ipcInvoke } = useIpc({ silent: ['NOT_FOUND', 'UNKNOWN', 'DAEMON_DISCONNECTED'] });

  // Lazily access the API so the component is safe where preload hasn't exposed it.
  const lanlinkApi = (
    window.electronAPI as unknown as {
      lanlink?: {
        status: () => Promise<LanLinkStatus>;
        configure: (p: { enabled?: boolean; nic?: LanLinkNic | null; port?: number }) => Promise<LanLinkStatus>;
        onStatusChanged?: (cb: () => void) => () => void;
      };
    }
  ).lanlink;

  const refresh = useCallback(async () => {
    if (!lanlinkApi?.status) {
      setUnavailable(true);
      setLoading(false);
      return;
    }
    // finally so a thrown probe never leaves the section stuck on "loading"
    // (useIpc.invoke is non-throwing today, but the guard is cheap insurance).
    try {
      const result = await ipcInvoke(() => lanlinkApi.status());
      if (result.ok) {
        setStatus(result.data);
        setUnavailable(false); // recover if a prior probe failed (daemon reconnected)
      } else {
        setUnavailable(true);
      }
    } finally {
      setLoading(false);
    }
  }, [ipcInvoke, lanlinkApi]);

  useEffect(() => {
    void refresh();
    // Re-probe when the daemon (re)connects — opening Settings mid-reconnect, or a
    // disconnect after the section loaded, would otherwise leave the tab blank/stale
    // until the user remounts it (codex PR-3 P3).
    const daemonApi = (
      window.electronAPI as unknown as { daemon?: { onConnected?: (cb: () => void) => () => void } }
    ).daemon;
    const off = daemonApi?.onConnected?.(() => void refresh());
    // The daemon finished deciding (listening, or why not): re-read.
    const offStatus = lanlinkApi?.onStatusChanged?.(() => void refresh());
    return () => { off?.(); offStatus?.(); };
  }, [refresh, lanlinkApi]);

  const apply = useCallback(
    async (patch: { enabled?: boolean; nic?: LanLinkNic | null; port?: number }) => {
      if (!lanlinkApi?.configure) return;
      setBusy(true);
      try {
        const result = await ipcInvoke(() => lanlinkApi.configure(patch));
        if (result.ok) setStatus(result.data);
      } finally {
        setBusy(false);
      }
    },
    [ipcInvoke, lanlinkApi],
  );

  // The listener's firewall, checked when it opens or moves (never on a poll),
  // and a failed bind explained once per distinct failure.
  const firewall = useFirewall('lanlink', {
    enabled: status?.listening === true,
    checkKey: `${status?.effectivePort ?? ''}:${status?.nic?.mac ?? ''}`,
  });
  const failed = status?.enabled && status.stopReason === 'listen-failed' && status.listenErrorCode ? status.listenErrorCode : null;
  const problem = useListenProblem('lanlink', failed ? `${failed}:${status?.effectivePort ?? ''}` : null);

  // Local mode / daemon unreachable: the tab is always listed, so render an
  // explanatory placeholder rather than a blank pane. The on-mount probe +
  // daemon:onConnected re-probe above recover this automatically once a daemon
  // connects; in persistent local-only mode (respawn budget exhausted) this
  // message is the section's resting state instead of an empty panel.
  if (unavailable) {
    return (
      <SettingsSection title={t('settings.lanlink')}>
        <SettingNote>{t('settings.lanlinkUnavailable')}</SettingNote>
      </SettingsSection>
    );
  }
  if (loading || !status) {
    return (
      <SettingsSection title={t('settings.lanlink')}>
        <SettingNote>{t('settings.lanlinkLoading')}</SettingNote>
      </SettingsSection>
    );
  }

  const options = nicOptions(status.nics, status.nic, t);
  const selectedValue = status.nic ? nicKey(status.nic) : LANLINK_NIC_NONE;

  return (
    <LanLinkView
      enabled={status.enabled}
      onToggleEnabled={(v) => void apply({ enabled: v })}
      options={options}
      selectedValue={selectedValue}
      onChangeNic={(value) => {
        const picked = options.find((o) => o.value === value);
        void apply({ nic: picked?.nic ?? null });
      }}
      busy={busy}
      stopReason={status.stopReason}
      hasNetworkCategory={window.electronAPI?.platform === 'win32'}
      listenNotice={failed ? (
        <ListenProblemView
          report={problem}
          fallback={t(lanLinkStopReasonKey('listen-failed'))}
          onUsePort={(port) => void apply({ port })}
          busy={busy}
          repair={false}
          primary={false}
          listener="lanlink"
          t={t}
        />
      ) : undefined}
      firewallNotice={<FirewallNoticeView c={firewall} listener="lanlink" primary={false} t={t} />}
      t={t}
    />
  );
}

// ─── LAN › Connections ───────────────────────────────────────────────────────
//
// Pairing, the paired PCs and what each may see live on the Remote page
// (2026-10-22). Settings › LAN keeps the listener switches above and this one
// way there; `lanpair` (search) lands on it.

function LanConnectionsLink() {
  const t = useT();
  return (
    <SettingsSection id="lanpair" title={t('settings.lanlinkConnections')} data-testid="lanlink-connections-link">
      <SettingRow label={t('settings.lanlinkConnectionsManage')} description={t('settings.lanlinkConnectionsDesc')}>
        <UiButton variant="secondary" size="md" onClick={() => useStore.getState().setAppRoute('remote')} data-testid="lanlink-open-remote">
          {t('settings.lanlinkConnectionsOpen')}
        </UiButton>
      </SettingRow>
    </SettingsSection>
  );
}

// ─── Update status widget ─────────────────────────────────────────────────────

type UpdateState = 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'not-available' | 'error';

function UpdateStatus() {
  const t = useT();
  const [state, setState] = useState<UpdateState>('idle');
  const [releaseName, setReleaseName] = useState<string>('');
  // The subscription effect runs once, so its closure would hold the mount-time
  // releaseName forever. The comparison that decides whether an `available`
  // event is the release we already staged has to read the live value.
  const releaseNameRef = useRef<string>('');
  useEffect(() => { releaseNameRef.current = releaseName; }, [releaseName]);
  const [errorMsg, setErrorMsg] = useState<string>('');
  const [percent, setPercent] = useState<number | null>(null);
  // In-app updates are off for this instance (it runs with a data suffix).
  const [instanceDisabled, setInstanceDisabled] = useState(false);
  // The published release whose installer failed verification; main does not
  // download it again until the release changes, and this line says so.
  const [verifyFailedVersion, setVerifyFailedVersion] = useState<string | null>(null);
  // Live updater events seen so far, to order the mount-time getNotice reply
  // against them.
  const liveUpdaterEvents = useRef(0);
  // Updater-not-configured in dev is expected; don't spam toasts for UNKNOWN.
  const { invoke: ipcInvoke } = useIpc({ silent: ['UNKNOWN'] });

  useEffect(() => {
    const removeAvailable = window.electronAPI.updater.onUpdateAvailable((data) => {
      liveUpdaterEvents.current++;
      // Another release, or this one verified after all: the failure line no
      // longer describes what is on offer.
      setVerifyFailedVersion((prev) => verifyFailedAfterAvailable(prev, data));
      if (data.status === 'downloaded') {
        setState('downloaded');
        if (data.releaseName) setReleaseName(data.releaseName);
      } else {
        // NOT an unconditional demotion. Every background poll re-announces
        // `available` for a release it already downloaded, and downloadUpdate
        // returns early once a staged path is held — so no second `downloaded`
        // ever follows to undo this. Demoting turned the Install button back
        // into "Check for updates" within the poll interval and left it that
        // way, on the exact state this panel was just taught to read on mount.
        //
        // Held only while it is the SAME release, though. A superseding
        // release unlinks the staged artifact and announces the new version
        // before re-downloading it; holding `downloaded` through that would
        // offer an Install button for a file main just deleted. The version
        // is what distinguishes "we already have this one" from "this is a
        // different one" — so track it either way.
        const next = data.releaseName;
        setState((prev) => (prev === 'downloaded' && (!next || next === releaseNameRef.current)
          ? prev
          : 'available'));
        if (next) setReleaseName(next);
      }
    });
    const removeProgress = window.electronAPI.updater.onUpdateProgress((data) => {
      liveUpdaterEvents.current++;
      setState('downloading');
      setPercent(typeof data.percent === 'number' ? data.percent : null);
    });
    const removeNotAvailable = window.electronAPI.updater.onUpdateNotAvailable(() => {
      liveUpdaterEvents.current++;
      setState('not-available');
      setVerifyFailedVersion(null);
    });
    const removeError = window.electronAPI.updater.onUpdateError((data) => {
      liveUpdaterEvents.current++;
      // Said by its own line below, not as a generic failure with main's text.
      if (data.code === 'verify-failed') {
        setState('idle');
        setVerifyFailedVersion(data.releaseName ? verifyFailedDisplayVersion(data.releaseName) : null);
        return;
      }
      setState('error');
      setErrorMsg(data.message || '');
    });
    return () => { removeAvailable(); removeProgress(); removeNotAvailable(); removeError(); };
  }, []);

  // #897 — ask what is already true, instead of only listening for what happens
  // next. Subscribing alone means this panel knows nothing on mount: a
  // background poll that downloaded an update BEFORE Settings was opened fired
  // its one event into a component that did not exist yet, so the panel showed
  // a bare version number and a "check for updates" button while a verified
  // installer sat on disk. That is the same push-only mistake as #866's refused
  // notice and the missing ready-toast — third time in this subsystem, so the
  // read is a pull.
  useEffect(() => {
    const read = window.electronAPI?.updater?.getPendingInstall;
    if (!read) return; // stale preload / tests
    let cancelled = false;
    void read()
      .then((pending) => {
        if (cancelled || !pending) return;
        // Only fills an unknown state — a live event that arrived first is
        // fresher than this snapshot and must not be stomped.
        setState((prev) => (prev === 'idle' ? 'downloaded' : prev));
        setReleaseName((prev) => prev || pending.version);
      })
      .catch(() => { /* the widget still works from live events */ });
    return () => { cancelled = true; };
  }, []);

  // Whether the running panes can stay up through the install. Until it is
  // known the row warns.
  const [keepsPanes, setKeepsPanes] = useState(false);
  useEffect(() => {
    if (state !== 'downloaded') return;
    let ask = 0;
    const refresh = () => {
      const request = ++ask;
      setKeepsPanes(false);
      void window.electronAPI.updater.keepsPanes?.()
        .then((keeps) => { if (request === ask) setKeepsPanes(keeps); })
        .catch(() => { /* the row keeps its warning */ });
    };
    refresh();
    // The answer is about the daemon connected right now.
    const offs = [window.electronAPI.daemon?.onConnected?.(refresh), window.electronAPI.daemon?.onDisconnected?.(refresh)];
    return () => { ask++; for (const off of offs) off?.(); };
  }, [state]);

  // Same pull, for what no event may have reached this panel with.
  useEffect(() => {
    const read = window.electronAPI?.updater?.getNotice;
    if (!read) return; // stale preload / tests
    let cancelled = false;
    // A live event that lands while this is in flight is fresher than the
    // reply (verifyFailedAfterNotice).
    const requestedAt = liveUpdaterEvents.current;
    void read()
      .then((notice) => {
        if (cancelled) return;
        setInstanceDisabled(notice.instanceDisabled);
        setVerifyFailedVersion((prev) => verifyFailedAfterNotice(
          prev, notice.verifyFailedVersion, requestedAt, liveUpdaterEvents.current,
        ));
      })
      .catch(() => { /* the widget still works from live events */ });
    return () => { cancelled = true; };
  }, []);

  const handleCheck = async () => {
    setState('checking');
    const result = await ipcInvoke(() => window.electronAPI.updater.checkForUpdates());
    if (!result.ok) { setState('error'); return; }
    // On an unsupported platform (or in dev) the handler answers 'not-available'
    // directly and no UPDATE_NOT_AVAILABLE event ever follows — without this the
    // widget would sit in 'checking' forever.
    const status = (result.data as { status?: string } | undefined)?.status;
    if (status === 'not-available') {
      setState('not-available');
    } else if (status === 'disabled') {
      // Nothing was checked: this instance does not update itself.
      setState('idle');
      setInstanceDisabled(true);
    }
  };

  const handleInstall = () => {
    window.electronAPI.updater.installUpdate().catch(() => { /* best-effort — updater surfaces its own errors */ });
  };

  const statusText = (() => {
    switch (state) {
      case 'checking': return t('settings.checkUpdate') + '...';
      case 'downloading': return percent === null
        ? t('settings.checkUpdate') + '…'
        : `${t('settings.checkUpdate')}… ${percent}%`;
      case 'available': return t('settings.updateAvailable');
      // No `(releaseName)` suffix here: the Latest line above already prints
      // the version, and appending it produced "Latest 3.43.0 — Update ready
      // (3.43.0)". The suffix only ever existed for the case where there is no
      // Latest line to print, which the `!releaseName && statusText` branch
      // below already covers.
      case 'downloaded': return t('settings.updateReady');
      case 'not-available': return t('settings.upToDate');
      case 'error': return t('settings.updateFailed');
      default: return '';
    }
  })();

  const statusColor = (() => {
    switch (state) {
      case 'available':
      case 'downloading':
      case 'downloaded': return 'var(--accent-green)';
      case 'error': return 'var(--accent-red)';
      default: return 'var(--text-sub)';
    }
  })();

  return (
    <div data-setting-id="checkupdate" className="settings-row scroll-mt-4">
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0 flex flex-col gap-0.5">
          <span className="ui-field-label">{t('settings.wmuxUpdates')}</span>
          {/* Current and latest on their own lines. The old copy put the running
              version and a status word on one line and never named the version
              you would be moving TO, so "update ready" could not be reconciled
              against anything — #897's reporters were comparing exactly those two
              numbers by hand (winget list vs the app). */}
          <span className="ui-field-description">
            {t('settings.currentVersion')} v{__APP_VERSION__}
          </span>
          {releaseName && (
            <span className="ui-field-description" style={{ color: statusColor }}>
              {t('settings.latestVersion')} {releaseName}
              {statusText ? ` — ${statusText}` : ''}
            </span>
          )}
          {!releaseName && statusText && (
            <span className="ui-field-description" style={{ color: statusColor }}>{statusText}</span>
          )}
          {state === 'error' && errorMsg && (
            <span className="ui-field-description font-mono">{errorMsg}</span>
          )}
          {instanceDisabled && (
            <span className="ui-field-description" data-update-instance-disabled>
              {t('settings.updatesOffForInstance')}
            </span>
          )}
          {verifyFailedVersion && !instanceDisabled && (
            <span
              className="ui-field-description"
              style={{ color: 'var(--accent-yellow)' }}
              data-update-verify-failed
            >
              {t('settings.updateVerifyFailed', { version: verifyFailedVersion })}
            </span>
          )}
          {/* #866: the Windows install has to run against a dead tree, so a
              daemon that runs from it goes down with the app and live panes do
              not survive it. One with its own copy of the app stays up.
              Said before the button is pressed, not after — the old copy
              promised the opposite ("sessions persist in the daemon"). */}
          {state === 'downloaded' && (
            <span className="ui-field-description">
              {keepsPanes ? t('settings.updateKeepsPanes') : t('settings.updateEndsSessions')}
            </span>
          )}
          {state === 'downloading' && (
            <div className="mt-1.5 h-1 w-40 rounded-full overflow-hidden" style={{ backgroundColor: 'var(--surface-fill-hover)' }}>
              <div
                className="h-full rounded-full transition-all"
                style={{
                  width: percent === null ? '100%' : `${percent}%`,
                  backgroundColor: 'var(--text-sub)',
                  opacity: percent === null ? 0.4 : 1,
                }}
              />
            </div>
          )}
        </div>
        <div className="flex gap-2 shrink-0">
          {/* "Check" stays visible while an install is staged. It used to be
              replaced by "Install now", so once one update was downloaded there
              was no way to ask for a newer one — a staged 3.49.2 hid the 3.49.3
              published minutes later until the 30-minute poll got around to it.
              A check always offers the latest, so re-checking over a staged
              install is safe. */}
          <Button
            variant="secondary"
            onClick={handleCheck}
            disabled={state === 'checking' || state === 'downloading' || instanceDisabled}
            data-settings-check-update
          >
            {t('settings.checkUpdate')}
          </Button>
          {/* A staged, verified installer is what unblocks the user on this
              tab, so it is the tab's one primary. */}
          {state === 'downloaded' && (
            <Button onClick={handleInstall} variant="primary">
              {/* An action, not a status. This said "Update ready", which is what
                  the line above already reports — a button labelled with a state
                  does not tell you what pressing it does. */}
              {t('update.installNow')}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

// ─── Tab content components ───────────────────────────────────────────────────

// Windows "start on login" toggle (issue #460). The per-user Run registry key
// is the source of truth — read on mount, flipped optimistically with echo
// reconciliation (mirrors OrchestratorSection's auto-wake). Rendered on win32
// (Run key) + darwin(로그인 항목); the backing IPC is a no-op elsewhere.
function StartupRow() {
  const t = useT();
  const [enabled, setEnabled] = useState(true);
  useEffect(() => {
    let cancelled = false;
    window.electronAPI.autostart
      ?.get()
      .then((r) => { if (!cancelled) setEnabled(r.enabled); })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, []);
  const onChange = (next: boolean) => {
    setEnabled(next); // optimistic
    window.electronAPI.autostart
      ?.set(next)
      .then((r) => setEnabled(r.enabled)) // reconcile with the real registry state
      .catch(() => setEnabled(!next));
  };
  return (
    <SettingRow id="startup" label={t('settings.startOnLogin')} description={t('settings.startOnLoginDesc')}>
      <Toggle checked={enabled} onChange={onChange} label={t('settings.startOnLogin')} />
    </SettingRow>
  );
}

// Keep the computer awake (main/power/sleepPrevention.ts): off, while any
// local agent is working (Fleet's Running), or always. The store holds the
// choice; utils/sleepPreventionBridge.ts tells main.
function SleepPreventionRow() {
  const t = useT();
  const mode = useStore((s) => s.sleepPreventionMode);
  const setMode = useStore((s) => s.setSleepPreventionMode);
  return (
    <SettingRow id="sleepprevention" label={t('settings.sleepPrevention')} description={t('settings.sleepPreventionDesc')}>
      <SegmentedControl
        value={mode}
        onValueChange={setMode}
        ariaLabel={t('settings.sleepPrevention')}
        options={[
          { value: 'off', label: t('settings.sleepPreventionOff') },
          { value: 'working', label: t('settings.sleepPreventionWorking') },
          { value: 'always', label: t('settings.sleepPreventionAlways') },
        ]}
        data-testid="sleep-prevention-mode"
      />
    </SettingRow>
  );
}

function TabGeneral() {
  const t = useT();
  const locale = useStore((s) => s.locale);
  const setLocale = useStore((s) => s.setLocale);
  const autoUpdateEnabled = useStore((s) => s.autoUpdateEnabled);
  const storeSetAutoUpdate = useStore((s) => s.setAutoUpdateEnabled);
  const setAutoUpdateEnabled = (enabled: boolean) => {
    storeSetAutoUpdate(enabled);
    window.electronAPI.settings.setAutoUpdateEnabled(enabled);
  };
  const secretGuardEnabled = useStore((s) => s.secretGuardEnabled);
  const storeSetSecretGuard = useStore((s) => s.setSecretGuardEnabled);
  const setSecretGuardEnabled = (enabled: boolean) => {
    storeSetSecretGuard(enabled);
    window.electronAPI.settings.setSecretGuardEnabled(enabled);
  };
  const prStatusEnabled = useStore((s) => s.prStatusEnabled);
  const storeSetPrStatus = useStore((s) => s.setPrStatusEnabled);
  const setPrStatusEnabled = (enabled: boolean) => {
    storeSetPrStatus(enabled);
    window.electronAPI.settings.setPrStatusEnabled(enabled);
  };
  const prFixCycleCap = useStore((s) => s.prFixCycleCap);
  const storeSetPrFixCycleCap = useStore((s) => s.setPrFixCycleCap);
  const setPrFixCycleCap = (cap: number) => {
    storeSetPrFixCycleCap(cap);
    window.electronAPI.settings.setPrFixCycleCap(cap);
  };
  const reviewNudgeHoldMinutes = useStore((s) => s.reviewNudgeHoldMinutes);
  const storeSetReviewNudgeHold = useStore((s) => s.setReviewNudgeHoldMinutes);
  const setReviewNudgeHoldMinutes = (minutes: number) => {
    storeSetReviewNudgeHold(minutes);
    window.electronAPI.settings.setReviewNudgeHoldMinutes(minutes);
  };
  const spellcheckEnabled = useStore((s) => s.spellcheckEnabled);
  const storeSetSpellcheck = useStore((s) => s.setSpellcheckEnabled);
  const setSpellcheckEnabled = (enabled: boolean) => {
    storeSetSpellcheck(enabled);
    window.electronAPI.settings.setSpellcheckEnabled(enabled);
  };
  const siblingCollisionWatch = useStore((s) => s.siblingCollisionWatch);
  const setSiblingCollisionWatch = useStore((s) => s.setSiblingCollisionWatch);
  const siblingCollisionIntervalMin = useStore((s) => s.siblingCollisionIntervalMin);
  const setSiblingCollisionIntervalMin = useStore((s) => s.setSiblingCollisionIntervalMin);

  return (
    <div className="settings-page">
      <SettingsSection title={t('settings.sectionLanguageUpdates')}>
        {/* Language — native names in one Select; no flags (DESIGN.md: no
            emoji in chrome, and a flag is not a language). */}
        <SettingRow id="language" label={t('settings.language')}>
          <SettingSelect
            label={t('settings.language')}
            value={locale}
            onChange={(v) => setLocale(v as Locale)}
            options={LOCALE_OPTIONS.map(({ value, label }) => ({ value, label }))}
          />
        </SettingRow>
        <SettingRow id="autoupdate" label={t('settings.autoUpdate')} description={t('settings.autoUpdateDesc')}>
          <Toggle
            checked={autoUpdateEnabled}
            onChange={setAutoUpdateEnabled}
            label={t('settings.autoUpdate')}
          />
        </SettingRow>
        <UpdateStatus />
        <KeptDaemonRow />
        <SettingRow id="spellcheck" label={t('settings.spellcheck')} description={t('settings.spellcheckDesc')}>
          <Toggle checked={spellcheckEnabled} onChange={setSpellcheckEnabled} label={t('settings.spellcheck')} />
        </SettingRow>
      </SettingsSection>

      <SettingsSection title={t('settings.sectionStartupPower')}>
        {/* Startup — win32(레지스트리 Run 키) + darwin(로그인 항목). 그 외 숨김. */}
        {(window.electronAPI.platform === 'win32' || window.electronAPI.platform === 'darwin') && (
          <StartupRow />
        )}
        <SleepPreventionRow />
      </SettingsSection>

      {/* Git: commit / push / PR from the Git page, task adopt and Moa delivery. */}
      <SettingsSection title={t('settings.sectionGitSafety')}>
        <SettingRow id="secretguard" label={t('settings.secretGuard')} description={t('settings.secretGuardDesc')}>
          <Toggle checked={secretGuardEnabled} onChange={setSecretGuardEnabled} label={t('settings.secretGuard')} />
        </SettingRow>
        <SecretHookSetting />
        <CredentialEnvSetting />
        <SettingRow id="prstatus" label={t('settings.prStatus')} description={t('settings.prStatusDesc')}>
          <Toggle checked={prStatusEnabled} onChange={setPrStatusEnabled} label={t('settings.prStatus')} />
        </SettingRow>
        <SettingRow id="prfixcyclecap" label={t('settings.prFixCycleCap')} description={t('settings.prFixCycleCapDesc')}>
          <SettingNumberInput
            label={t('settings.prFixCycleCap')}
            value={prFixCycleCap}
            onChange={setPrFixCycleCap}
            min={PR_FIX_CYCLE_CAP_MIN}
            max={PR_FIX_CYCLE_CAP_MAX}
            disabled={!prStatusEnabled}
          />
        </SettingRow>
        <SettingRow id="reviewnudgehold" label={t('settings.reviewNudgeHold')} description={t('settings.reviewNudgeHoldDesc')}>
          <SettingNumberInput
            label={t('settings.reviewNudgeHold')}
            value={reviewNudgeHoldMinutes}
            onChange={setReviewNudgeHoldMinutes}
            min={REVIEW_NUDGE_HOLD_MINUTES_MIN}
            max={REVIEW_NUDGE_HOLD_MINUTES_MAX}
            disabled={!prStatusEnabled}
          />
        </SettingRow>
        <SettingRow id="siblingcollision" label={t('settings.siblingCollision')} description={t('settings.siblingCollisionDesc')}>
          <Toggle checked={siblingCollisionWatch} onChange={setSiblingCollisionWatch} label={t('settings.siblingCollision')} />
        </SettingRow>
        <SettingRow id="siblingcollisioninterval" label={t('settings.siblingCollisionInterval')} description={t('settings.siblingCollisionIntervalDesc')}>
          <SettingSelect
            label={t('settings.siblingCollisionInterval')}
            value={String(siblingCollisionIntervalMin)}
            disabled={!siblingCollisionWatch}
            onChange={(v) => setSiblingCollisionIntervalMin(Number(v))}
            options={SIBLING_COLLISION_INTERVAL_CHOICES_MIN.map((m) => ({ value: String(m), label: t('settings.siblingCollisionEvery', { minutes: m }) }))}
          />
        </SettingRow>
      </SettingsSection>

      <SettingsSection title={t('settings.sectionSetupReset')}>
        <SettingRow id="tutorial" label={t('settings.restartTutorial')} description={t('settings.restartTutorialDesc')}>
          <Button
            variant="secondary"
            onClick={() => {
              useStore.getState().startOnboarding();
              useStore.getState().setSettingsPanelVisible(false);
            }}
          >
            {t('settings.restartTutorial')}
          </Button>
        </SettingRow>
        {/* First-run setup — the wizard and cheat sheet re-entry points. */}
        <TabFirstRunSetup />
        <ResetRow />
      </SettingsSection>
    </div>
  );
}

// ─── Terminal tab — shell, cwd, scrollback, pane behavior ────────────────────
// #1196 — the three image-paste routes, in escalating explicitness.
const IMAGE_PASTE_MODE_LABELS: ReadonlyArray<{ mode: ImagePasteMode; labelKey: string }> = [
  { mode: 'auto', labelKey: 'settings.imagePasteAuto' },
  { mode: 'native', labelKey: 'settings.imagePasteNative' },
  { mode: 'path', labelKey: 'settings.imagePastePath' },
];

/** Exported for tests — the same seam ChromePresetActionsView uses. */
export function ImagePasteModeView({
  value,
  onChange,
  t,
}: {
  value: ImagePasteMode;
  onChange: (mode: ImagePasteMode) => void;
  t: (key: string) => string;
}) {
  return (
    <SegmentedControl
      value={value}
      onValueChange={onChange}
      options={IMAGE_PASTE_MODE_LABELS.map(({ mode, labelKey }) => ({ value: mode, label: t(labelKey) }))}
      data-testid="image-paste-mode"
    />
  );
}

/** "Keep background processes when a pane closes": saved by main in
 *  pane-close.json and held by the daemon, which every close reads. */
export function PaneCloseSetting() {
  const t = useT();
  const [keep, setKeep] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    // A missing or empty answer (an older preload) reads as the default.
    Promise.resolve().then(() => window.electronAPI.settings.getPaneClose()).then(
      (s) => { if (live.current) setKeep(s?.keepBackgroundProcesses === true); },
      () => { if (live.current) setFailed(true); },
    );
    return () => { live.current = false; };
  }, []);
  const change = (on: boolean) => {
    setBusy(true);
    setFailed(false);
    Promise.resolve().then(() => window.electronAPI.settings.setPaneClose({ keepBackgroundProcesses: on })).then(
      (s) => { if (live.current) setKeep(s?.keepBackgroundProcesses === true); },
      () => { if (live.current) setFailed(true); },
    ).finally(() => { if (live.current) setBusy(false); });
  };
  return (
    <>
      <SettingRow id="pane-close-keep" label={t('settings.paneCloseKeep')} description={t(window.electronAPI?.platform === 'win32' ? 'settings.paneCloseKeepDesc.win32' : 'settings.paneCloseKeepDesc')}>
        <Toggle checked={keep === true} disabled={keep === null || busy} onChange={change} label={t('settings.paneCloseKeep')} />
      </SettingRow>
      {failed && <SettingNote tone="danger" role="alert">{t('settings.paneCloseKeepError')}</SettingNote>}
    </>
  );
}

function TabTerminal() {
  const t = useT();
  const terminalFontSize    = useStore((s) => s.terminalFontSize);
  const setTerminalFontSize = useStore((s) => s.setTerminalFontSize);
  const terminalCursorStyle = useStore((s) => s.terminalCursorStyle);
  const setTerminalCursorStyle = useStore((s) => s.setTerminalCursorStyle);
  const terminalOpenFileLinksIn = useStore((s) => s.terminalOpenFileLinksIn);
  const setTerminalOpenFileLinksIn = useStore((s) => s.setTerminalOpenFileLinksIn);
  const defaultShell = useStore((s) => s.defaultShell);
  const setDefaultShell = useStore((s) => s.setDefaultShell);
  const scrollbackLines = useStore((s) => s.scrollbackLines);
  const setScrollbackLines = useStore((s) => s.setScrollbackLines);
  const scrollbackRestoreEnabled = useStore((s) => s.scrollbackRestoreEnabled);
  const setScrollbackRestoreEnabled = useStore((s) => s.setScrollbackRestoreEnabled);
  const imagePasteMode = useStore((s) => s.imagePasteMode);
  const setImagePasteMode = useStore((s) => s.setImagePasteMode);
  const splitInheritsCwd = useStore((s) => s.splitInheritsCwd);
  const setSplitInheritsCwd = useStore((s) => s.setSplitInheritsCwd);
  const closeTabOnShellExit = useStore((s) => s.closeTabOnShellExit);
  const setCloseTabOnShellExit = useStore((s) => s.setCloseTabOnShellExit);
  const a2aTerminalNames = useStore((s) => s.a2aTerminalNames);
  const setA2aTerminalNames = useStore((s) => s.setA2aTerminalNames);
  const plainDragSelectEnabled = useStore((s) => s.plainDragSelectEnabled);
  const setPlainDragSelectEnabled = useStore((s) => s.setPlainDragSelectEnabled);
  const imeResidueGuardEnabled = useStore((s) => s.imeResidueGuardEnabled);
  const setImeResidueGuardEnabled = useStore((s) => s.setImeResidueGuardEnabled);
  const hiddenPaneRetentionEnabled = useStore((s) => s.hiddenPaneRetentionEnabled);
  const setHiddenPaneRetentionEnabled = useStore((s) => s.setHiddenPaneRetentionEnabled);
  const coldParkEnabled = useStore((s) => s.coldParkEnabled);
  const setColdParkEnabled = useStore((s) => s.setColdParkEnabled);
  const inlineImagesEnabled = useStore((s) => s.inlineImagesEnabled);
  const linkWarningEnabled = useStore((s) => s.linkWarningEnabled);
  const setLinkWarningEnabled = useStore((s) => s.setLinkWarningEnabled);
  const remoteLinkWarningEnabled = useStore((s) => s.remoteLinkWarningEnabled);
  const setRemoteLinkWarningEnabled = useStore((s) => s.setRemoteLinkWarningEnabled);
  const setInlineImagesEnabled = useStore((s) => s.setInlineImagesEnabled);
  const startupDirectory = useStore((s) => s.startupDirectory);
  const setStartupDirectory = useStore((s) => s.setStartupDirectory);
  const [detectedShells, setDetectedShells] = useState<ShellInfo[]>([]);
  const shellOptions = detectedShells.map((shell) => ({ value: shell.path, label: shell.name }));

  // #1103 — WSL distro picker: shown only when the default terminal IS WSL
  // and more than one distro exists (a single-distro machine has nothing to
  // choose). '' = the system default (today's behaviour).
  const defaultWslDistro = useStore((s) => s.defaultWslDistro);
  const setDefaultWslDistro = useStore((s) => s.setDefaultWslDistro);
  const [wslDistros, setWslDistros] = useState<string[]>([]);
  const selectedIsWsl = detectedShells.some(
    (shell) => shell.path === defaultShell && isWslShellPath(shell.path),
  );
  useEffect(() => {
    let cancelled = false;
    if (!selectedIsWsl) return;
    void window.electronAPI.shell.wslDistros()
      .then((distros) => {
        if (cancelled) return;
        setWslDistros(distros);
        // Reconcile a stale choice: a distro that was uninstalled/renamed on
        // the host must not keep injecting `-d <gone>` into every new pane
        // while the picker (built from the live list) shows "System default".
        const stored = useStore.getState().defaultWslDistro;
        if (stored && distros.length > 0 && !distros.includes(stored)) {
          useStore.getState().setDefaultWslDistro(null);
          window.electronAPI.settings.setDefaultWslDistro(null);
        }
      })
      .catch(() => { if (!cancelled) setWslDistros([]); });
    return () => { cancelled = true; };
  }, [selectedIsWsl]);
  const onWslDistroChange = useCallback((value: string) => {
    setDefaultWslDistro(value === '' ? null : value);
    window.electronAPI.settings.setDefaultWslDistro(value === '' ? null : value);
  }, [setDefaultWslDistro]);

  useEffect(() => {
    let cancelled = false;
    window.electronAPI.shell.list()
      .then((shells) => {
        if (cancelled) return;
        setDetectedShells(shells);
        const shellPaths = new Set(shells.map((shell) => shell.path));
        if (shells.length > 0 && !shellPaths.has(useStore.getState().defaultShell)) {
          setDefaultShell(resolveDefaultShellPath(useStore.getState().defaultShell, shells));
        }
      })
      .catch(() => {
        if (!cancelled) setDetectedShells([]);
      });
    return () => { cancelled = true; };
  }, [setDefaultShell]);

  return (
    <div className="settings-page">
      <SettingsSection title={t('settings.sectionFontCursor')} overflowVisible>
        <SettingRow id="fontsize" label={t('settings.fontSize')} description={`${terminalFontSize}px — ${t('settings.fontSizeRange')}`}>
          <div className="flex items-center gap-2">
            <input
              type="range"
              min={8}
              max={24}
              value={terminalFontSize}
              onChange={(e) => setTerminalFontSize(Number(e.target.value))}
              aria-label={t('settings.fontSize')}
              className={`settings-range ${FOCUS_RING}`}
            />
            <span className="settings-range-value">{terminalFontSize}</span>
          </div>
        </SettingRow>
        <SettingRow id="fontfamily" label={t('settings.fontFamily')} description={t('settings.fontFamilyDesc')}>
          <FontFamilyField />
        </SettingRow>
        <div data-setting-id="cursorshape" className="settings-block scroll-mt-4">
          <div className="flex flex-col gap-0.5">
            <span className="ui-field-label">{t('settings.cursorShape')}</span>
            <span className="ui-field-description">{t('settings.cursorShapeDesc')}</span>
          </div>
          <CursorShapePicker value={terminalCursorStyle} onChange={setTerminalCursorStyle} t={t} />
        </div>
      </SettingsSection>
      <SettingsSection title={t('settings.sectionShell')}>
        <SettingRow id="shell" label={t('settings.defaultShell')}>
          <SettingSelect
            label={t('settings.defaultShell')}
            value={defaultShell}
            onChange={setDefaultShell}
            options={shellOptions}
          />
        </SettingRow>
        {selectedIsWsl && wslDistros.length > 1 && (
          <SettingRow
            id="wsl-distro"
            label={t('settings.wslDistro')}
            description={t('settings.wslDistroDesc')}
          >
            <SettingSelect
              label={t('settings.wslDistro')}
              value={defaultWslDistro ?? ''}
              onChange={onWslDistroChange}
              options={[{ value: '', label: t('settings.wslDistroDefault') }]
                .concat(wslDistros.map((name) => ({ value: name, label: name })))}
            />
          </SettingRow>
        )}
        <SettingRow id="startdir" label={t('settings.startupDirectory')} description={t('settings.startupDirectoryDesc')}>
          <SettingPathInput
            label={t('settings.startupDirectory')}
            value={startupDirectory}
            onCommit={setStartupDirectory}
            placeholder={t(window.electronAPI?.platform === 'win32' ? 'settings.startupDirectoryPlaceholder' : 'settings.startupDirectoryPlaceholder.posix')}
          />
        </SettingRow>
        <SettingRow id="splitcwd" label={t('settings.splitInheritsCwd')} description={t('settings.splitInheritsCwdDesc')}>
          <Toggle
            checked={splitInheritsCwd}
            onChange={setSplitInheritsCwd}
            label={t('settings.splitInheritsCwd')}
          />
        </SettingRow>
        <SettingRow id="openfilelinksin" label={t('settings.openFileLinksIn')} description={t('settings.openFileLinksInDesc')}>
          <SettingSelect
            label={t('settings.openFileLinksIn')}
            value={terminalOpenFileLinksIn}
            onChange={(v) => setTerminalOpenFileLinksIn(v === 'os' ? 'os' : 'wmux')}
            options={[
              { value: 'wmux', label: t('settings.openFileLinksInWmux') },
              { value: 'os', label: t('settings.openFileLinksInOs') },
            ]}
          />
        </SettingRow>
        <SettingRow id="linkwarning" label={t('settings.linkWarning')} description={t('settings.linkWarningDesc')}>
          <Toggle
            checked={linkWarningEnabled}
            onChange={setLinkWarningEnabled}
            label={t('settings.linkWarning')}
          />
        </SettingRow>
        <SettingRow id="remotelinkwarning" label={t('settings.remoteLinkWarning')} description={t('settings.remoteLinkWarningDesc')}>
          <Toggle
            checked={remoteLinkWarningEnabled}
            onChange={setRemoteLinkWarningEnabled}
            label={t('settings.remoteLinkWarning')}
          />
        </SettingRow>
        <SettingRow id="closeonexit" label={t('settings.closeTabOnShellExit')} description={t('settings.closeTabOnShellExitDesc')}>
          <Toggle
            checked={closeTabOnShellExit}
            onChange={setCloseTabOnShellExit}
            label={t('settings.closeTabOnShellExit')}
          />
        </SettingRow>
        <SettingRow id="a2a-terminal-names" label={t('settings.a2aTerminalNames')} description={t('settings.a2aTerminalNamesDesc')}>
          <Toggle
            checked={a2aTerminalNames}
            onChange={setA2aTerminalNames}
            label={t('settings.a2aTerminalNames')}
          />
        </SettingRow>
      </SettingsSection>
      <SettingsSection title={t('settings.sectionInput')}>
        <SettingRow id="plaindragselect" label={t('settings.plainDragSelect')} description={t('settings.plainDragSelectDesc')}>
          <Toggle
            checked={plainDragSelectEnabled}
            onChange={setPlainDragSelectEnabled}
            label={t('settings.plainDragSelect')}
          />
        </SettingRow>
        <SettingRow id="ime" label={t('settings.imeResidueGuard')} description={t('settings.imeResidueGuardDesc')}>
          <Toggle
            checked={imeResidueGuardEnabled}
            onChange={setImeResidueGuardEnabled}
            label={t('settings.imeResidueGuard')}
          />
        </SettingRow>
        <SettingRow id="imagepaste" label={t('settings.imagePaste')} description={t('settings.imagePasteDesc')}>
          <ImagePasteModeView value={imagePasteMode} onChange={setImagePasteMode} t={t} />
        </SettingRow>
      </SettingsSection>
      <SettingsSection title={t('settings.sectionPerformance')}>
        <TerminalEngineSetting />
        <SettingRow id="retention" label={t('settings.hiddenPaneRetention')} description={t('settings.hiddenPaneRetentionDesc')}>
          <Toggle
            checked={hiddenPaneRetentionEnabled}
            onChange={setHiddenPaneRetentionEnabled}
            label={t('settings.hiddenPaneRetention')}
          />
        </SettingRow>
        <SettingRow id="coldpark" label={t('settings.coldPark')} description={t('settings.coldParkDesc')}>
          <Toggle
            checked={coldParkEnabled}
            onChange={setColdParkEnabled}
            label={t('settings.coldPark')}
          />
        </SettingRow>
        <SettingRow id="inlineimages" label={t('settings.inlineImages')} description={t('settings.inlineImagesDesc')}>
          <Toggle
            checked={inlineImagesEnabled}
            onChange={setInlineImagesEnabled}
            label={t('settings.inlineImages')}
          />
        </SettingRow>
        <PaneCloseSetting />
      </SettingsSection>
      <SettingsSection title={t('settings.sectionScrollback')}>
        <SettingRow id="scrollback" label={t('settings.scrollbackLines')} description={t('settings.scrollbackDesc')}>
          <SettingNumberInput
            label={t('settings.scrollbackLines')}
            value={scrollbackLines}
            onChange={setScrollbackLines}
            min={1000}
            max={100000}
          />
        </SettingRow>
        <SettingRow id="restore" label={t('settings.scrollbackRestore')} description={t('settings.scrollbackRestoreDesc')}>
          <Toggle
            checked={scrollbackRestoreEnabled}
            onChange={setScrollbackRestoreEnabled}
            label={t('settings.scrollbackRestore')}
          />
        </SettingRow>
      </SettingsSection>
    </div>
  );
}

// ─── Browser tab — agent browser runtime and what agents learn about sites ───
function TabBrowser() {
  const t = useT();
  const browserLightweightMode = useStore((s) => s.browserLightweightMode);
  const setBrowserLightweightMode = useStore((s) => s.setBrowserLightweightMode);
  const browserDiscardHidden = useStore((s) => s.browserDiscardHidden);
  const setBrowserDiscardHidden = useStore((s) => s.setBrowserDiscardHidden);
  const siteMemoryEnabled = useStore((s) => s.siteMemoryEnabled);
  const setSiteMemoryEnabled = useStore((s) => s.setSiteMemoryEnabled);
  const siteGuidesEnabled = useStore((s) => s.siteGuidesEnabled);
  const setSiteGuidesEnabled = useStore((s) => s.setSiteGuidesEnabled);
  const browserBackend = useStore((s) => s.browserBackend);
  const setBrowserBackend = useStore((s) => s.setBrowserBackend);
  const browserBackendHydrated = useStore((s) => s.browserBackendHydrated);
  // Main-side: main's navigation check and the MCP server's preflight both read
  // it per navigation, so it is read and written over IPC, never through the
  // renderer store.
  const [allowPrivateNetwork, setAllowPrivateNetworkState] = useState(false);
  // WMUX_ALLOW_PRIVATE_NETWORK in main's environment: the ranges are open
  // whatever the stored setting says, so the row shows on, locked, and why.
  const [privateNetworkEnvForced, setPrivateNetworkEnvForced] = useState(false);
  // Set when main could not save the last change: the row shows the value in
  // force, and this says what a restart will do to it.
  const [privateNetworkUnsaved, setPrivateNetworkUnsaved] = useState<
    'settings.browserPrivateNetworkOffUnsaved' | 'settings.browserPrivateNetworkOnUnsaved' | null
  >(null);

  useEffect(() => {
    let cancelled = false;
    window.electronAPI?.browser?.getAllowPrivateNetwork?.()
      .then((v) => {
        if (cancelled || !v || typeof v.allow !== 'boolean') return;
        setAllowPrivateNetworkState(v.allow);
        setPrivateNetworkEnvForced(v.envForced === true);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const onAllowPrivateNetworkChange = (next: boolean) => {
    window.electronAPI?.browser?.setAllowPrivateNetwork?.(next)
      .then(({ allow, saved }) => {
        setAllowPrivateNetworkState(allow);
        setPrivateNetworkUnsaved(
          saved
            ? null
            : next
              ? 'settings.browserPrivateNetworkOnUnsaved'
              : 'settings.browserPrivateNetworkOffUnsaved',
        );
      })
      .catch(() => undefined);
  };

  return (
    <div className="settings-page">
      <SettingsSection title={t('settings.browserSectionRuntime')}>
        <SettingRow id="browserbackend" label={t('settings.browserBackend')} description={t('settings.browserBackendDesc')}>
          <SettingSelect
            label={t('settings.browserBackend')}
            value={browserBackend}
            // Locked until the boot read of main's persisted value lands, so an
            // edit can never race the async hydration and be overwritten.
            disabled={!browserBackendHydrated}
            onChange={(v) => setBrowserBackend(isBrowserBackend(v) ? v : 'builtin')}
            options={BROWSER_BACKENDS.map((b) => ({
              value: b,
              label: t(
                b === 'builtin'
                  ? 'settings.browserBackendBuiltin'
                  : b === 'external'
                    ? 'settings.browserBackendExternal'
                    : 'settings.browserBackendChrome',
              ),
            }))}
          />
        </SettingRow>
        <SettingRow id="browserlight" label={t('settings.browserLightweight')} description={t('settings.browserLightweightDesc')}>
          <Toggle
            checked={browserLightweightMode}
            onChange={setBrowserLightweightMode}
            label={t('settings.browserLightweight')}
          />
        </SettingRow>
        {browserLightweightMode && (
          <SettingRow label={t('settings.browserDiscard')} description={t('settings.browserDiscardDesc')}>
            <Toggle
              checked={browserDiscardHidden}
              onChange={setBrowserDiscardHidden}
              label={t('settings.browserDiscard')}
            />
          </SettingRow>
        )}
        <SettingRow
          id="browserprivatenet"
          label={t('settings.browserPrivateNetwork')}
          // Forced on: the reason replaces the description, as the glass row
          // does for a setting the system decides.
          description={t(privateNetworkEnvForced ? 'settings.browserPrivateNetworkEnvForced' : 'settings.browserPrivateNetworkDesc')}
        >
          <Toggle
            checked={allowPrivateNetwork || privateNetworkEnvForced}
            onChange={onAllowPrivateNetworkChange}
            label={t('settings.browserPrivateNetwork')}
            disabled={privateNetworkEnvForced}
          />
        </SettingRow>
        {privateNetworkUnsaved && (
          <SettingNote tone="danger" role="status" data-testid="browser-private-network-unsaved">
            {t(privateNetworkUnsaved)}
          </SettingNote>
        )}
      </SettingsSection>
      <SettingsSection title={t('settings.browserSectionKnowledge')}>
        <SettingRow id="sitememory" label={t('settings.siteMemory')} description={t('settings.siteMemoryDesc')}>
          <Toggle
            checked={siteMemoryEnabled}
            onChange={setSiteMemoryEnabled}
            label={t('settings.siteMemory')}
          />
        </SettingRow>
        <SettingRow id="siteguides" label={t('settings.siteGuides')} description={t('settings.siteGuidesDesc')}>
          <Toggle
            checked={siteGuidesEnabled}
            onChange={setSiteGuidesEnabled}
            label={t('settings.siteGuides')}
          />
        </SettingRow>
      </SettingsSection>
    </div>
  );
}

// ─── Fan-out workers — permission mode + allow-list button ───────────────────
// The mode is main-side (it can loosen what an unattended worker may do), so
// it is read and written over IPC, never through the renderer store.
/**
 * Saves one fan-out number for its field: the field shows a new value at once,
 * then the value main stored (clamped). When the save fails, `invoke` raises
 * the error toast and the field goes back to the value in force, read back from
 * main, else the last value main confirmed (never an unanswered one), so it
 * never shows a number that is not stored. Only the latest change's answer
 * reaches the field: a slower reply to an earlier change is dropped.
 * `isValue` says what main may answer (a limit the owner may leave unset
 * accepts null: no limit).
 */
export function createFanoutSaver<T extends number | null>(opts: {
  show: (v: T) => void;
  save: (v: T) => Promise<unknown>;
  reload: () => Promise<unknown>;
  isValue: (v: unknown) => v is T;
  invoke: UseIpcReturn['invoke'];
  initial: T;
}): { confirm: (v: T) => void; change: (next: T) => Promise<void> } {
  let confirmed = opts.initial;
  let latest = 0;
  return {
    /** The value read from main when the section loads. */
    confirm: (v) => {
      confirmed = v;
    },
    change: async (next) => {
      const mine = ++latest;
      opts.show(next);
      const saved = await opts.invoke(() => opts.save(next));
      let stored: T | undefined;
      if (saved.ok && opts.isValue(saved.data)) {
        stored = saved.data;
      } else {
        try {
          const v = await opts.reload();
          if (opts.isValue(v)) stored = v;
        } catch {
          /* the last confirmed value stands */
        }
      }
      if (mine !== latest) return;
      if (stored !== undefined) confirmed = stored;
      opts.show(confirmed);
    },
  };
}

const isFanoutNumber = (v: unknown): v is number => typeof v === 'number';
const isFanoutLimit = (v: unknown): v is number | null => v === null || typeof v === 'number';

function FanoutWorkersSection() {
  const { invoke: ipcInvoke } = useIpc();
  const t = useT();
  // Main-side too: main makes the approval decision, so the switch it reads
  // is the one this row writes.
  const [requireApproval, setRequireApprovalState] = useState(false);
  // Main-side as well: the caps an agent's fan-out is refused past.
  // null: no limit (the default).
  const [liveTaskCap, setLiveTaskCapState] = useState<number | null>(null);
  const [hourlyTaskCap, setHourlyTaskCapState] = useState<number | null>(null);
  // Main-side: days until a task still waiting to start is closed; null: off.
  const [taskRetentionDays, setTaskRetentionDaysState] = useState<number | null>(null);
  const [tasksPerCall, setTasksPerCallState] = useState(DEFAULT_FANOUT_TASKS_PER_CALL);
  const [fanoutDepth, setFanoutDepthState] = useState(DEFAULT_FANOUT_DEPTH);
  // The depth a stored 2 or 3 was reset from on upgrade, told once.
  const [depthResetFrom, setDepthResetFrom] = useState<number | null>(null);
  // Shown: now main may clear it (a mount that never showed it leaves it).
  useEffect(() => {
    if (depthResetFrom === null) return;
    void window.electronAPI?.fanout?.ackDepthResetNotice?.(depthResetFrom)?.catch(() => undefined);
  }, [depthResetFrom]);
  // One saver per field, made once: each pairs its field with its own setter
  // and getter (window.electronAPI is read when a save runs).
  const [savers] = useState(() => ({
    live: createFanoutSaver<number | null>({ show: setLiveTaskCapState, save: (v) => window.electronAPI.fanout.setLiveTaskCap(v), reload: () => window.electronAPI.fanout.getLiveTaskCap(), isValue: isFanoutLimit, invoke: ipcInvoke, initial: null }),
    hourly: createFanoutSaver<number | null>({ show: setHourlyTaskCapState, save: (v) => window.electronAPI.fanout.setHourlyTaskCap(v), reload: () => window.electronAPI.fanout.getHourlyTaskCap(), isValue: isFanoutLimit, invoke: ipcInvoke, initial: null }),
    retention: createFanoutSaver<number | null>({ show: setTaskRetentionDaysState, save: (v) => window.electronAPI.fanout.setTaskRetentionDays(v), reload: () => window.electronAPI.fanout.getTaskRetentionDays(), isValue: isFanoutLimit, invoke: ipcInvoke, initial: null }),
    perCall: createFanoutSaver<number>({ show: setTasksPerCallState, save: (v) => window.electronAPI.fanout.setTasksPerCall(v), reload: () => window.electronAPI.fanout.getTasksPerCall(), isValue: isFanoutNumber, invoke: ipcInvoke, initial: DEFAULT_FANOUT_TASKS_PER_CALL }),
    depth: createFanoutSaver<number>({ show: setFanoutDepthState, save: (v) => window.electronAPI.fanout.setDepth(v), reload: () => window.electronAPI.fanout.getDepth(), isValue: isFanoutNumber, invoke: ipcInvoke, initial: DEFAULT_FANOUT_DEPTH }),
  }));
  // Main-side as well: main refuses the agy trust write while this is off.
  const [trustAgyFolders, setTrustAgyFoldersState] = useState(false);
  // Main-side: whether an agent may close a task whose own tasks still run.
  const [nestedCloseLeave, setNestedCloseLeaveState] = useState(false);
  // Main-side: the fan-out account pool, and the Claude account groups its
  // group select offers ('' is the ungrouped accounts).
  const [accountPool, setAccountPoolState] = useState<FanoutAccountPoolSettings>(DEFAULT_FANOUT_ACCOUNT_POOL_SETTINGS);
  const [claudeGroups, setClaudeGroups] = useState<string[]>([]);
  // Main-side, per workspace: the worker fence of this workspace's bots.
  const activeWorkspaceId = useStore((s) => s.activeWorkspaceId);
  const [fenceOff, setFenceOffState] = useState(false);
  const [mode, setMode] = useState<FanoutWorkerPermissionMode>(DEFAULT_FANOUT_WORKER_PERMISSION_MODE);
  // Main-side: what a spawn here does under critical memory pressure.
  const [spawnPolicy, setSpawnPolicy] = useState<MachineHealthSpawnPolicy>(DEFAULT_MACHINE_HEALTH_SPAWN_POLICY);
  // Main-side: pause the one pane tree freezing the machine (not on Windows).
  const [autoPause, setAutoPause] = useState<MachineHealthAutoPause>(DEFAULT_MACHINE_HEALTH_AUTO_PAUSE);
  // Shown as its own line under the row, not in the (one-line) description,
  // so a failure's text is never cut off behind Learn more.
  const [allowResult, setAllowResult] = useState<{ text: string; failed: boolean } | null>(null);
  const [allowing, setAllowing] = useState(false);

  useEffect(() => {
    let cancelled = false;
    window.electronAPI?.machineHealth?.getSpawnPolicy?.()
      .then((v) => {
        if (!cancelled && isMachineHealthSpawnPolicy(v)) setSpawnPolicy(v);
      })
      .catch(() => undefined);
    window.electronAPI?.machineHealth?.getAutoPause?.()
      .then((v) => {
        if (!cancelled && isMachineHealthAutoPause(v)) setAutoPause(v);
      })
      .catch(() => undefined);
    window.electronAPI?.fanout?.getWorkerPermissionMode?.()
      .then((m) => {
        if (!cancelled && isFanoutWorkerPermissionMode(m)) setMode(m);
      })
      .catch(() => undefined);
    window.electronAPI?.fanout?.getRequireApproval?.()
      .then((v) => {
        if (!cancelled && typeof v === 'boolean') setRequireApprovalState(v);
      })
      .catch(() => undefined);
    window.electronAPI?.fanout?.getLiveTaskCap?.()
      .then((v) => {
        if (!cancelled && isFanoutLimit(v)) { setLiveTaskCapState(v); savers.live.confirm(v); }
      })
      .catch(() => undefined);
    window.electronAPI?.fanout?.getHourlyTaskCap?.()
      .then((v) => {
        if (!cancelled && isFanoutLimit(v)) { setHourlyTaskCapState(v); savers.hourly.confirm(v); }
      })
      .catch(() => undefined);
    window.electronAPI?.fanout?.getTaskRetentionDays?.()
      .then((v) => {
        if (!cancelled && isFanoutLimit(v)) { setTaskRetentionDaysState(v); savers.retention.confirm(v); }
      })
      .catch(() => undefined);
    window.electronAPI?.fanout?.getTasksPerCall?.()
      .then((v) => {
        if (!cancelled && isFanoutNumber(v)) { setTasksPerCallState(v); savers.perCall.confirm(v); }
      })
      .catch(() => undefined);
    window.electronAPI?.fanout?.getDepth?.()
      .then((v) => {
        if (!cancelled && isFanoutNumber(v)) { setFanoutDepthState(v); savers.depth.confirm(v); }
      })
      .catch(() => undefined);
    // Read only: a mount cancelled before it answers leaves the notice for the next visit.
    window.electronAPI?.fanout?.getDepthResetNotice?.()
      .then((v) => {
        if (!cancelled && isFanoutNumber(v)) setDepthResetFrom(v);
      })
      .catch(() => undefined);
    window.electronAPI?.fanout?.getNestedClose?.()
      .then((v) => {
        if (!cancelled && (v === 'refuse' || v === 'leave')) setNestedCloseLeaveState(v === 'leave');
      })
      .catch(() => undefined);
    window.electronAPI?.fanout?.getTrustAgyFolders?.()
      .then((v) => {
        if (!cancelled && typeof v === 'boolean') setTrustAgyFoldersState(v);
      })
      .catch(() => undefined);
    window.electronAPI?.fanout?.getAccountPool?.()
      .then((v) => {
        if (!cancelled && v) setAccountPoolState(normalizeFanoutAccountPoolSettings(v));
      })
      .catch(() => undefined);
    window.electronAPI?.accounts?.list?.()
      .then((r) => {
        if (cancelled) return;
        const named = new Set<string>();
        for (const a of r.accounts) if (agentRow(a.vendor)?.usageReserve === true && a.group) named.add(a.group);
        setClaudeGroups([...named].sort((a, b) => a.localeCompare(b)));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setFenceOffState(false);
    if (activeWorkspaceId) {
      window.electronAPI?.fanout?.getWorkerFenceOff?.(activeWorkspaceId)
        .then((v) => {
          if (!cancelled && typeof v === 'boolean') setFenceOffState(v);
        })
        .catch(() => undefined);
    }
    return () => {
      cancelled = true;
    };
  }, [activeWorkspaceId]);

  const onFenceChange = (on: boolean) => {
    if (!activeWorkspaceId) return;
    window.electronAPI.fanout
      .setWorkerFenceOff(activeWorkspaceId, !on)
      .then((stored) => setFenceOffState(stored))
      .catch(() => undefined);
  };

  const onModeChange = (next: string) => {
    if (!isFanoutWorkerPermissionMode(next)) return;
    window.electronAPI.fanout
      .setWorkerPermissionMode(next)
      .then((stored) => setMode(stored))
      .catch(() => undefined);
  };

  // A failed save says so (useIpc's toast) and the row keeps the stored value.
  const onSpawnPolicyChange = (next: string) => {
    if (!isMachineHealthSpawnPolicy(next)) return;
    void ipcInvoke(() => window.electronAPI.machineHealth.setSpawnPolicy(next)).then((res) => {
      if (res.ok && isMachineHealthSpawnPolicy(res.data)) setSpawnPolicy(res.data);
    });
  };

  const onAutoPauseChange = (next: string) => {
    if (!isMachineHealthAutoPause(next)) return;
    void ipcInvoke(() => window.electronAPI.machineHealth.setAutoPause(next)).then((res) => {
      if (res.ok && isMachineHealthAutoPause(res.data)) setAutoPause(res.data);
    });
  };

  const onRequireApprovalChange = (next: boolean) => {
    window.electronAPI.fanout
      .setRequireApproval(next)
      .then((stored) => setRequireApprovalState(stored))
      .catch(() => undefined);
  };

  // The field shows the value at once; main's reply (clamped) confirms it.
  const onLiveTaskCapChange = (next: number | null) => { void savers.live.change(next); };
  const onHourlyTaskCapChange = (next: number | null) => { void savers.hourly.change(next); };
  const onTaskRetentionChange = (next: number | null) => { void savers.retention.change(next); };
  const onTasksPerCallChange = (next: number) => { void savers.perCall.change(next); };
  const onFanoutDepthChange = (next: number) => { void savers.depth.change(next); };

  const onNestedCloseLeaveChange = (next: boolean) => {
    window.electronAPI.fanout
      .setNestedClose(next ? 'leave' : 'refuse')
      .then((stored) => setNestedCloseLeaveState(stored === 'leave'))
      .catch(() => undefined);
  };

  const onTrustAgyFoldersChange = (next: boolean) => {
    window.electronAPI.fanout
      .setTrustAgyFolders(next)
      .then((stored) => setTrustAgyFoldersState(stored))
      .catch(() => undefined);
  };

  const onAccountPoolChange = (patch: Partial<FanoutAccountPoolSettings>) => {
    window.electronAPI.fanout
      .setAccountPool(patch)
      .then((stored) => setAccountPoolState(normalizeFanoutAccountPoolSettings(stored)))
      .catch(() => undefined);
  };

  const onAllow = async () => {
    setAllowing(true);
    try {
      const out = await window.electronAPI.deck.hooksBridge.allowWorkerTools();
      if (!out.ok) setAllowResult({ text: t('settings.fanoutAllowWorkerToolsFailed', { error: out.error ?? '' }), failed: true });
      else if (out.added.length === 0) setAllowResult({ text: t('settings.fanoutAllowWorkerToolsAlready'), failed: false });
      else setAllowResult({ text: t('settings.fanoutAllowWorkerToolsDone', { count: String(out.added.length) }), failed: false });
    } catch (err) {
      setAllowResult({ text: t('settings.fanoutAllowWorkerToolsFailed', { error: err instanceof Error ? err.message : String(err) }), failed: true });
    } finally {
      setAllowing(false);
    }
  };

  return (
    <SettingsSection title={t('settings.fanoutWorkers')}>
      <SettingRow
        id="fanoutapproval"
        label={t('settings.fanoutRequireApproval')}
        description={t('settings.fanoutRequireApprovalDesc')}
      >
        <Toggle
          checked={requireApproval}
          onChange={onRequireApprovalChange}
          label={t('settings.fanoutRequireApproval')}
        />
      </SettingRow>
      <SettingRow
        id="fanouttaskspercall"
        label={t('settings.fanoutTasksPerCall')}
        description={t('settings.fanoutTasksPerCallDesc')}
      >
        {/* Saved on blur or Enter, not per keystroke: typing 16 must not store a 1 first. */}
        <SettingLimitInput
          value={tasksPerCall}
          max={MAX_FANOUT_TASKS_PER_CALL}
          label={t('settings.fanoutTasksPerCall')}
          noLimitLabel={String(DEFAULT_FANOUT_TASKS_PER_CALL)}
          onCommit={(v) => { if (v !== null) onTasksPerCallChange(v); }}
          testId="fanout-tasks-per-call"
          required
        />
      </SettingRow>
      <SettingRow
        id="fanoutdepth"
        label={t('settings.fanoutDepth')}
        description={t('settings.fanoutDepthDesc')}
      >
        <SettingLimitInput
          value={fanoutDepth}
          max={MAX_FANOUT_DEPTH}
          label={t('settings.fanoutDepth')}
          noLimitLabel={String(DEFAULT_FANOUT_DEPTH)}
          onCommit={(v) => { if (v !== null) onFanoutDepthChange(v); }}
          testId="fanout-depth"
          required
        />
      </SettingRow>
      {depthResetFrom !== null && (
        <SettingNote role="status" data-testid="fanout-depth-reset-notice">
          {t('settings.fanoutDepthResetNotice', { from: depthResetFrom })}
        </SettingNote>
      )}
      <SettingRow
        id="fanoutnestedclose"
        label={t('settings.fanoutNestedCloseLeave')}
        description={t('settings.fanoutNestedCloseLeaveDesc')}
      >
        <Toggle
          checked={nestedCloseLeave}
          onChange={onNestedCloseLeaveChange}
          label={t('settings.fanoutNestedCloseLeave')}
        />
      </SettingRow>
      <SettingRow
        id="fanoutlivecap"
        label={t('settings.fanoutLiveTaskCap')}
        description={t('settings.fanoutLiveTaskCapDesc')}
      >
        <SettingLimitInput
          value={liveTaskCap}
          max={MAX_FANOUT_LIVE_TASK_CAP}
          label={t('settings.fanoutLiveTaskCap')}
          noLimitLabel={t('settings.noLimit')}
          onCommit={onLiveTaskCapChange}
          testId="fanout-live-cap"
        />
      </SettingRow>
      <SettingRow
        id="fanouthourlycap"
        label={t('settings.fanoutHourlyTaskCap')}
        description={t('settings.fanoutHourlyTaskCapDesc')}
      >
        <SettingLimitInput
          value={hourlyTaskCap}
          max={MAX_FANOUT_HOURLY_TASK_CAP}
          label={t('settings.fanoutHourlyTaskCap')}
          noLimitLabel={t('settings.noLimit')}
          onCommit={onHourlyTaskCapChange}
          testId="fanout-hourly-cap"
        />
      </SettingRow>
      <SettingRow
        id="machinehealthspawn"
        label={t('settings.machineHealthSpawnPolicy')}
        description={t('settings.machineHealthSpawnPolicyDesc')}
      >
        <SettingSelect
          value={spawnPolicy}
          onChange={onSpawnPolicyChange}
          label={t('settings.machineHealthSpawnPolicy')}
          options={MACHINE_HEALTH_SPAWN_POLICIES.map((p) => ({ value: p, label: t(`settings.machineHealthSpawnPolicy.${p}`) }))}
        />
      </SettingRow>
      {window.electronAPI?.platform !== 'win32' && (
        <SettingRow
          id="machinehealthautopause"
          label={t('settings.machineHealthAutoPause')}
          description={t('settings.machineHealthAutoPauseDesc')}
        >
          <SettingSelect
            value={autoPause}
            onChange={onAutoPauseChange}
            label={t('settings.machineHealthAutoPause')}
            options={(['off', 'pause-top'] as const).map((v) => ({ value: v, label: t(`settings.machineHealthAutoPause.${v}`) }))}
          />
        </SettingRow>
      )}
      <SettingRow
        id="a2ataskretention"
        label={t('settings.a2aTaskRetention')}
        description={t('settings.a2aTaskRetentionDesc')}
      >
        <SettingLimitInput
          value={taskRetentionDays}
          max={A2A_TASK_RETENTION_MAX_DAYS}
          label={t('settings.a2aTaskRetention')}
          noLimitLabel={t('settings.a2aTaskRetentionOff')}
          onCommit={onTaskRetentionChange}
          testId="a2a-task-retention"
        />
      </SettingRow>
      <SettingRow
        id="fanoutagytrust"
        label={t('settings.fanoutTrustAgyFolders')}
        description={t('settings.fanoutTrustAgyFoldersDesc')}
      >
        <Toggle
          checked={trustAgyFolders}
          onChange={onTrustAgyFoldersChange}
          label={t('settings.fanoutTrustAgyFolders')}
        />
      </SettingRow>
      <SettingRow
        id="fanoutaccountpool"
        label={t('settings.fanoutAccountPool')}
        description={t('settings.fanoutAccountPoolDesc')}
      >
        <Toggle
          checked={accountPool.enabled}
          onChange={(on) => onAccountPoolChange({ enabled: on })}
          label={t('settings.fanoutAccountPool')}
        />
      </SettingRow>
      {accountPool.enabled && (
        <SettingRow
          id="fanoutaccountpoolgroup"
          label={t('settings.fanoutAccountPoolGroup')}
          description={t('settings.fanoutAccountPoolGroupDesc')}
        >
          <SettingSelect
            value={accountPool.group ?? ''}
            onChange={(v) => onAccountPoolChange({ group: v === '' ? null : v })}
            options={[
              { value: '', label: t('settings.fanoutAccountPoolUngrouped') },
              ...[...new Set([...claudeGroups, ...(accountPool.group ? [accountPool.group] : [])])].map((g) => ({ value: g, label: g })),
            ]}
            label={t('settings.fanoutAccountPoolGroup')}
          />
        </SettingRow>
      )}
      {activeWorkspaceId && (
        <SettingRow
          id="workerfence"
          label={t('settings.workerFence')}
          description={t('settings.workerFenceDesc')}
        >
          <Toggle
            checked={!fenceOff}
            onChange={onFenceChange}
            label={t('settings.workerFence')}
          />
        </SettingRow>
      )}
      {activeWorkspaceId && fenceOff && (
        <SettingNote tone="warning">
          {t('settings.workerFenceOffWarning')}
        </SettingNote>
      )}
      <SettingRow
        id="fanoutworkers"
        label={t('settings.fanoutWorkerPermissionMode')}
        description={t('settings.fanoutWorkerPermissionModeDesc')}
      >
        <SettingSelect
          value={mode}
          onChange={onModeChange}
          label={t('settings.fanoutWorkerPermissionMode')}
          options={FANOUT_WORKER_PERMISSION_MODES.map((m) => ({ value: m, label: t(`settings.fanoutWorkerMode.${m}`) }))}
        />
      </SettingRow>
      {mode === 'bypassPermissions' && (
        <SettingNote tone="warning">
          {t('settings.fanoutWorkerBypassWarning')}
        </SettingNote>
      )}
      <SettingRow
        id="fanoutallowtools"
        label={t('settings.fanoutAllowWorkerTools')}
        description={t('settings.fanoutAllowWorkerToolsDesc')}
      >
        <Button variant="secondary" onClick={onAllow} disabled={allowing}>
          {t('settings.fanoutAllowWorkerToolsButton')}
        </Button>
      </SettingRow>
      {allowResult && (
        <SettingNote tone={allowResult.failed ? 'danger' : 'muted'} role="status" data-testid="fanout-allow-result">
          {allowResult.text}
        </SettingNote>
      )}
    </SettingsSection>
  );
}

// ─── Roles & fan-out tab — who runs each role, and what workers may do ───────
function TabRoles() {
  const t = useT();
  const a2aAutoApproveExecute = useStore((s) => s.a2aAutoApproveExecute);
  const setA2aAutoApproveExecute = useStore((s) => s.setA2aAutoApproveExecute);

  return (
    <div className="settings-page">
      <RoleBindingEditor />

      {/* A2A execution */}
      <SettingsSection title={t('settings.a2aExecution')}>
        <SettingRow id="a2a" label={t('settings.a2aAutoApproveExecute')} description={t('settings.a2aAutoApproveExecuteDesc')}>
          <Toggle
            checked={a2aAutoApproveExecute}
            onChange={setA2aAutoApproveExecute}
            label={t('settings.a2aAutoApproveExecute')}
          />
        </SettingRow>
        <TaskSupervisorSetting />
      </SettingsSection>

      {/* Fan-out workers */}
      <FanoutWorkersSection />

      {/* Fan-out presets */}
      <FanoutPresetsSection />

      {/* Custom agents (last: they exist to be picked by the roles and rows above) */}
      <CustomAgentsSection />
    </div>
  );
}

// ─── Agent toolbar rows (Appearance) ─────────────────────────────────────────
// Moved out of the Agents tab: whether the inject toolbar is pinned is a
// question about what the window shows, not about how agents run.
function AgentToolbarSection() {
  const t = useT();
  const agentToolbarEnabled = useStore((s) => s.agentToolbarEnabled);
  const setAgentToolbarEnabled = useStore((s) => s.setAgentToolbarEnabled);

  return (
    <SettingsSection title={t('settings.agentToolbar')}>
      <SettingRow id="toolbar" label={t('settings.agentToolbarShow')} description={t(catalogKeysOn('toolbar', window.electronAPI?.platform).descKey ?? 'settings.agentToolbarShowDesc')}>
        <Toggle
          checked={agentToolbarEnabled}
          onChange={setAgentToolbarEnabled}
          label={t('settings.agentToolbarShow')}
        />
      </SettingRow>
    </SettingsSection>
  );
}

// ─── Claude Code tab — what wmux installs into Claude Code, and its health ───
function TabClaudeCode() {
  return (
    <div className="settings-page">
      <IntegrationSetupSectionContainer />
      <ClaudeIntegrationSection />
      {/* Per-client MCP registration. It lives with the setup card because it
          is the same question — is wmux wired into the agent's config — asked
          for every client wmux knows, not an agent-facing preference. */}
      <McpStatusSection />
    </div>
  );
}

// ─── Remote & phone tab — devices that hold a credential, shared snippets ────
// The live serve toggle stays in the sidebar Remote popover; this tab is where
// you manage what persists once the server is off.
function TabRemote() {
  const t = useT();
  const [devicesOpen, setDevicesOpen] = useState(false);
  useOwnedDialog(devicesOpen);
  return (
    <div className="settings-page">
      <SettingsSection>
        <SettingRow id="paireddevices" label={t('web.devicesTitle')} description={t('web.devicesSubtitle')}>
          <Button variant="secondary" onClick={() => setDevicesOpen(true)}>
            {t('web.devicesLink')}
          </Button>
        </SettingRow>
      </SettingsSection>
      <PushRelaySection />
      <div data-setting-id="quickcommands" className="scroll-mt-4">
        <QuickCommandsSection />
      </div>
      {devicesOpen && <PairedDevicesModal onClose={() => setDevicesOpen(false)} />}
    </div>
  );
}

// ─── Tailwind swatch picker (popover) ────────────────────────────────────────

interface TailwindSwatchPickerProps {
  value: string;
  onChange: (hex: string) => void;
  // Restrict hue set per token category. Default = all hues.
  hueScope?: 'neutral' | 'color' | 'all';
}

function TailwindSwatchPicker({ value, onChange, hueScope = 'all' }: TailwindSwatchPickerProps) {
  const visibleHues = useMemo<readonly TailwindHue[]>(() => {
    if (hueScope === 'neutral') return TAILWIND_NEUTRAL_HUES;
    if (hueScope === 'color') return TAILWIND_COLOR_HUES;
    return TAILWIND_HUES;
  }, [hueScope]);

  // Pick the active hue tab — nearest Tailwind hue to current value, falling
  // back to the first hue in scope so the picker always opens on something.
  const nearest = nearestTailwindSwatch(value);
  const initialHue: TailwindHue = nearest && visibleHues.includes(nearest.hue)
    ? nearest.hue
    : visibleHues[0];
  const [activeHue, setActiveHue] = useState<TailwindHue>(initialHue);

  return (
    <div
      className="w-full rounded-[12px] p-2 flex flex-col gap-2"
      style={{ backgroundColor: 'var(--bg-base)', border: '1px solid var(--surface-hairline)', boxShadow: 'var(--surface-shadow)' }}
    >
      {/* Hue tabs */}
      <div className="flex flex-wrap gap-0.5">
        {visibleHues.map((hue) => (
          <button
            key={hue}
            onClick={() => setActiveHue(hue)}
            className="px-1.5 py-0.5 text-[10px] rounded transition-colors"
            style={{
              backgroundColor: activeHue === hue ? 'var(--bg-surface)' : 'transparent',
              color: activeHue === hue ? 'var(--text-main)' : 'var(--text-subtle)',
              border: '1px solid transparent',
            }}
            title={hue}
          >
            {hue}
          </button>
        ))}
      </div>

      {/* Shade row */}
      <div className="flex gap-1">
        {TAILWIND_SHADES.map((shade) => {
          const hex = TAILWIND_PALETTE[activeHue][shade];
          const selected = hex.toLowerCase() === value.toLowerCase();
          return (
            <button
              key={shade}
              onClick={() => onChange(hex)}
              className="flex-1 aspect-square rounded transition-transform hover:scale-110"
              style={{
                backgroundColor: hex,
                boxShadow: selected ? '0 0 0 2px var(--accent-blue)' : 'inset 0 0 0 1px rgba(128,128,128,0.25)',
              }}
              title={`${activeHue}-${shade} ${hex}`}
            />
          );
        })}
      </div>

      {/* Custom hex input */}
      <div className="flex items-center gap-2 pt-1" style={{ borderTop: '1px solid var(--bg-surface)' }}>
        <span className="text-[10px] text-[color:var(--text-muted)] font-mono">HEX</span>
        <input
          type="text"
          value={value}
          onChange={(e) => {
            const v = e.target.value.trim();
            if (/^#[0-9a-fA-F]{6}$/.test(v)) onChange(v);
          }}
          className="text-[10px] font-mono tabular-nums px-1.5 py-0.5 rounded flex-1"
          style={{ backgroundColor: 'var(--surface-fill)', color: 'var(--text-main)', border: '1px solid var(--surface-hairline)' }}
          spellCheck={false}
        />
        <input
          type="color"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className="w-5 h-5 rounded cursor-pointer border-0 p-0"
          style={{ backgroundColor: 'transparent' }}
        />
      </div>
    </div>
  );
}

// ─── Token row — label + swatch button that toggles the picker ──────────────

interface TokenRowProps {
  label: string;
  description?: string;
  value: string;
  hueScope?: 'neutral' | 'color' | 'all';
  onChange: (hex: string) => void;
  /** Live WCAG report for text/accent tokens. Omitted for backgrounds. */
  contrast?: ContrastReport;
  /** Translator + surface labeller, only needed when `contrast` is set. */
  t?: (key: string, vars?: Record<string, string | number>) => string;
  surfaceLabel?: (bg: string) => string;
  /** Suggested safe hex from the nudge, or null when AA is unreachable. */
  nudgeHex?: string | null;
  /** True when this token differs from the chosen base preset. */
  overridden?: boolean;
  /** Reset this single token back to the base preset value. */
  onResetToBase?: () => void;
  /** The editable token + role this row owns. Drives the inspect markers
   *  (tokenAttrs) so the row is itself a click target, and lets the inspect
   *  target-reaction (D-hover) find and auto-open the matching row. */
  tokenKey?: UIThemeTokenKey;
  tokenRole?: TokenRole;
  /** True when this row is the current inspect target: on mount/transition it
   *  scrolls into view, flashes, and opens its picker (D-hover). */
  inspectTargeted?: boolean;
}

function TokenRow({
  label,
  description,
  value,
  hueScope,
  onChange,
  contrast,
  t,
  surfaceLabel,
  nudgeHex,
  overridden,
  onResetToBase,
  tokenKey,
  tokenRole,
  inspectTargeted,
}: TokenRowProps) {
  const [open, setOpen] = useState(false);
  const rowRef = useRef<HTMLDivElement>(null);
  const [flash, setFlash] = useState(false);
  // Offer the nudge only when there's a real, reachable safe shade that
  // actually differs from the current value.
  const canNudge = !!contrast && !contrast.allPass && !!nudgeHex && nudgeHex.toUpperCase() !== value.toUpperCase();

  // Inspect target-reaction (D-hover): when the overlay click selects this
  // row's token, open its picker, scroll it into view, and briefly flash so the
  // eye lands on the row that maps to what was just clicked on screen. The
  // flash auto-clears; jsdom can't verify scroll/visual, so that part is
  // dogfood-only — the open transition itself is the testable unit.
  useEffect(() => {
    if (!inspectTargeted) return;
    setOpen(true);
    rowRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    setFlash(true);
    const id = window.setTimeout(() => setFlash(false), 900);
    return () => window.clearTimeout(id);
  }, [inspectTargeted]);

  return (
    <div
      ref={rowRef}
      className="flex flex-col gap-1 px-2 py-1.5 rounded transition-shadow"
      // tokenAttrs makes the row itself an inspect target so Settings' own
      // surface participates in point-and-style (requirement 6). Spread only
      // when the row declares a token (all 10 editable rows do).
      {...(tokenKey && tokenRole ? tokenAttrs(tokenKey, tokenRole) : {})}
      data-testid={tokenKey ? `token-row-${tokenKey}` : undefined}
      style={flash ? { boxShadow: '0 0 0 2px var(--accent-blue)' } : undefined}
    >
      <button
        className={`flex items-center justify-between w-full rounded ${FOCUS_RING}`}
        onClick={() => setOpen((o) => !o)}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          {/* "Changed from preset" dot — hover/click resets just this token. */}
          {overridden && onResetToBase && t && (
            <span
              role="button"
              tabIndex={0}
              aria-label={t('settings.theme.resetToken')}
              title={`${t('settings.theme.tokenOverridden')} — ${t('settings.theme.resetToken')}`}
              data-testid={`token-overridden-dot-${label}`}
              className={`group/dot shrink-0 inline-flex items-center justify-center rounded-full ${FOCUS_RING}`}
              style={{ width: 12, height: 12 }}
              onClick={(e) => { e.stopPropagation(); onResetToBase(); }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); onResetToBase(); }
              }}
            >
              {/* Solid dot at rest, undo glyph on hover/focus. Fixed colors. */}
              <span
                className="block rounded-full group-hover/dot:hidden group-focus-visible/dot:hidden"
                style={{ width: 6, height: 6, backgroundColor: '#FBBF24' }}
              />
              <span
                className="hidden group-hover/dot:inline-flex group-focus-visible/dot:inline-flex"
                style={{ color: '#FBBF24', width: 10, height: 10 }}
              >
                <Icon size={10}><path d="M11.5 4.2A5 5 0 1 0 12 7" /><polyline points="11.8,1.5 11.8,4.4 8.9,4.4" /></Icon>
              </span>
            </span>
          )}
          <div className="flex flex-col items-start min-w-0">
            <span className="text-[11px] text-[color:var(--text-sub)] font-medium">{label}</span>
            {description && (
              <span className="text-[10px] text-[color:var(--text-muted)]">{description}</span>
            )}
          </div>
        </div>
        <div className="flex items-center gap-2">
          {contrast && t && surfaceLabel && (
            <ContrastBadge report={contrast} t={t} surfaceLabel={surfaceLabel} />
          )}
          <span className="text-[10px] text-[color:var(--text-muted)] font-mono tabular-nums">{value.toUpperCase()}</span>
          <span
            className="w-6 h-6 rounded"
            style={{ backgroundColor: value, border: '1px solid var(--bg-overlay)' }}
          />
        </div>
      </button>

      {/* Nudge link — applies the nearest AA-passing lightness. Warning UI is
          fixed high-contrast so it reads even when the theme is broken. */}
      {contrast && !contrast.allPass && t && (
        <div className="flex items-center gap-2 pl-1">
          {canNudge && nudgeHex ? (
            <button
              type="button"
              data-testid={`contrast-nudge-${contrast.token}`}
              onClick={() => onChange(nudgeHex)}
              className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium ${FOCUS_RING}`}
              style={{ backgroundColor: '#1F2937', color: '#93C5FD', border: '1px solid #3B5067' }}
            >
              <span className="w-3 h-3 rounded-sm" style={{ backgroundColor: nudgeHex, border: '1px solid color-mix(in srgb, var(--surface-highlight) 30%, transparent)' }} />
              {t('settings.contrast.nudge')}
            </button>
          ) : (
            <span className="text-[10px]" style={{ color: '#9CA3AF' }}>
              {t('settings.contrast.nudgeUnavailable')}
            </span>
          )}
        </div>
      )}

      {open && (
        <TailwindSwatchPicker
          value={value}
          onChange={onChange}
          hueScope={hueScope}
        />
      )}
    </div>
  );
}

// ─── Custom theme editor — 10 manual tokens + xterm palette preset ──────────

interface UITokenSpec {
  key: Exclude<keyof CustomThemeColors, 'xtermPaletteId' | 'xtermOverrides'>;
  labelKey: string;
  hueScope: 'neutral' | 'color' | 'all';
}

const UI_TOKEN_GROUPS: { label: string; tokens: UITokenSpec[] }[] = [
  {
    label: 'Background',
    tokens: [
      { key: 'bgBase',    labelKey: 'settings.token.bgBase',    hueScope: 'neutral' },
      { key: 'bgSurface', labelKey: 'settings.token.bgSurface', hueScope: 'neutral' },
      { key: 'bgMantle',  labelKey: 'settings.token.bgMantle',  hueScope: 'neutral' },
    ],
  },
  {
    label: 'Text',
    tokens: [
      { key: 'textMain',  labelKey: 'settings.token.textMain',  hueScope: 'neutral' },
      { key: 'textSub',   labelKey: 'settings.token.textSub',   hueScope: 'neutral' },
      { key: 'textMuted', labelKey: 'settings.token.textMuted', hueScope: 'neutral' },
    ],
  },
  {
    label: 'Accents',
    tokens: [
      { key: 'accent',          labelKey: 'settings.token.accent',          hueScope: 'color' },
      { key: 'accentSecondary', labelKey: 'settings.token.accentSecondary', hueScope: 'color' },
      { key: 'success',         labelKey: 'settings.token.success',         hueScope: 'color' },
      { key: 'danger',          labelKey: 'settings.token.danger',          hueScope: 'color' },
      { key: 'warning',         labelKey: 'settings.token.warning',         hueScope: 'color' },
    ],
  },
];

const BASE_ON_OPTIONS: { value: BuiltinThemeId; label: string }[] = [
  { value: 'tint', label: 'Tint' },
  { value: 'zinc', label: 'Zinc' },
  { value: 'graphite', label: 'Graphite' },
  { value: 'paper', label: 'Paper' },
  { value: 'amber-line', label: 'Amber Line' },
  { value: 'mono', label: 'Mono' },
  { value: 'mono-light', label: 'Mono Light' },
  { value: 'amber', label: 'Amber' },
  { value: 'catppuccin-mocha', label: 'Catppuccin' },
  { value: 'stars-and-stripes', label: 'Stars & Stripes' },
  { value: 'red-dynasty', label: 'Red Dynasty' },
  { value: 'nightowl', label: 'Nightowl' },
  { value: 'gruvbox-dark-hard', label: 'Gruvbox Dark Hard' },
  { value: 'void', label: 'Void' },
  { value: 'monochrome', label: 'Monochrome' },
  { value: 'hinomaru', label: 'Hinomaru' },
  { value: 'taegeuk', label: 'Taegeuk' },
];

// Per-token short hint shown under the label. Static English fallback; the
// real label comes from i18n via labelKey. Description keeps it discoverable.
const TOKEN_DESCRIPTIONS: Record<UITokenSpec['key'], string> = {
  bgBase: 'Main window background',
  bgSurface: 'Sidebar / cards / panels',
  bgMantle: 'Headers / recessed areas',
  textMain: 'Primary text',
  textSub: 'Secondary text / labels',
  textMuted: 'Disabled / hints',
  accent: 'Selection / focus / brand',
  accentSecondary: 'Links / info accent',
  success: 'OK / running / complete',
  danger: 'Errors / destructive',
  warning: 'Waiting / caution',
};

// Foreground tokens that get a live WCAG contrast badge (text + accent). The
// other accents (success/danger/warning) are semantic signal colors, not body
// text on a surface, so they're left out of the body-AA check.
const CONTRAST_TOKENS: ReadonlySet<string> = new Set(['textMain', 'textSub', 'textMuted', 'accent']);

// The representative inspect role for each editable token (requirement 6).
// Backgrounds paint a fill ('bg'), the three text tokens paint text ('text'),
// and the four accent/signal tokens paint accent-colored fills/strokes
// ('accent'). The overlay's findTokenForElement keys off these via tokenAttrs
// so a click on a Settings row routes back to the same row.
const TOKEN_INSPECT_ROLE: Record<UITokenSpec['key'], TokenRole> = {
  bgBase: 'bg',
  bgSurface: 'bg',
  bgMantle: 'bg',
  textMain: 'text',
  textSub: 'text',
  textMuted: 'text',
  accent: 'accent',
  accentSecondary: 'accent',
  success: 'accent',
  danger: 'accent',
  warning: 'accent',
};

/**
 * Detect which built-in preset a CustomThemeColors most closely came from, by
 * exact-matching the 10 UI tokens. Returns null when it matches none (fully
 * hand-tuned). Used to label the header and as the per-token "overridden" base.
 * A copy saved before a preset's text tokens were lifted for contrast
 * (PRE_CONTRAST_LIFT_TEXT, any earlier release) still matches that preset, as
 * its legacy variant.
 */
export function detectBaseMatch(colors: CustomThemeColors): { preset: BuiltinThemeId; colors: CustomThemeColors } | null {
  for (const { value } of BASE_ON_OPTIONS) {
    const current = builtinToCustom(value);
    const legacy = PRE_CONTRAST_LIFT_TEXT[value] ?? [];
    for (const preset of [current, ...legacy.map((old) => ({ ...current, ...old }))]) {
      const same = UI_TOKEN_GROUPS.every((g) =>
        g.tokens.every(({ key }) => colors[key].toUpperCase() === preset[key].toUpperCase()),
      );
      if (same) return { preset: value, colors: preset };
    }
  }
  return null;
}

export function detectBasePreset(colors: CustomThemeColors): BuiltinThemeId | null {
  return detectBaseMatch(colors)?.preset ?? null;
}

/**
 * The colours the per-token "overridden" dots compare against: the variant
 * the live colours matched (so an untouched legacy copy shows no overrides),
 * else the chosen preset.
 */
export function baseColorsFor(colors: CustomThemeColors, chosen: BuiltinThemeId): CustomThemeColors {
  return detectBaseMatch(colors)?.colors ?? builtinToCustom(chosen);
}

function CustomThemeEditor() {
  const t = useT();
  const customThemeColors = useStore((s) => s.customThemeColors) ?? DEFAULT_CUSTOM_THEME;
  const setCustomThemeColors = useStore((s) => s.setCustomThemeColors);
  const updateCustomThemeColor = useStore((s) => s.updateCustomThemeColor);
  // Inspect mode (D-hover): the entry button starts point-and-style; the
  // target token (set by an overlay click) tells us which TokenRow to open.
  const enterInspect = useStore((s) => s.enterInspect);
  const inspectTargetToken = useStore((s) => s.inspectTargetToken);

  // The preset the user is comparing against for per-token "overridden" dots.
  // Seeded from an exact match (if the current colors equal a built-in), else
  // catppuccin-mocha. A "Reset to preset…" pick updates both the colors and
  // this base so subsequent edits show as overrides of the new preset.
  const detected = detectBasePreset(customThemeColors);
  const [basePreset, setBasePreset] = useState<BuiltinThemeId>(detected ?? 'catppuccin-mocha');
  // If the live colors exactly match a built-in (e.g. just reseeded), keep the
  // comparison base in sync so nothing reads as "overridden" right after a reset.
  const effectiveBase = detected ?? basePreset;
  const baseColors = useMemo(() => baseColorsFor(customThemeColors, effectiveBase), [customThemeColors, effectiveBase]);
  const baseLabel = BASE_ON_OPTIONS.find((o) => o.value === effectiveBase)?.label ?? effectiveBase;

  // Surface-aware contrast: each text/accent token vs bgBase/bgSurface/bgMantle.
  const reports = useMemo(() => {
    const out: Partial<Record<ForegroundTokenKey, ContrastReport>> = {};
    for (const tok of ['textMain', 'textSub', 'textMuted', 'accent'] as ForegroundTokenKey[]) {
      out[tok] = evaluateToken(tok, customThemeColors);
    }
    return out;
  }, [customThemeColors]);

  // t() returns the key string itself for a missing key, so the `|| bg` fallback
  // was unreachable dead code — t(...) is always truthy. Kept as a plain call.
  const surfaceLabel = (bg: string): string => t(`settings.contrast.surface.${bg}`);

  const onResetToPreset = (id: BuiltinThemeId): void => {
    setBasePreset(id);
    setCustomThemeColors(builtinToCustom(id));
  };

  return (
    <SettingsSection title={t('settings.customTheme')}>

      {/* Point-and-style entry: shrink Settings to a bar and let the user click
          a region on screen to edit its color (D-settings / D-hover). */}
      <button
        type="button"
        data-testid="inspect-start"
        onClick={() => enterInspect()}
        className={`flex items-center gap-2 w-full px-3 py-2 rounded-[5px] text-left transition-colors ${FOCUS_RING}`}
        style={{ backgroundColor: 'var(--surface-fill)', color: 'var(--text-main)', border: '1px solid var(--surface-hairline)' }}
      >
        <span className="inline-flex items-center shrink-0" style={{ color: 'var(--text-sub)' }}>
          {/* Eyedropper-ish target glyph (shares the 14px line-icon grid). */}
          <Icon><circle cx="7" cy="7" r="3" /><line x1="7" y1="1.5" x2="7" y2="3.5" /><line x1="7" y1="10.5" x2="7" y2="12.5" /><line x1="1.5" y1="7" x2="3.5" y2="7" /><line x1="10.5" y1="7" x2="12.5" y2="7" /></Icon>
        </span>
        <span className="text-[12px] font-medium">{t('settings.inspect.start')}</span>
      </button>

      {/* Header: "Custom (based on …)" + Reset-to-preset control */}
      <div
        className="flex items-center justify-between px-3 py-2 rounded-[12px] gap-2"
        style={{ backgroundColor: 'var(--surface-fill)', border: '1px solid var(--surface-hairline)' }}
      >
        <span className="text-[11px] text-[color:var(--text-sub)] truncate" data-testid="custom-theme-based-on">
          {t('settings.theme.basedOn', { preset: baseLabel })}
        </span>
        <select
          className={`text-[13px] rounded-[8px] px-2 py-1 shrink-0 ${FOCUS_RING}`}
          style={{ backgroundColor: 'var(--surface-fill)', color: 'var(--text-main)', border: '1px solid var(--surface-hairline)' }}
          aria-label={t('settings.theme.resetToPreset')}
          data-testid="reset-to-preset-select"
          onChange={(e) => {
            if (e.target.value) onResetToPreset(e.target.value as BuiltinThemeId);
            e.currentTarget.value = '';
          }}
          value=""
        >
          <option value="" disabled>{t('settings.theme.resetToPreset')}</option>
          {BASE_ON_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>{o.label}</option>
          ))}
        </select>
      </div>

      {/* UI token groups (always expanded — only 3-4 tokens each) */}
      {UI_TOKEN_GROUPS.map((group) => (
        <div
          key={group.label}
          className="rounded-[12px] overflow-hidden"
          style={{ backgroundColor: 'var(--surface-fill)', border: '1px solid var(--surface-hairline)' }}
        >
          <div
            className="px-3 py-1.5 text-[13px] font-medium"
            style={{ color: 'var(--text-muted)' }}
          >
            {t(`settings.tokenGroup.${group.label.toLowerCase()}`) || group.label}
          </div>
          <div className="pb-1">
            {group.tokens.map(({ key, labelKey, hueScope }) => {
              const report = CONTRAST_TOKENS.has(key) ? reports[key as ForegroundTokenKey] : undefined;
              const nudge = report ? nudgeForReport(report, customThemeColors) : null;
              const overridden = customThemeColors[key].toUpperCase() !== baseColors[key].toUpperCase();
              // key is one of the 10 UIThemeTokenKeys (UITokenSpec.key excludes
              // only xtermPaletteId/xtermOverrides), so the cast is sound and the
              // role map is exhaustive over exactly these keys.
              const tokenKey = key as UIThemeTokenKey;
              const role = TOKEN_INSPECT_ROLE[key];
              return (
                <TokenRow
                  key={key}
                  label={t(labelKey) || key}
                  description={TOKEN_DESCRIPTIONS[key]}
                  value={customThemeColors[key]}
                  hueScope={hueScope}
                  onChange={(v) => updateCustomThemeColor(key, v)}
                  contrast={report}
                  t={t}
                  surfaceLabel={surfaceLabel}
                  nudgeHex={nudge ? nudge.hex : undefined}
                  overridden={overridden}
                  onResetToBase={() => updateCustomThemeColor(key, baseColors[key])}
                  tokenKey={tokenKey}
                  tokenRole={role}
                  inspectTargeted={isInspectTargetRow(inspectTargetToken, tokenKey)}
                />
              );
            })}
          </div>
        </div>
      ))}

      {/* Terminal palette preset */}
      <div
        className="flex items-center justify-between px-3 py-2 rounded-[12px]"
        style={{ backgroundColor: 'var(--surface-fill)', border: '1px solid var(--surface-hairline)' }}
      >
        <div className="flex flex-col">
          <span className="text-[11px] text-[color:var(--text-sub)]">{t('settings.xtermPalette') || 'Terminal Palette'}</span>
          <span className="text-[10px] text-[color:var(--text-muted)]">
            {t('settings.xtermPaletteDesc') || '16-color ANSI palette for terminal output'}
          </span>
        </div>
        <select
          className={`text-[13px] rounded-[8px] px-2 py-1 ${FOCUS_RING}`}
          style={{ backgroundColor: 'var(--surface-fill)', color: 'var(--text-main)', border: '1px solid var(--surface-hairline)' }}
          value={customThemeColors.xtermPaletteId}
          onChange={(e) => updateCustomThemeColor('xtermPaletteId', e.target.value as XtermPaletteId)}
        >
          {XTERM_PALETTE_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>{o.label}</option>
          ))}
        </select>
      </div>

      {/* Per-slot terminal color overrides on top of the preset */}
      <XtermOverrideEditor />
    </SettingsSection>
  );
}

// ─── xterm per-slot override editor ─────────────────────────────────────────

interface XtermSlotSpec {
  key: keyof XtermThemeColors;
  labelKey: string;
  fallback: string;
}

const XTERM_SLOT_GROUPS: { labelKey: string; fallback: string; slots: XtermSlotSpec[] }[] = [
  {
    labelKey: 'settings.xtermGroup.surface', fallback: 'Surface',
    slots: [
      { key: 'background',          labelKey: 'settings.xtermSlot.background',          fallback: 'Background' },
      { key: 'foreground',          labelKey: 'settings.xtermSlot.foreground',          fallback: 'Foreground' },
      { key: 'cursor',              labelKey: 'settings.xtermSlot.cursor',              fallback: 'Cursor' },
      { key: 'selectionBackground', labelKey: 'settings.xtermSlot.selectionBackground', fallback: 'Selection' },
    ],
  },
  {
    labelKey: 'settings.xtermGroup.ansi', fallback: 'ANSI 8',
    slots: [
      { key: 'black',   labelKey: 'settings.xtermSlot.black',   fallback: 'Black' },
      { key: 'red',     labelKey: 'settings.xtermSlot.red',     fallback: 'Red' },
      { key: 'green',   labelKey: 'settings.xtermSlot.green',   fallback: 'Green' },
      { key: 'yellow',  labelKey: 'settings.xtermSlot.yellow',  fallback: 'Yellow' },
      { key: 'blue',    labelKey: 'settings.xtermSlot.blue',    fallback: 'Blue' },
      { key: 'magenta', labelKey: 'settings.xtermSlot.magenta', fallback: 'Magenta' },
      { key: 'cyan',    labelKey: 'settings.xtermSlot.cyan',    fallback: 'Cyan' },
      { key: 'white',   labelKey: 'settings.xtermSlot.white',   fallback: 'White' },
    ],
  },
  {
    labelKey: 'settings.xtermGroup.ansiBright', fallback: 'ANSI Bright',
    slots: [
      { key: 'brightBlack',   labelKey: 'settings.xtermSlot.brightBlack',   fallback: 'Bright Black' },
      { key: 'brightRed',     labelKey: 'settings.xtermSlot.brightRed',     fallback: 'Bright Red' },
      { key: 'brightGreen',   labelKey: 'settings.xtermSlot.brightGreen',   fallback: 'Bright Green' },
      { key: 'brightYellow',  labelKey: 'settings.xtermSlot.brightYellow',  fallback: 'Bright Yellow' },
      { key: 'brightBlue',    labelKey: 'settings.xtermSlot.brightBlue',    fallback: 'Bright Blue' },
      { key: 'brightMagenta', labelKey: 'settings.xtermSlot.brightMagenta', fallback: 'Bright Magenta' },
      { key: 'brightCyan',    labelKey: 'settings.xtermSlot.brightCyan',    fallback: 'Bright Cyan' },
      { key: 'brightWhite',   labelKey: 'settings.xtermSlot.brightWhite',   fallback: 'Bright White' },
    ],
  },
];

function XtermOverrideEditor() {
  const t = useT();
  const customThemeColors = useStore((s) => s.customThemeColors) ?? DEFAULT_CUSTOM_THEME;
  const setXtermOverride = useStore((s) => s.setXtermOverride);
  const clearXtermOverrides = useStore((s) => s.clearXtermOverrides);
  const [expanded, setExpanded] = useState(false);
  // Inspect terminal-target reaction (D-terminal): a click on the terminal area
  // sets inspectXtermTarget to 'background' | 'foreground'. When that happens we
  // expand this section and flash the matching surface slot so the user lands
  // on the right swatch. Tracked locally for the flash; the expand is the
  // testable unit (jsdom can't verify scroll/flash visuals → dogfood).
  const inspectXtermTarget = useStore((s) => s.inspectXtermTarget);
  const flashRowRef = useRef<HTMLDivElement>(null);
  const [flashSlot, setFlashSlot] = useState<'background' | 'foreground' | null>(null);

  useEffect(() => {
    if (!inspectXtermTarget) return;
    setExpanded(true);
    setFlashSlot(inspectXtermTarget);
    // Defer scroll until the section has rendered its now-expanded body.
    const raf = window.requestAnimationFrame(() => {
      flashRowRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    });
    const id = window.setTimeout(() => setFlashSlot(null), 900);
    return () => { window.cancelAnimationFrame(raf); window.clearTimeout(id); };
  }, [inspectXtermTarget]);

  const presetId = (customThemeColors.xtermPaletteId as XtermPaletteId);
  const preset = XTERM_PALETTES[presetId] ?? XTERM_PALETTES['catppuccin-mocha'];
  const overrides = customThemeColors.xtermOverrides ?? {};
  const overrideCount = Object.keys(overrides).length;

  return (
    <div
      className="rounded-[12px] overflow-hidden"
      style={{ backgroundColor: 'var(--surface-fill)', border: '1px solid var(--surface-hairline)' }}
    >
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
        className={`w-full flex items-center justify-between px-3 py-2 text-left hover:bg-[color:var(--bg-surface)] transition-colors ${FOCUS_RING}`}
      >
        <div className="flex flex-col">
          <span className="text-[11px] text-[color:var(--text-sub)]">
            {t('settings.xtermOverrides') || 'Customize terminal colors'}
          </span>
          <span className="text-[10px] text-[color:var(--text-muted)]">
            {overrideCount > 0
              ? (t('settings.xtermOverridesActive') || `${overrideCount} slot(s) overriding preset`).replace('{n}', String(overrideCount))
              : (t('settings.xtermOverridesIdle') || 'Override individual ANSI colors on top of the preset')}
          </span>
        </div>
        <span
          className="text-[color:var(--text-muted)] transition-transform shrink-0"
          style={{ transform: expanded ? 'rotate(90deg)' : 'none' }}
        >
          <IconChevron />
        </span>
      </button>

      {expanded && (
        <div className="pb-1">
          {XTERM_SLOT_GROUPS.map((group) => (
            <div key={group.labelKey}>
              <div
                className="px-3 py-1 text-[13px] font-medium"
                style={{ color: 'var(--text-muted)' }}
              >
                {t(group.labelKey) || group.fallback}
              </div>
              {group.slots.map(({ key, labelKey, fallback }) => {
                const overrideVal = overrides[key];
                const effective = overrideVal ?? preset[key];
                const isOverridden = typeof overrideVal === 'string';
                // The inspect terminal-target highlights exactly the background /
                // foreground surface slot it resolved to (D-terminal v1).
                const isFlashed = flashSlot === key;
                return (
                  <div
                    key={key}
                    ref={isFlashed ? flashRowRef : undefined}
                    data-testid={`xterm-slot-${key}`}
                    className="flex items-center gap-2 px-3 py-1.5 hover:bg-[color:var(--bg-surface)] transition-colors rounded"
                    style={isFlashed ? { boxShadow: '0 0 0 2px var(--accent-blue)' } : undefined}
                  >
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="text-[11px] text-[color:var(--text-sub)] truncate">
                          {t(labelKey) || fallback}
                        </span>
                        {isOverridden && (
                          <Badge>
                            {t('settings.xtermSlotOverridden') || 'custom'}
                          </Badge>
                        )}
                      </div>
                      <span className="text-[10px] text-[color:var(--text-muted)] font-mono tabular-nums">{effective.toUpperCase()}</span>
                    </div>
                    <span
                      className="w-5 h-5 rounded shrink-0"
                      style={{ backgroundColor: effective, border: '1px solid var(--bg-overlay)' }}
                    />
                    <input
                      type="color"
                      value={effective}
                      onChange={(e) => setXtermOverride(key, e.target.value)}
                      className="w-6 h-6 rounded cursor-pointer shrink-0"
                      style={{ backgroundColor: 'transparent' }}
                    />
                    {isOverridden && (
                      <button
                        type="button"
                        onClick={() => setXtermOverride(key, null)}
                        className={`inline-flex items-center text-[color:var(--text-subtle)] hover:text-[color:var(--accent-red)] transition-colors shrink-0 rounded ${FOCUS_RING}`}
                        title={t('settings.xtermSlotReset') || 'Reset to preset'}
                        aria-label={t('settings.xtermSlotReset') || 'Reset to preset'}
                      >
                        <Icon size={12}><path d="M11.5 4.2A5 5 0 1 0 12 7" /><polyline points="11.8,1.5 11.8,4.4 8.9,4.4" /></Icon>
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          ))}
          {overrideCount > 0 && (
            <div className="px-3 py-2 flex justify-end">
              <button
                type="button"
                onClick={clearXtermOverrides}
                className="px-2 py-1 rounded text-[10px] font-medium transition-colors"
                style={{ backgroundColor: 'var(--surface-fill)', color: 'var(--accent-red)', border: '1px solid var(--surface-hairline)' }}
              >
                {t('settings.xtermResetAll') || 'Reset all to preset'}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ─── Theme preview thumbnail ─────────────────────────────────────────────────

/**
 * A miniature "fake app slice" rendered from a theme's REAL derived palette —
 * deriveBuiltinPalette(id) for built-ins, deriveFullPalette(customThemeColors)
 * for custom — so every card previews the exact colors that theme ships instead
 * of an abstract dot cluster or a hand-maintained tuple. Because the custom
 * card's palette is derived on each render, it tracks the user's live edits.
 */
function ThemeThumbnail({ palette, look }: { palette: FullCssPalette; look?: ThemeStyle }) {
  // A miniature of the window in this theme: a sidebar with a selected row
  // (drawn the theme's way — fill, fill + ring, or a left bar), a sample of
  // its UI face, and a chip with its radius. Older themes without style
  // knobs draw the plain fill.
  const selectionFill = look?.selectionFill ?? palette.bgSurface;
  const ring = look?.selection === 'fill-ring'
    ? `inset 0 0 0 1px ${look.selectionRing ?? look.stroke ?? palette.textMuted}`
    : look?.selection === 'left-bar' ? `inset 2px 0 0 ${palette.accent}` : 'none';
  const chipRadius = Math.min(look?.chipRadius ?? 6, 999);
  return (
    <div
      className="w-full flex gap-1.5 p-1.5"
      style={{ height: 64, backgroundColor: palette.bgBase, fontFamily: look?.uiFont }}
      aria-hidden="true"
    >
      <div className="flex flex-col gap-1 rounded p-1" style={{ width: '42%', backgroundColor: palette.bgMantle }}>
        <span className="rounded-full" style={{ height: 3, width: '70%', backgroundColor: palette.textMuted }} />
        <span
          className="rounded-sm"
          style={{ height: 10, width: '100%', backgroundColor: selectionFill, boxShadow: ring }}
        />
        <span className="rounded-full" style={{ height: 3, width: '55%', backgroundColor: palette.textSub }} />
      </div>
      <div className="flex flex-1 flex-col gap-1 min-w-0">
        <span className="text-[13px] leading-none font-semibold" style={{ color: palette.textMain }}>Aa</span>
        <span className="rounded-full" style={{ height: 3, width: '80%', backgroundColor: palette.textSub }} />
        <div className="mt-auto flex items-center gap-1">
          <span style={{ height: 9, width: 22, borderRadius: chipRadius, backgroundColor: palette.bgSurface }} />
          <span className="rounded-full shrink-0" style={{ width: 5, height: 5, backgroundColor: palette.accent }} />
          <span className="rounded-full shrink-0 ml-auto" style={{ width: 5, height: 5, backgroundColor: palette.accentGreen }} />
          <span className="rounded-full shrink-0" style={{ width: 5, height: 5, backgroundColor: palette.accentRed }} />
        </div>
      </div>
    </div>
  );
}

// Live-preview sample for the font picker. Mixes Latin, Hangul, and the
// 0/O · 1/l pairs that monospace fonts disambiguate — so the user instantly
// sees whether their chosen font has fixed-width CJK glyphs (the whole point
// of issue #147) and is actually monospaced. Not translated: it is a glyph
// demo, not prose.
const FONT_PREVIEW_SAMPLE = 'AaBb 한글 漢字 0O 1l {}';

/**
 * Font-family picker: a custom combobox for installed fonts, plus an explicit
 * "custom font" mode for typing any family name by hand.
 *
 * Native `<input list>`+`<datalist>` was rejected: the browser filters the
 * datalist by the input's *current value*, so re-opening a chosen field shows
 * only that one item — the opposite of a dropdown. This combobox opens the FULL
 * installed-font list on click regardless of the current value, filters only
 * once the user types, and renders each option *in its own font* so a mixed-mono
 * font's CJK glyphs are visible before selection (the point of issue #147).
 *
 * Recommended seed fonts that are NOT installed on this machine are greyed and
 * tagged "not installed" — otherwise several of them render identically via the
 * fallback chain and look like duplicates.
 *
 * A separate "custom" row drops the field into free-text mode for a not-yet-
 * enumerated family (e.g. JetBrainsMonoHangul): the dropdown collapses, the user
 * types a name, and Apply/Enter commits it. The store setter sanitizes the
 * value, and `terminalFontFamilyCss` sanitizes again at every render site, so
 * nothing here needs to guard the CSS string.
 */
function FontFamilyField() {
  const t = useT();
  const terminalFontFamily = useStore((s) => s.terminalFontFamily);
  const setTerminalFontFamily = useStore((s) => s.setTerminalFontFamily);
  const [systemFonts, setSystemFonts] = useState<string[]>([]);

  // Combobox state. `open` = dropdown visible. `query` = text typed since
  // opening — empty right after opening, so the list shows EVERYTHING until the
  // user searches. `highlight` drives keyboard nav. `custom`/`customText` are
  // the separate free-text entry mode, kept apart so the dropdown (selects
  // installed fonts) and custom entry (types any name) never fight.
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [highlight, setHighlight] = useState(-1);
  const [custom, setCustom] = useState(false);
  const [customText, setCustomText] = useState('');
  const listRef = useRef<HTMLUListElement>(null);
  const customRef = useRef<HTMLInputElement>(null);

  // Fetch installed fonts once when the field mounts. Best-effort: an empty
  // result (non-Windows, enumeration failed) just means no suggestions — the
  // custom-entry mode still lets the user type any name. Mirrors shell.list.
  useEffect(() => {
    let cancelled = false;
    window.electronAPI.fonts
      .list()
      .then((fonts) => {
        if (!cancelled) setSystemFonts(fonts);
      })
      .catch(() => {
        if (!cancelled) setSystemFonts([]);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Seed the suggestion list with the four curated fonts, then merge in the
  // system fonts (deduped, seeds first so the recommended options lead).
  const suggestions = useMemo(() => {
    const seeds = FONT_FAMILY_OPTIONS.map((o) => o.value);
    const seen = new Set(seeds);
    const merged = [...seeds];
    for (const f of systemFonts) {
      if (!seen.has(f)) {
        seen.add(f);
        merged.push(f);
      }
    }
    return merged;
  }, [systemFonts]);

  // Installed-state lookup. Only meaningful once enumeration returned something:
  // an empty systemFonts means "couldn't enumerate" (non-Windows, spawn failed),
  // NOT "everything is uninstalled" — so don't grey anything in that case.
  const installedSet = useMemo(() => new Set(systemFonts), [systemFonts]);
  const knowInstalled = systemFonts.length > 0;
  const isInstalled = useCallback(
    // Bundled fonts always render (shipped via @font-face), so treat them as
    // available regardless of OS enumeration.
    (f: string) => BUNDLED_FONTS.has(f) || !knowInstalled || installedSet.has(f),
    [knowInstalled, installedSet],
  );

  // Empty query (just opened) → show everything; once the user types →
  // substring-filter.
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (q === '') return suggestions;
    return suggestions.filter((f) => f.toLowerCase().includes(q));
  }, [suggestions, query]);

  // Closed → show the committed font. Open → show the live query (blank right
  // after opening). The live preview tracks the highlighted option while
  // navigating, else the committed font.
  const displayValue = open ? query : terminalFontFamily;
  const previewTarget = highlight >= 0 && filtered[highlight] ? filtered[highlight] : terminalFontFamily;

  const openList = useCallback(() => {
    setOpen(true);
    setQuery('');
    setHighlight(-1);
  }, []);
  const closeReset = useCallback(() => {
    setOpen(false);
    setQuery('');
    setHighlight(-1);
  }, []);
  const selectFont = useCallback(
    (f: string) => {
      setTerminalFontFamily(f);
      closeReset();
    },
    [setTerminalFontFamily, closeReset],
  );

  const enterCustom = useCallback(() => {
    setOpen(false);
    setQuery('');
    setHighlight(-1);
    setCustomText(terminalFontFamily);
    setCustom(true);
  }, [terminalFontFamily]);
  const exitCustom = useCallback(() => {
    setCustom(false);
    setCustomText('');
  }, []);
  const applyCustom = useCallback(() => {
    const v = customText.trim();
    if (v !== '') setTerminalFontFamily(v);
    exitCustom();
  }, [customText, setTerminalFontFamily, exitCustom]);

  // Focus the custom input when entering custom mode.
  useEffect(() => {
    if (custom) customRef.current?.focus();
  }, [custom]);

  // Keep the highlighted row in view during keyboard navigation.
  useEffect(() => {
    if (highlight < 0 || !listRef.current) return;
    (listRef.current.children[highlight] as HTMLElement | undefined)?.scrollIntoView({ block: 'nearest' });
  }, [highlight]);

  // ─── Custom free-text entry mode ──────────────────────────────────────────
  if (custom) {
    return (
      <div className="flex flex-col items-end gap-1.5">
        <div className="flex items-center gap-1" style={{ minWidth: 180 }}>
          <input
            ref={customRef}
            type="text"
            value={customText}
            onChange={(e) => setCustomText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                applyCustom();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                exitCustom();
              }
            }}
            aria-label={t('settings.fontFamily')}
            placeholder={t('settings.fontCustomPlaceholder')}
            spellCheck={false}
            autoComplete="off"
            className="ui-input settings-input font-mono flex-1"
            style={{ minWidth: 120 }}
          />
          <UiButton
            variant="icon"
            onClick={applyCustom}
            aria-label={t('settings.fontApply')}
            title={t('settings.fontApply')}
            className="shrink-0"
          >
            <IconCheck size={12} />
          </UiButton>
          <UiButton
            variant="icon"
            onClick={exitCustom}
            aria-label={t('settings.fontCancel')}
            title={t('settings.fontCancel')}
            className="shrink-0"
          >
            <IconX size={12} />
          </UiButton>
        </div>
        <div
          className="text-xs rounded-md px-2 py-1 w-full text-right truncate"
          style={{
            fontFamily: terminalFontFamilyCss(customText),
            color: 'var(--text-sub)',
            border: '1px solid var(--surface-hairline)',
            minWidth: 180,
          }}
          aria-hidden="true"
        >
          {FONT_PREVIEW_SAMPLE}
        </div>
      </div>
    );
  }

  // ─── Dropdown (installed-font selection) mode ─────────────────────────────
  return (
    <div className="relative flex flex-col items-end gap-1.5">
      <div className="relative" style={{ minWidth: 180 }}>
        <input
          type="text"
          role="combobox"
          aria-expanded={open}
          aria-controls="terminal-font-listbox"
          aria-autocomplete="list"
          value={displayValue}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
            setHighlight(-1);
          }}
          onMouseDown={() => {
            // Toggle on click so a second click closes; opening always shows the
            // full list (openList resets the query state).
            if (open) closeReset();
            else openList();
          }}
          onBlur={() => {
            // Tab-out / click-away just closes and keeps the stored value.
            // Typing here only filters — committing a not-installed name is the
            // custom mode's job. Option clicks use onMouseDown+preventDefault, so
            // they fire first and this is skipped.
            closeReset();
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              if (!open) return openList();
              setHighlight((h) => Math.min(h + 1, filtered.length - 1));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setHighlight((h) => Math.max(h - 1, 0));
            } else if (e.key === 'Enter') {
              e.preventDefault();
              // Highlighted row first; else the sole/first filtered match.
              if (highlight >= 0 && filtered[highlight]) selectFont(filtered[highlight]);
              else if (filtered.length > 0) selectFont(filtered[0]);
              else closeReset();
              e.currentTarget.blur();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              closeReset();
              e.currentTarget.blur();
            }
          }}
          aria-label={t('settings.fontFamily')}
          // Open + blank → hint the current font so it stays visible while the
          // field is cleared for browsing; closed → the normal placeholder.
          placeholder={open && terminalFontFamily ? terminalFontFamily : t('settings.fontFamilyPlaceholder')}
          spellCheck={false}
          autoComplete="off"
          className="ui-input settings-input font-mono w-full"
          style={{ paddingRight: 28 }}
        />
        {/* Chevron affordance — signals this is a dropdown, not a plain field. */}
        <span
          className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 inline-flex"
          style={{ color: 'var(--text-sub)' }}
          aria-hidden="true"
        >
          <Icon size={12}><polyline points="3.5,5.5 7,9 10.5,5.5" /></Icon>
        </span>
        {open && (
          <ul
            ref={listRef}
            id="terminal-font-listbox"
            role="listbox"
            className="absolute right-0 z-50 mt-1 max-h-60 w-full overflow-y-auto rounded-[10px] p-1"
            style={{
              backgroundColor: 'var(--bg-base)',
              border: '1px solid var(--surface-hairline)',
              boxShadow: 'var(--surface-shadow)',
            }}
          >
            {filtered.map((f, i) => {
              const isCurrent = f === terminalFontFamily;
              const isHi = i === highlight;
              const installed = isInstalled(f);
              return (
                <li
                  key={f}
                  role="option"
                  aria-selected={isCurrent}
                  // preventDefault keeps input focus so onBlur doesn't fire and
                  // clobber the selection before onMouseDown runs.
                  onMouseDown={(e) => {
                    e.preventDefault();
                    selectFont(f);
                  }}
                  onMouseEnter={() => setHighlight(i)}
                  className="flex items-center justify-between gap-2 px-2 py-1.5 text-xs cursor-pointer rounded-[6px]"
                  style={{
                    // Greyed when not installed (renders via fallback anyway).
                    fontFamily: terminalFontFamilyCss(f),
                    color: installed ? 'var(--text-main)' : 'var(--text-muted)',
                    backgroundColor: isHi ? 'var(--surface-fill-hover)' : 'transparent',
                  }}
                >
                  <span className="truncate">{f}</span>
                  <span className="flex items-center gap-1 shrink-0">
                    {!installed && (
                      <span className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                        {t('settings.fontNotInstalled')}
                      </span>
                    )}
                    {isCurrent && (
                      <span className="inline-flex" style={{ color: 'var(--text-main)' }} aria-hidden="true">
                        <IconCheck size={12} />
                      </span>
                    )}
                  </span>
                </li>
              );
            })}
            {filtered.length === 0 && (
              <li className="px-2 py-1 text-xs" style={{ color: 'var(--text-muted)' }} aria-disabled="true">
                —
              </li>
            )}
            {/* Sticky entry point into free-text custom mode. */}
            <li
              role="option"
              aria-selected={false}
              onMouseDown={(e) => {
                e.preventDefault();
                enterCustom();
              }}
              className="sticky bottom-0 flex items-center gap-1.5 px-2 py-1.5 text-xs cursor-pointer border-t"
              style={{
                backgroundColor: 'var(--bg-base)',
                borderColor: 'var(--surface-hairline)',
                color: 'var(--text-main)',
              }}
            >
              <span aria-hidden="true" className="inline-flex"><IconPlus size={12} /></span>
              <span>{t('settings.fontCustom')}</span>
            </li>
          </ul>
        )}
      </div>
      {/* Live preview — renders the sample in the highlighted/current font so
          Hangul + mono glyphs are visible before committing. */}
      <div
        className="text-xs rounded-md px-2 py-1 w-full text-right truncate"
        style={{
          fontFamily: terminalFontFamilyCss(previewTarget),
          color: 'var(--text-sub)',
          border: '1px solid var(--surface-hairline)',
          minWidth: 180,
        }}
        aria-hidden="true"
      >
        {FONT_PREVIEW_SAMPLE}
      </div>
    </div>
  );
}

/**
 * The window glass row. Without a material (Windows before 11 22H2) it reads
 * Off with every level disabled and says why. When the theme keeps the
 * window opaque on Windows (`themeBlocked`), the levels stay enabled on the
 * user's saved level, which applies again on a theme that can keep glass,
 * and the description says why nothing shows.
 */
export function WindowGlassSetting({
  supported,
  themeBlocked = false,
  value,
  onChange,
}: {
  supported: boolean;
  themeBlocked?: boolean;
  value: WindowGlassLevel;
  onChange: (level: WindowGlassLevel) => void;
}) {
  const t = useT();
  const description = !supported
    ? t('settings.windowGlassUnsupported')
    : themeBlocked ? t('settings.windowGlassThemeOpaque') : t('settings.windowGlassDesc');
  return (
    <SettingRow
      id="windowglass"
      label={t('settings.windowGlass')}
      description={description}
    >
      <SegmentedControl
        value={supported ? value : 'off'}
        onValueChange={onChange}
        options={[
          { value: 'off', label: t('settings.windowGlassOff'), disabled: !supported },
          { value: 'soft', label: t('settings.windowGlassSoft'), disabled: !supported },
          { value: 'clear', label: t('settings.windowGlassClear'), disabled: !supported },
        ]}
      />
    </SettingRow>
  );
}

export function ChromePresetActionsView({
  onApply,
}: {
  onApply: (preset: ChromePreset) => void;
}) {
  const t = useT();

  return (
    <div
      role="group"
      aria-label={t('settings.chromePreset')}
      className="flex shrink-0 items-center gap-2"
    >
      <Button
        type="button"
        variant="secondary"
        onClick={() => onApply('minimal')}
        data-chrome-preset="minimal"
      >
        {t('settings.chromePresetMinimal')}
      </Button>
      <Button
        type="button"
        variant="secondary"
        onClick={() => onApply('standard')}
        data-chrome-preset="standard"
      >
        {t('settings.chromePresetStandard')}
      </Button>
    </div>
  );
}

function TabAppearance() {
  const t = useT();
  // The OS's own name for its file manager, as the sidebar button says it.
  const explorerButtonLabelKey = catalogKeysOn('sidebarexplorerbutton', window.electronAPI?.platform).labelKey;
  const sidebarPosition = useStore((s) => s.sidebarPosition);
  const sidebarSortMode = useStore((s) => s.sidebarSortMode);
  const setSidebarSortMode = useStore((s) => s.setSidebarSortMode);
  const sidebarShowExplorerButton = useStore((s) => s.sidebarShowExplorerButton);
  const setSidebarShowExplorerButton = useStore((s) => s.setSidebarShowExplorerButton);
  const sidebarShowCopyInfoButton = useStore((s) => s.sidebarShowCopyInfoButton);
  const setSidebarShowCopyInfoButton = useStore((s) => s.setSidebarShowCopyInfoButton);
  const sidebarShowPorts = useStore((s) => s.sidebarShowPorts);
  const setSidebarShowPorts = useStore((s) => s.setSidebarShowPorts);
  const sidebarShowPaneCoordinates = useStore((s) => s.sidebarShowPaneCoordinates);
  const setSidebarShowPaneCoordinates = useStore((s) => s.setSidebarShowPaneCoordinates);
  const attentionBlink = useStore((s) => s.attentionBlink);
  const setAttentionBlink = useStore((s) => s.setAttentionBlink);
  const attentionBlinkRemindMs = useStore((s) => s.attentionBlinkRemindMs);
  const setAttentionBlinkRemindMs = useStore((s) => s.setAttentionBlinkRemindMs);
  const attentionBlinkFinished = useStore((s) => s.attentionBlinkFinished);
  const windowGlass = useStore((s) => s.windowGlass);
  const setWindowGlass = useStore((s) => s.setWindowGlass);
  const glassSupported = windowGlassSupported();
  const windowGlassEffective = useStore((s) => s.windowGlassEffective);
  const glassThemeBlocked = themeBlocksWindowGlass(window.electronAPI?.platform, windowGlass, windowGlassEffective);
  const setAttentionBlinkFinished = useStore((s) => s.setAttentionBlinkFinished);
  const workspaceSettleIdleDays = useStore((s) => s.workspaceSettle.idleDays);
  const fleetLayout = useStore((s) => s.fleetLayout);
  const setFleetLayout = useStore((s) => s.setFleetLayout);
  const promptCacheTtl = useStore((s) => s.promptCacheTtlMinutes);
  const setPromptCacheTtl = useStore((s) => s.setPromptCacheTtlMinutes);
  const setSidebarPosition = useStore((s) => s.setSidebarPosition);
  const multiviewArrangement = useStore((s) => s.multiviewArrangement);
  const setMultiviewArrangement = useStore((s) => s.setMultiviewArrangement);

  const paneActionsVisible = useStore((s) => s.paneActionsVisible);
  const setPaneActionsVisible = useStore((s) => s.setPaneActionsVisible);
  const chatViewEnabled = useStore((s) => s.chatViewEnabled);
  const setChatViewEnabled = useStore((s) => s.setChatViewEnabled);
  const titlebarClockVisible = useStore((s) => s.titlebarClockVisible);
  const setTitlebarClockVisible = useStore((s) => s.setTitlebarClockVisible);
  const titlebarVitalsAlwaysVisible = useStore((s) => s.titlebarVitalsAlwaysVisible);
  const setTitlebarVitalsAlwaysVisible = useStore((s) => s.setTitlebarVitalsAlwaysVisible);
  const paneNewTerminalButton = useStore((s) => s.paneNewTerminalButton);
  const setPaneNewTerminalButton = useStore((s) => s.setPaneNewTerminalButton);
  const applyChromePreset = useStore((s) => s.applyChromePreset);
  const pushToast = useStore((s) => s.pushToast);

  const applyChromePresetWithFeedback = (preset: ChromePreset) => {
    applyChromePreset(preset);
    pushToast({ level: 'info', message: t('settings.chromePresetApplied') });
  };

  // UI scale (#822) — whole-interface zoom, applied to main via window:setUiScale.
  const uiScale = useStore((s) => s.uiScale);
  const setUiScale = useStore((s) => s.setUiScale);

  const currentTheme = useStore((s) => s.theme);
  const chooseTheme = useStore((s) => s.chooseTheme);
  const themeMode = useStore((s) => s.themeMode);
  const setThemeMode = useStore((s) => s.setThemeMode);
  const lightTheme = useStore((s) => s.lightTheme);
  const darkTheme = useStore((s) => s.darkTheme);
  // Live custom-theme colors drive the `custom` card's thumbnail so it always
  // reflects the user's real palette (not a frozen snapshot). Null before the
  // user has ever customized → fall back to the default custom theme.
  const customThemeColors = useStore((s) => s.customThemeColors) ?? DEFAULT_CUSTOM_THEME;

  // wmux's own looks (the ones with a THEME_STYLES entry) lead the grid; every
  // other built-in theme and Custom follow under a second heading, each group
  // in THEME_OPTIONS order.
  const lookOptions = THEME_OPTIONS.filter(({ value }) => value in THEME_STYLES);
  const moreOptions = THEME_OPTIONS.filter(({ value }) => !(value in THEME_STYLES));
  // System mode's two slots each list the themes of their own polarity.
  // The slot's own theme always stays listed (a Custom theme can change
  // polarity after it was picked).
  const slotOptions = (polarity: 'light' | 'dark', current: string) =>
    THEME_OPTIONS.filter(({ value }) => value === current || themePolarity(value, customThemeColors) === polarity);
  const renderThemeCard = ({ value, label }: (typeof THEME_OPTIONS)[number]) => {
    const selected = currentTheme === value;
    const palette = value === 'custom'
      ? deriveFullPalette(customThemeColors)
      : deriveBuiltinPalette(value as BuiltinThemeId);
    return (
      <button
        key={value}
        type="button"
        onClick={() => chooseTheme(value)}
        role="radio"
        aria-checked={selected}
        aria-label={label}
        className={`settings-theme-card ${FOCUS_RING}`}
      >
        <ThemeThumbnail palette={palette} look={value === 'custom' ? undefined : THEME_STYLES[value as BuiltinThemeId]} />
        <div
          className="flex items-center justify-between gap-1 px-2.5 py-1.5"
          style={{
            backgroundColor: palette.bgMantle,
            color: selected ? palette.textMain : palette.textSub,
            fontFamily: value === 'custom' ? undefined : THEME_STYLES[value as BuiltinThemeId]?.uiFont,
          }}
        >
          <span className="text-[13px] truncate">{label}</span>
          {selected && (
            <span className="shrink-0 inline-flex" style={{ color: palette.textMain }} aria-hidden="true">
              <IconCheck size={12} />
            </span>
          )}
        </div>
      </button>
    );
  };

  return (
    <div className="settings-page">
      {/* Theme — visual cards on the surface radii and hairlines. Selection is
          a neutral outline + check, never steel (steel is focus only). */}
      <section data-setting-id="theme" className="settings-section scroll-mt-4">
        <div className="settings-section-head">
          <h3 className="ui-group-label settings-section-title">{t('settings.theme')}</h3>
        </div>
        {/* Light, Dark, or System (follow the OS). In System mode the two
            slots pick what each OS appearance shows; a card fills the slot of
            its own polarity (themeMode.ts). */}
        <div className="ui-group settings-theme-mode">
          <SettingRow id="thememode" label={t('settings.themeMode')} description={t('settings.themeModeDesc')}>
            <SegmentedControl
              value={themeMode}
              onValueChange={setThemeMode}
              ariaLabel={t('settings.themeMode')}
              options={[
                { value: 'light', label: t('settings.themeModeLight') },
                { value: 'dark', label: t('settings.themeModeDark') },
                { value: 'system', label: t('settings.themeModeSystem') },
              ]}
              data-testid="theme-mode"
            />
          </SettingRow>
          {themeMode === 'system' && (
            <>
              <SettingRow id="lighttheme" label={t('settings.lightTheme')}>
                <SettingSelect value={lightTheme} onChange={chooseTheme} options={slotOptions('light', lightTheme)} label={t('settings.lightTheme')} />
              </SettingRow>
              <SettingRow id="darktheme" label={t('settings.darkTheme')}>
                <SettingSelect value={darkTheme} onChange={chooseTheme} options={slotOptions('dark', darkTheme)} label={t('settings.darkTheme')} />
              </SettingRow>
            </>
          )}
        </div>
        <div className="flex flex-col gap-3" role="radiogroup" aria-label={t('settings.theme')}>
          <div className="grid grid-cols-3 gap-3" data-theme-group="looks">
            {lookOptions.map(renderThemeCard)}
          </div>
          <h4 className="ui-group-label settings-section-title settings-theme-more">{t('settings.theme.more')}</h4>
          <div className="grid grid-cols-3 gap-3" data-theme-group="more">
            {moreOptions.map(renderThemeCard)}
          </div>
        </div>
      </section>

      {/* Custom theme editor — shown when custom theme selected */}
      {currentTheme === 'custom' && <CustomThemeEditor />}

      <SettingsSection title={t('settings.sectionInterface')}>
        <SettingRow id="uiscale" label={t('settings.uiScale')} description={t('settings.uiScaleDesc')}>
          <div className="flex items-center gap-2">
            <input
              type="range"
              min={0.8}
              max={1.6}
              step={0.05}
              value={uiScale}
              onChange={(e) => setUiScale(Number(e.target.value))}
              aria-label={t('settings.uiScale')}
              className={`settings-range ${FOCUS_RING}`}
            />
            <span className="settings-range-value">
              {Math.round(uiScale * 100)}%
            </span>
          </div>
        </SettingRow>
        {/* The window material exists on macOS and on Windows 11 22H2+.
            On older Windows the row stays, read as Off and disabled with the
            reason, so nobody picks a level that changes nothing. Linux has
            no material and no row. */}
        {(window.electronAPI?.platform === 'darwin' || window.electronAPI?.platform === 'win32') && (
          <WindowGlassSetting supported={glassSupported} themeBlocked={glassThemeBlocked} value={windowGlass} onChange={setWindowGlass} />
        )}
        <SettingRow id="chrome" label={t('settings.chromePreset')} description={t('settings.chromePresetDesc')}>
          <ChromePresetActionsView onApply={applyChromePresetWithFeedback} />
        </SettingRow>
        {/* Off by default — the OS draws a clock already, and a permanent
            reading in the titlebar is the dead gauge DESIGN.md rules out. */}
        <SettingRow label={t('settings.titlebarClock')} description={t('settings.titlebarClockDesc')}>
          <Toggle
            checked={titlebarClockVisible}
            onChange={setTitlebarClockVisible}
            label={t('settings.titlebarClock')}
          />
        </SettingRow>
        {/* Off by default for the same reason: memory and CPU otherwise appear
            only when memory is worth interrupting for. */}
        <SettingRow id="titlebarvitals" label={t('settings.titlebarVitals')} description={t('settings.titlebarVitalsDesc')}>
          <Toggle
            checked={titlebarVitalsAlwaysVisible}
            onChange={setTitlebarVitalsAlwaysVisible}
            label={t('settings.titlebarVitals')}
          />
        </SettingRow>
      </SettingsSection>

      <SettingsSection title={t('settings.sectionSidebar')}>
        <SettingRow id="sidebarpos" label={t('settings.sidebarPosition')} description={t('settings.sidebarPositionDesc')}>
          <SegmentedControl
            value={sidebarPosition}
            onValueChange={setSidebarPosition}
            options={[
              { value: 'left', label: t('settings.sidebarLeft') },
              { value: 'right', label: t('settings.sidebarRight') },
            ]}
          />
        </SettingRow>
        {/* Manual by default on purpose: a list that reorders itself under the
            user's eyes costs more than the scan it saves. #1481 adds "Recent
            activity" beside needs-you-first; the row id stays for deep links. */}
        <SettingRow
          id="sidebarattention"
          label={t('settings.sidebarSort')}
          description={t('settings.sidebarSortDesc')}
        >
          <SegmentedControl
            value={sidebarSortMode}
            onValueChange={setSidebarSortMode}
            options={[
              { value: 'attention', label: t('settings.sidebarSortAttention') },
              { value: 'manual', label: t('settings.sidebarSortManual') },
              { value: 'recent', label: t('settings.sidebarSortRecent') },
            ]}
          />
        </SettingRow>
        <SettingRow id="sidebarexplorerbutton" label={t(explorerButtonLabelKey)} description={t('settings.sidebarShowExplorerButtonDesc')}>
          <Toggle
            checked={sidebarShowExplorerButton}
            onChange={setSidebarShowExplorerButton}
            label={t(explorerButtonLabelKey)}
          />
        </SettingRow>
        <SettingRow id="sidebarcopyinfobutton" label={t('settings.sidebarShowCopyInfoButton')} description={t('settings.sidebarShowCopyInfoButtonDesc')}>
          <Toggle
            checked={sidebarShowCopyInfoButton}
            onChange={setSidebarShowCopyInfoButton}
            label={t('settings.sidebarShowCopyInfoButton')}
          />
        </SettingRow>
        <SettingRow id="sidebarports" label={t('settings.sidebarShowPorts')} description={t('settings.sidebarShowPortsDesc')}>
          <Toggle
            checked={sidebarShowPorts}
            onChange={setSidebarShowPorts}
            label={t('settings.sidebarShowPorts')}
          />
        </SettingRow>
        {/* #1326 — on by default: turning it off is an explicit opt-out, not a
            behavior change nobody asked for. */}
        <SettingRow
          id="sidebarpanecoordinates"
          label={t('settings.sidebarShowPaneCoordinates')}
          description={t('settings.sidebarShowPaneCoordinatesDesc')}
        >
          <Toggle
            checked={sidebarShowPaneCoordinates}
            onChange={setSidebarShowPaneCoordinates}
            label={t('settings.sidebarShowPaneCoordinates')}
          />
        </SettingRow>
        {/* 2026-10-07 — per user; once + remind every minute by default.
            Reduced motion forces every pulse off whatever this says. */}
        <SettingRow id="attentionblink" label={t('settings.attentionBlink')} description={t('settings.attentionBlinkDesc')}>
          <SegmentedControl
            value={attentionBlink}
            onValueChange={setAttentionBlink}
            options={[
              { value: 'off', label: t('settings.attentionBlinkOff') },
              { value: 'once', label: t('settings.attentionBlinkOnce') },
              { value: 'remind', label: t('settings.attentionBlinkRemind') },
              { value: 'continuous', label: t('settings.attentionBlinkContinuous') },
            ]}
          />
        </SettingRow>
        {attentionBlink === 'remind' && (
          <SettingRow label={t('settings.attentionBlinkRemindEvery')}>
            <SegmentedControl
              value={String(attentionBlinkRemindMs)}
              onValueChange={(v) => setAttentionBlinkRemindMs(resolveAttentionRemindMs(Number(v)))}
              options={[
                { value: '30000', label: t('settings.attentionBlinkRemind30s') },
                { value: '60000', label: t('settings.attentionBlinkRemind1m') },
                { value: '300000', label: t('settings.attentionBlinkRemind5m') },
              ]}
            />
          </SettingRow>
        )}
        <SettingRow
          id="attentionblinkfinished"
          label={t('settings.attentionBlinkFinished')}
          description={t('settings.attentionBlinkFinishedDesc')}
        >
          <SegmentedControl
            value={attentionBlinkFinished}
            onValueChange={setAttentionBlinkFinished}
            options={[
              { value: 'dot', label: t('settings.attentionBlinkFinishedDot') },
              { value: 'pulse', label: t('settings.attentionBlinkFinishedPulse') },
            ]}
          />
        </SettingRow>
        {/* The same choice as the List | Board switch in the Fleet header. */}
        <SettingRow id="fleetlayout" label={t('settings.fleetLayout')} description={t('settings.fleetLayoutDesc')}>
          <SegmentedControl
            value={fleetLayout}
            onValueChange={setFleetLayout}
            options={[
              { value: 'list', label: t('fleet.layout.list') },
              { value: 'board', label: t('fleet.layout.board') },
            ]}
          />
        </SettingRow>
        {/* Orders Fleet's Needs you by prompt-cache cool-down. Empty = unknown (stored as 0). */}
        <SettingRow id="promptcachettl" label={t('settings.promptCacheTtl')} description={t('settings.promptCacheTtlDesc')}>
          <div className="flex flex-col items-end gap-1.5">
            {PROMPT_CACHE_TTL_AGENTS.map((slug) => {
              const name = agentRow(slug)?.display ?? slug;
              return (
                <label key={slug} className="flex items-center gap-2 text-[12px] text-[var(--text-sub)]">
                  <span>{name}</span>
                  <SettingLimitInput
                    value={(promptCacheTtl[slug] ?? PROMPT_CACHE_TTL_DEFAULT_MINUTES[slug]) || null}
                    max={PROMPT_CACHE_TTL_MAX_MINUTES}
                    label={t('settings.promptCacheTtlAgent', { agent: name })}
                    noLimitLabel={t('settings.promptCacheTtlNotSet')}
                    onCommit={(minutes) => setPromptCacheTtl({ ...promptCacheTtl, [slug]: minutes ?? 0 })}
                  />
                  <span className="w-7">{t('settings.promptCacheTtlUnit')}</span>
                </label>
              );
            })}
          </div>
        </SettingRow>
        {/* Main owns the value (it runs the idle rule while the window is
            closed). The field shows it at once and main's reply confirms it. */}
        <SettingRow
          id="workspacesettleidle"
          label={t('settings.workspaceSettleIdleDays')}
          description={t('settings.workspaceSettleIdleDaysDesc')}
        >
          <SettingNumberInput
            value={workspaceSettleIdleDays}
            min={MIN_WORKSPACE_IDLE_DAYS}
            max={MAX_WORKSPACE_IDLE_DAYS}
            label={t('settings.workspaceSettleIdleDays')}
            onChange={(days) => {
              useStore.getState().setWorkspaceSettleIdleDays(days);
              sendWorkspaceSettleIdleDays(days);
            }}
          />
        </SettingRow>
      </SettingsSection>

      <SettingsSection title={t('settings.sectionPanes')}>
        <SettingRow
          id="multiview"
          label={t('settings.multiviewArrangement')}
          description={t('settings.multiviewArrangementDesc')}
        >
          <SegmentedControl
            value={multiviewArrangement}
            onValueChange={setMultiviewArrangement}
            options={MULTIVIEW_ARRANGEMENTS.map((mode) => ({
              value: mode,
              label: mode === 'auto'
                ? t('settings.multiviewAuto')
                : mode === 'columns'
                  ? t('settings.multiviewColumns')
                  : t('settings.multiviewRows'),
            }))}
          />
        </SettingRow>
        <SettingRow label={t('settings.paneActionsVisible')} description={t('settings.paneActionsVisibleDesc')}>
          <Toggle
            checked={paneActionsVisible}
            onChange={setPaneActionsVisible}
            label={t('settings.paneActionsVisible')}
          />
        </SettingRow>
        {/* Labelled experimental on purpose: this is the one toggle here that
            changes what wmux RECOMMENDS, not just what it shows. See the
            uiSlice note. */}
        <SettingRow
          label={t('settings.paneNewTerminalButton')}
          description={t('settings.paneNewTerminalButtonDesc')}
        >
          <div className="flex items-center gap-3">
            <Badge title={t('settings.paneNewTerminalButtonDesc')}>{t('settings.mcpExperimental')}</Badge>
            <Toggle
              checked={paneNewTerminalButton}
              onChange={setPaneNewTerminalButton}
              label={t('settings.paneNewTerminalButton')}
            />
          </div>
        </SettingRow>
        {/* Off by default while experimental (PR #1440): markdown coverage is
            incomplete and the send path is still being tested in the field. */}
        <SettingRow label={t('settings.chatView')} description={t('settings.chatViewDesc')}>
          <Toggle
            checked={chatViewEnabled}
            // Choosing here answers the first-start question for every agent.
            onChange={(v) => { setChatViewEnabled(v); useStore.getState().stopChatViewFirstAsk(); }}
            label={t('settings.chatView')}
          />
        </SettingRow>
      </SettingsSection>

      <AgentToolbarSection />
    </div>
  );
}

// ─── Notifications tab (pure presentational + container) ────────────────────
//
// The view is split into a pure `NotificationsView` component (props in, JSX
// out) and a `TabNotifications` container that wires the view to the store.
//
// Why split? The repo's vitest config runs in a `node` env without a DOM
// library, so the existing test pattern (see SettingsPanel.firstRunSection
// test) drives presentational components through `renderToStaticMarkup` and
// exercises handlers directly. Extracting the view keeps that test surface.

/** Minimal workspace summary the notifications view needs — name + mute flag. */
export interface NotificationsViewWorkspaceRow {
  id: string;
  name: string;
  muted: boolean;
  /** "Wake the agent on PR events" — absent reads as on (the default). */
  prWake?: boolean;
  /** Its "checks passed" pointer — absent reads as off (the default). */
  prWakeChecksPassed?: boolean;
}

export interface NotificationsViewProps {
  // Existing notification toggles
  notificationSoundEnabled: boolean;
  /** The one Notification sound switch; see {@link applyNotificationSound}. */
  onChangeNotificationSound: (on: boolean) => void;
  toastEnabled: boolean;
  onChangeToastEnabled: (v: boolean) => void;
  notificationRingEnabled: boolean;
  onChangeNotificationRingEnabled: (v: boolean) => void;

  // T12 — 4 new toggles
  paneRingEnabled: boolean;
  onChangePaneRingEnabled: (v: boolean) => void;
  // #949 — unread-glow dim level (1 = no dimming, 0.6 = historical look)
  paneGlowOpacity: number;
  onChangePaneGlowOpacity: (v: number) => void;
  paneFlashEnabled: boolean;
  onChangePaneFlashEnabled: (v: boolean) => void;
  finishedPaneMode: FinishedPaneMode;
  onChangeFinishedPaneMode: (mode: FinishedPaneMode) => void;
  taskbarFlashEnabled: boolean;
  onChangeTaskbarFlashEnabled: (v: boolean) => void;
  /** Windows taskbar overlay count + running progress; the row shows on win32 only. */
  taskbarBadgeEnabled: boolean;
  onChangeTaskbarBadgeEnabled: (v: boolean) => void;
  /** Open the Inbox once when the main window first shows. */
  inboxOnLaunch: boolean;
  onChangeInboxOnLaunch: (v: boolean) => void;
  /** Names the taskbar row in the OS's words (the Dock on macOS). */
  platform?: string;
  notificationSoundChoice: 'default' | 'none';

  // #516 — per-category mute
  mutedNotificationCategories: NotificationCategory[];
  onChangeCategoryMuted: (category: NotificationCategory, muted: boolean) => void;

  // T12 — per-workspace mute list
  workspaces: NotificationsViewWorkspaceRow[];
  onChangeWorkspaceMuted: (workspaceId: string, muted: boolean) => void;
  /** Per-workspace "Wake the agent on PR events"; absent hides the section. */
  onChangeWorkspacePrWake?: (workspaceId: string, enabled: boolean) => void;
  onChangeWorkspacePrWakeChecksPassed?: (workspaceId: string, enabled: boolean) => void;

  // Translator — injected so the pure view can render with the live
  // `useT()` translator in production and a static stub in tests.
  t: (key: string, vars?: Record<string, string | number>) => string;
}

/**
 * Notification sound is two stored values: `notificationSoundEnabled` (saved
 * with the session) and `notificationSoundChoice` ('none' silences the cue
 * whatever the flag says). Settings shows them as one switch: on only when
 * both let the cue play.
 */
export function notificationSoundOn(enabled: boolean, choice: 'default' | 'none'): boolean {
  return enabled && choice !== 'none';
}

/** Turning the switch on also picks the default cue, so a 'none' left behind
 *  by the old sound picker cannot keep an "on" switch silent. */
export function applyNotificationSound(
  on: boolean,
  setEnabled: (enabled: boolean) => void,
  setChoice: (choice: 'default' | 'none') => void,
): void {
  setEnabled(on);
  if (on) setChoice('default');
}

/**
 * Pure presentational notifications settings block.
 *
 * Renders the global notification toggles (sound, toast, ring + 3 new T12
 * toggles) followed by the per-workspace mute list. Exported so tests can
 * drive it through `renderToStaticMarkup`.
 */
export function NotificationsView(props: NotificationsViewProps) {
  const {
    notificationSoundEnabled, onChangeNotificationSound,
    toastEnabled, onChangeToastEnabled,
    notificationRingEnabled, onChangeNotificationRingEnabled,
    paneRingEnabled, onChangePaneRingEnabled,
    paneGlowOpacity, onChangePaneGlowOpacity,
    paneFlashEnabled, onChangePaneFlashEnabled,
    finishedPaneMode, onChangeFinishedPaneMode,
    taskbarFlashEnabled, onChangeTaskbarFlashEnabled,
    taskbarBadgeEnabled, onChangeTaskbarBadgeEnabled,
    inboxOnLaunch, onChangeInboxOnLaunch,
    platform,
    notificationSoundChoice,
    mutedNotificationCategories, onChangeCategoryMuted,
    workspaces, onChangeWorkspaceMuted, onChangeWorkspacePrWake, onChangeWorkspacePrWakeChecksPassed,
    t,
  } = props;

  return (
    <div className="settings-page" data-testid="notifications-settings-section">
      {/* Global behavior */}
      <SettingsSection title={t('settings.notificationBehavior')}>
        <SettingRow id="sound" label={t('settings.sound')} description={t('settings.soundDesc')}>
          <Toggle
            checked={notificationSoundOn(notificationSoundEnabled, notificationSoundChoice)}
            onChange={onChangeNotificationSound}
            label={t('settings.sound')}
          />
        </SettingRow>
        <SettingRow id="toast" label={t('settings.toast')} description={t('settings.toastDesc')}>
          <Toggle
            checked={toastEnabled}
            onChange={onChangeToastEnabled}
            label={t('settings.toast')}
          />
        </SettingRow>
        <SettingRow id="osnotify" label={t('settings.ring')} description={t('settings.ringDesc')}>
          <Toggle
            checked={notificationRingEnabled}
            onChange={onChangeNotificationRingEnabled}
            label={t('settings.ring')}
          />
        </SettingRow>

        {/* T12 — Pane ring */}
        <SettingRow label={t('settings.paneRing')} description={t('settings.paneRingDesc')}>
          <Toggle
            checked={paneRingEnabled}
            onChange={onChangePaneRingEnabled}
            label={t('settings.paneRing')}
          />
        </SettingRow>

        {/* #949 — Unread-glow dim level. A slider rather than a toggle so users
            can land anywhere between "no shadowing" (100%) and the historical
            look (60%). Disabled alongside the pane ring: with the ring off the
            glow never renders, so the dim has nothing to act on. */}
        <SettingRow label={t('settings.paneGlowDim')} description={t('settings.paneGlowDimDesc')}>
          <div className="flex items-center gap-2">
            <input
              type="range"
              min={60}
              max={100}
              step={5}
              value={Math.round(paneGlowOpacity * 100)}
              onChange={(e) => onChangePaneGlowOpacity(Number(e.target.value) / 100)}
              disabled={!paneRingEnabled}
              aria-label={t('settings.paneGlowDim')}
              className={`settings-range disabled:opacity-40 ${FOCUS_RING}`}
            />
            <span className="settings-range-value">{Math.round(paneGlowOpacity * 100)}%</span>
          </div>
        </SettingRow>

        {/* T12 — Pane flash. The flash plays only inside the pane ring
            (useNotificationPolicy), so it is disabled while the ring is off. */}
        <SettingRow label={t('settings.paneFlash')} description={t('settings.paneFlashDesc')}>
          <Toggle
            checked={paneFlashEnabled}
            onChange={onChangePaneFlashEnabled}
            label={t('settings.paneFlash')}
            disabled={!paneRingEnabled}
          />
        </SettingRow>

        {/* Not part of the ring above: a finished pane blinks with it off, too. */}
        <SettingRow id="finishedpane" label={t('settings.finishedPane')} description={t('settings.finishedPaneDesc')}>
          <SegmentedControl
            value={finishedPaneMode}
            onValueChange={onChangeFinishedPaneMode}
            options={[
              { value: 'border', label: t('settings.finishedPaneBorder') },
              { value: 'pane-three', label: t('settings.finishedPaneThree') },
              { value: 'pane', label: t('settings.finishedPaneWhole') },
            ]}
          />
        </SettingRow>

        {/* T12 — Taskbar flash. The same switch bounces the Dock on macOS
            (ToastManager's dockBounceEnabled) and flashes the taskbar elsewhere. */}
        <SettingRow
          label={t(platform === 'darwin' ? 'settings.taskbarFlash.darwin' : 'settings.taskbarFlash')}
          description={t(platform === 'darwin' ? 'settings.taskbarFlashDesc.darwin' : platform === 'linux' ? 'settings.taskbarFlashDesc.linux' : 'settings.taskbarFlashDesc')}
        >
          <Toggle
            checked={taskbarFlashEnabled}
            onChange={onChangeTaskbarFlashEnabled}
            label={t(platform === 'darwin' ? 'settings.taskbarFlash.darwin' : 'settings.taskbarFlash')}
          />
        </SettingRow>

        {/* Windows taskbar overlay count + running progress (main/taskbarStatus.ts).
            macOS has the dock badge and Linux no overlay API, so win32 only. */}
        {platform === 'win32' && (
          <SettingRow id="taskbarbadge" label={t('settings.taskbarBadge')} description={t('settings.taskbarBadgeDesc')}>
            <Toggle
              checked={taskbarBadgeEnabled}
              onChange={onChangeTaskbarBadgeEnabled}
              label={t('settings.taskbarBadge')}
            />
          </SettingRow>
        )}

        {/* The Inbox opens once at launch: on Catch up when there are new turns. */}
        <SettingRow id="inboxonlaunch" label={t('settings.inboxOnLaunch')} description={t('settings.inboxOnLaunchDesc')}>
          <Toggle
            checked={inboxOnLaunch}
            onChange={onChangeInboxOnLaunch}
            label={t('settings.inboxOnLaunch')}
          />
        </SettingRow>
      </SettingsSection>

      {/* #516 — Per-category mute. Muted categories still reach the
          notification panel; only toast/sound/ring/flash are suppressed. */}
      <SettingsSection
        id="catmute"
        title={t('settings.notificationCategories')}
        description={t('settings.notificationCategoriesDesc')}
        data-testid="notification-category-section"
      >
        {NOTIFICATION_CATEGORIES.map((category) => (
          <SettingRow
            key={category}
            label={t(`settings.notificationCategory.${category}`)}
            description={t(`settings.notificationCategory.${category}.desc`)}
          >
            <Toggle
              checked={!mutedNotificationCategories.includes(category)}
              onChange={(enabled) => onChangeCategoryMuted(category, !enabled)}
              label={t(`settings.notificationCategory.${category}`)}
            />
          </SettingRow>
        ))}
      </SettingsSection>

      {/* T12 — Per-workspace mute list */}
      <SettingsSection
        id="wsmute"
        title={t('settings.perWorkspaceNotifications')}
        description={t('settings.perWorkspaceNotificationsDesc')}
        data-testid="per-workspace-mute-section"
      >
        {workspaces.length === 0 ? (
          <SettingNote data-testid="per-workspace-mute-empty">
            {t('settings.perWorkspaceNotificationsEmpty')}
          </SettingNote>
        ) : (
          <div className="flex flex-col" style={{ maxHeight: 240, overflowY: 'auto' }}>
            {workspaces.map((ws, idx) => (
              <SettingRow
                key={ws.id}
                label={t('settings.muteWorkspace', { name: ws.name })}
                description={ws.name}
                style={{ borderTop: idx === 0 ? 'none' : '1px solid var(--surface-hairline)' }}
                data-testid={`per-workspace-mute-row-${ws.id}`}
              >
                <Switch
                  id={`workspace-mute-${ws.id}`}
                  checked={ws.muted}
                  onCheckedChange={(muted) => onChangeWorkspaceMuted(ws.id, muted)}
                  data-testid={`per-workspace-mute-switch-${ws.id}`}
                />
              </SettingRow>
            ))}
          </div>
        )}
      </SettingsSection>

      {/* Per-workspace "Wake the agent on PR events" (renderer/hooks/fanoutCallerNudge.ts) */}
      {onChangeWorkspacePrWake && workspaces.length > 0 && (
        <SettingsSection
          id="wsprwake"
          title={t('settings.prWake')}
          description={t('settings.prWakeDesc')}
          data-testid="per-workspace-pr-wake-section"
        >
          <div className="flex flex-col" style={{ maxHeight: 240, overflowY: 'auto' }}>
            {workspaces.map((ws, idx) => {
              const labelId = `workspace-pr-wake-label-${ws.id}`;
              const enabled = ws.prWake !== false;
              return (
                <div
                  key={ws.id}
                  className="settings-row"
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    borderTop: idx === 0 ? 'none' : '1px solid var(--surface-hairline)',
                  }}
                  data-testid={`per-workspace-pr-wake-row-${ws.id}`}
                >
                  <span className="ui-field-label truncate min-w-0 mr-3" id={labelId}>
                    {ws.name}
                  </span>
                  <div className="flex items-center gap-4 shrink-0">
                    <label className="flex items-center gap-2 cursor-pointer ui-field-description">
                      {t('settings.prWakeFailures')}
                      <input
                        id={`workspace-pr-wake-${ws.id}`}
                        type="checkbox"
                        checked={enabled}
                        aria-describedby={labelId}
                        onChange={(e) => onChangeWorkspacePrWake(ws.id, e.target.checked)}
                        data-testid={`per-workspace-pr-wake-checkbox-${ws.id}`}
                        className="settings-native-check cursor-pointer"
                      />
                    </label>
                    {onChangeWorkspacePrWakeChecksPassed && (
                      <label className="flex items-center gap-2 cursor-pointer ui-field-description">
                        {t('settings.prWakeChecksPassed')}
                        <input
                          id={`workspace-pr-wake-passed-${ws.id}`}
                          type="checkbox"
                          checked={enabled && ws.prWakeChecksPassed === true}
                          disabled={!enabled}
                          aria-describedby={labelId}
                          onChange={(e) => onChangeWorkspacePrWakeChecksPassed(ws.id, e.target.checked)}
                          data-testid={`per-workspace-pr-wake-passed-checkbox-${ws.id}`}
                          className="settings-native-check cursor-pointer"
                        />
                      </label>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </SettingsSection>
      )}
    </div>
  );
}

function TabNotifications() {
  const t = useT();
  const notificationSoundEnabled  = useStore((s) => s.notificationSoundEnabled);
  const setNotificationSoundEnabled = useStore((s) => s.setNotificationSoundEnabled);
  const toastEnabled              = useStore((s) => s.toastEnabled);
  const setToastEnabled           = useStore((s) => s.setToastEnabled);
  const notificationRingEnabled   = useStore((s) => s.notificationRingEnabled);
  const setNotificationRingEnabled = useStore((s) => s.setNotificationRingEnabled);

  // T12 fields
  const paneRingEnabled          = useStore((s) => s.paneRingEnabled);
  const setPaneRingEnabled       = useStore((s) => s.setPaneRingEnabled);
  const paneGlowOpacity          = useStore((s) => s.paneGlowOpacity);
  const setPaneGlowOpacity       = useStore((s) => s.setPaneGlowOpacity);
  const paneFlashEnabled         = useStore((s) => s.paneFlashEnabled);
  const setPaneFlashEnabled      = useStore((s) => s.setPaneFlashEnabled);
  const finishedPaneMode         = useStore((s) => s.finishedPaneMode);
  const setFinishedPaneMode      = useStore((s) => s.setFinishedPaneMode);
  const taskbarFlashEnabled      = useStore((s) => s.taskbarFlashEnabled);
  const setTaskbarFlashEnabled   = useStore((s) => s.setTaskbarFlashEnabled);
  const taskbarBadgeEnabled      = useStore((s) => s.taskbarBadgeEnabled);
  const setTaskbarBadgeEnabled   = useStore((s) => s.setTaskbarBadgeEnabled);
  const inboxOnLaunch            = useStore((s) => s.inboxOnLaunch);
  const setInboxOnLaunch         = useStore((s) => s.setInboxOnLaunch);
  const notificationSoundChoice  = useStore((s) => s.notificationSoundChoice);
  const setNotificationSoundChoice = useStore((s) => s.setNotificationSoundChoice);

  // #516 fields
  const mutedNotificationCategories = useStore((s) => s.mutedNotificationCategories);
  const setNotificationCategoryMuted = useStore((s) => s.setNotificationCategoryMuted);

  // A1: {id,name,notificationsMuted}만 필요 — 투영만 구독해 cwd/git/port churn에
  // 리렌더되지 않게 한다.
  const muteRows = useStore(useShallow(selectWorkspaceMuteRows));
  const updateWorkspaceMetadata = useStore((s) => s.updateWorkspaceMetadata);

  const workspaceRows: NotificationsViewWorkspaceRow[] = useMemo(
    () => muteRows.map((ws) => ({
      id: ws.id,
      name: ws.name,
      muted: ws.notificationsMuted,
      prWake: ws.wakeOnPrEvents,
      prWakeChecksPassed: ws.wakeOnPrChecksPassed,
    })),
    [muteRows],
  );

  return (
    <NotificationsView
      t={t}
      notificationSoundEnabled={notificationSoundEnabled}
      onChangeNotificationSound={(on) => applyNotificationSound(on, setNotificationSoundEnabled, setNotificationSoundChoice)}
      toastEnabled={toastEnabled}
      onChangeToastEnabled={setToastEnabled}
      notificationRingEnabled={notificationRingEnabled}
      onChangeNotificationRingEnabled={setNotificationRingEnabled}
      paneRingEnabled={paneRingEnabled}
      onChangePaneRingEnabled={setPaneRingEnabled}
      paneGlowOpacity={paneGlowOpacity}
      onChangePaneGlowOpacity={setPaneGlowOpacity}
      paneFlashEnabled={paneFlashEnabled}
      onChangePaneFlashEnabled={setPaneFlashEnabled}
      finishedPaneMode={finishedPaneMode}
      onChangeFinishedPaneMode={setFinishedPaneMode}
      taskbarFlashEnabled={taskbarFlashEnabled}
      onChangeTaskbarFlashEnabled={setTaskbarFlashEnabled}
      taskbarBadgeEnabled={taskbarBadgeEnabled}
      onChangeTaskbarBadgeEnabled={setTaskbarBadgeEnabled}
      inboxOnLaunch={inboxOnLaunch}
      onChangeInboxOnLaunch={setInboxOnLaunch}
      platform={window.electronAPI?.platform}
      notificationSoundChoice={notificationSoundChoice}
      mutedNotificationCategories={mutedNotificationCategories}
      onChangeCategoryMuted={setNotificationCategoryMuted}
      workspaces={workspaceRows}
      onChangeWorkspaceMuted={(id, muted) => updateWorkspaceMetadata(id, { notificationsMuted: muted })}
      onChangeWorkspacePrWake={(id, enabled) => updateWorkspaceMetadata(id, { wakeOnPrEvents: enabled })}
      onChangeWorkspacePrWakeChecksPassed={(id, enabled) => updateWorkspaceMetadata(id, { wakeOnPrChecksPassed: enabled })}
    />
  );
}

// ─── Key capture overlay ──────────────────────────────────────────────────────

function KeyCaptureOverlay({ label, onCapture, onCancel, record }: {
  label: string;
  onCapture: (key: string, code: string) => void;
  onCancel: () => void;
  /**
   * How to spell the pressed combo. Default: the custom-keybinding form
   * (literal Ctrl/Shift/Alt, no ⌘). Built-in shortcuts pass comboFromEvent,
   * which also records ⌘ and names the key the way the resolver matches it.
   */
  record?: (e: KeyboardEvent) => string | null;
}) {
  const t = useT();
  const setKeyCaptureActive = useStore((s) => s.setKeyCaptureActive);
  // While recording, useKeyboard stands down so a combo that is already a
  // shortcut reaches this recorder instead of running (and being eaten).
  useEffect(() => {
    setKeyCaptureActive(true);
    return () => setKeyCaptureActive(false);
  }, [setKeyCaptureActive]);
  useOwnedDialog(true);
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') { onCancel(); return; }

      if (record) {
        const combo = record(e);
        if (combo === null) return;
        // Recorded on an IME `Process` keydown, the follow-up keydown would
        // otherwise arrive after the recorder closed and run the new binding.
        shortcutPressGuard.noteActed(e);
        onCapture(combo, e.code);
        return;
      }
      const parts: string[] = [];
      if (e.ctrlKey) parts.push('Ctrl');
      if (e.shiftKey) parts.push('Shift');
      if (e.altKey) parts.push('Alt');
      let k = e.key;
      if (k.length === 1) k = k.toUpperCase();
      if (!['Control', 'Shift', 'Alt', 'Meta'].includes(k)) {
        parts.push(k);
        onCapture(parts.join('+'), e.code);
      }
    };
    window.addEventListener('keydown', handler, true);
    return () => window.removeEventListener('keydown', handler, true);
  }, [onCapture, onCancel, record]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={label}
      className="fixed inset-0 z-[var(--z-modal)] flex items-center justify-center"
      style={{ backgroundColor: 'rgba(0,0,0,0.7)' }}
      onClick={onCancel}
    >
      <div
        className="px-8 py-6 rounded-[14px] text-center"
        style={{ backgroundColor: 'var(--bg-base)', border: '1px solid var(--surface-hairline)', boxShadow: 'var(--surface-shadow)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <p className="text-[16px] font-semibold text-[color:var(--text-main)] mb-2">{label}</p>
        <p className="text-[13px] text-[color:var(--text-sub)]">{t('settings.escToCancel')}</p>
      </div>
    </div>
  );
}

// ─── Prefix key code to display name ─────────────────────────────────────────

const KEY_CODE_DISPLAY: Record<string, string> = {
  KeyA: 'A', KeyB: 'B', KeyC: 'C', KeyD: 'D', KeyE: 'E', KeyF: 'F',
  KeyG: 'G', KeyH: 'H', KeyI: 'I', KeyJ: 'J', KeyK: 'K', KeyL: 'L',
  KeyM: 'M', KeyN: 'N', KeyO: 'O', KeyP: 'P', KeyQ: 'Q', KeyR: 'R',
  KeyS: 'S', KeyT: 'T', KeyU: 'U', KeyV: 'V', KeyW: 'W', KeyX: 'X',
  KeyY: 'Y', KeyZ: 'Z',
  Digit0: '0', Digit1: '1', Digit2: '2', Digit3: '3', Digit4: '4',
  Digit5: '5', Digit6: '6', Digit7: '7', Digit8: '8', Digit9: '9',
  Backquote: '`', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']',
  Backslash: '\\', Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/',
};

function keyCodeToDisplay(code: string): string {
  return KEY_CODE_DISPLAY[code] || code;
}

const PREFIX_ACTION_IDS = [
  'splitHorizontal', 'splitVertical', 'closePane',
  'newWorkspace', 'nextWorkspace', 'prevWorkspace',
  'hideWindow', 'toggleZoom', 'commandPalette',
  'renameWorkspace', 'killWorkspace', 'showCheatSheet',
  'focusUp', 'focusDown', 'focusLeft', 'focusRight',
  'movePaneUp', 'movePaneDown', 'movePaneLeft', 'movePaneRight',
  'swapPanePrev', 'swapPaneNext',
  'stashPane', 'balanceLayout',
] as const;

function prefixActionLabel(actionId: string, t: (key: string) => string): string {
  return t(`settings.prefix.${actionId}` as Parameters<typeof t>[0]) || actionId;
}

// ─── Shortcuts tab ────────────────────────────────────────────────────────────

export function TabShortcuts() {
  const t = useT();

  const customKeybindings = useStore((s) => s.customKeybindings);
  const addKeybinding = useStore((s) => s.addKeybinding);
  const updateKeybinding = useStore((s) => s.updateKeybinding);
  const removeKeybinding = useStore((s) => s.removeKeybinding);
  const shortcutOverrides = useStore((s) => s.shortcutOverrides);
  const setShortcutOverride = useStore((s) => s.setShortcutOverride);
  const resetShortcut = useStore((s) => s.resetShortcut);
  const prefixConfig = useStore((s) => s.prefixConfig);
  const { plugins } = usePlugins();
  const setPrefixKey = useStore((s) => s.setPrefixKey);
  const setPrefixBinding = useStore((s) => s.setPrefixBinding);
  const removePrefixBinding = useStore((s) => s.removePrefixBinding);
  const resetPrefixConfig = useStore((s) => s.resetPrefixConfig);
  const [capturingFor, setCapturingFor] = useState<string | null>(null);
  const [capturingPrefixKey, setCapturingPrefixKey] = useState(false);
  const [capturingBindingKey, setCapturingBindingKey] = useState<string | null>(null);
  const [addingBinding, setAddingBinding] = useState(false);
  // #1455 — the built-in being moved to a new key, and why the last change
  // to a row was refused.
  const [rebinding, setRebinding] = useState<ShortcutActionId | null>(null);
  // Filter for the shortcut list: matches the action's name or its key combo.
  const [shortcutQuery, setShortcutQuery] = useState('');
  const [shortcutNote, setShortcutNote] = useState<{ action: ShortcutActionId; text: string } | null>(null);
  // #1885 — a save that would leave a custom keybinding dead on its key waits
  // here for Use anyway / Cancel.
  const [keyConflict, setKeyConflict] = useState<{ conflict: KeyConflict; save: () => void } | null>(null);
  useOwnedDialog(keyConflict !== null);

  const platform: NodeJS.Platform = window.electronAPI?.platform === 'darwin'
    ? 'darwin'
    : window.electronAPI?.platform === 'linux' ? 'linux' : 'win32';

  // The combos custom keybindings can lose to: every built-in in force, in
  // the concrete form (on macOS a ⌘ built-in cannot collide with a custom
  // binding, which is matched on literal Ctrl). A switched-off or moved
  // built-in no longer claims its old combo, so a custom keybinding there is
  // a deliberate rebind, not a conflict to warn about (#818, #1152). The
  // prefix trigger claims its key too.
  const prefixKeyDisplay = `Ctrl+${keyCodeToDisplay(prefixConfig.key)}`;
  const BUILTIN_KEYS = new Set([...builtinCombosFor(platform, shortcutOverrides), prefixKeyDisplay]);

  const bindingEntries = Object.entries(prefixConfig.bindings);

  // Shared with the command palette, which can rebind too (shortcutRebind).
  const describe = describeShortcut;
  const problemText = rebindProblemText;
  const moveShortcut = (action: ShortcutActionId, combo: string) => {
    const text = problemText(action, combo);
    setShortcutNote(text ? { action, text } : null);
    if (text) return;
    const save = () => setShortcutOverride(action, combo);
    const conflict = customKeyConflict(action, combo);
    if (conflict) setKeyConflict({ conflict, save });
    else save();
  };
  // A custom keybinding put on a key a built-in owns would never fire (#1885).
  const recordCustomKey = (target: string, key: string) => {
    const save = () => {
      if (target === 'new') addKeybinding({ key, label: '', command: '', sendEnter: true });
      else updateKeybinding(target, { key });
    };
    const unchanged = target !== 'new' && customKeybindings.some((kb) => kb.id === target && kb.key === key);
    const conflict = unchanged ? null : builtinKeyConflict(key);
    if (conflict) setKeyConflict({ conflict, save });
    else save();
  };
  // Back to the default combo(s) — unless something else took one of them
  // meanwhile, which would leave two actions on one key.
  const restoreShortcut = (action: ShortcutActionId) => {
    const defaults = defaultRowsFor(action).map((row) => concreteCombo(row, platform));
    for (const combo of defaults) {
      const text = problemText(action, combo);
      if (text) { setShortcutNote({ action, text }); return; }
    }
    setShortcutNote(null);
    resetShortcut(action);
  };

  const hasOverrides = Object.keys(shortcutOverrides).length > 0;

  const shortcutNeedle = shortcutQuery.trim();
  const matchesShortcut = (description: string, keys: string) =>
    matchesShortcutQuery(shortcutQuery, description, keys);
  const visibleShortcuts = ADVERTISED_SHORTCUTS.filter((entry) => {
    const override = shortcutOverrides[entry.action];
    const combo = typeof override === 'string' ? override : concreteCombo(entry, platform);
    return matchesShortcut(describe(entry.action), displayCombo(combo, platform));
  });
  const prefixKeyLabel = displayCombo(prefixKeyDisplay, platform);
  const prefixRowVisible = matchesShortcut(t('settings.prefixMode'), prefixKeyLabel);
  // Palette commands that ship with no key: listed so a key given to one (here
  // or from the palette) can be seen, changed and taken off again.
  const unsetLabel = t('settings.sc.unset');
  const inForce = new Set(effectiveBindings(platform, shortcutOverrides).map((b) => b.action));
  // Each plugin rail page is one too, plus any page that still holds a key
  // after its plugin went away, so that key can be taken off.
  const pluginPages = railPagePlugins(plugins).map((p) => pluginPageShortcut(p.name));
  const orphanedPages = (Object.keys(shortcutOverrides) as ShortcutActionId[])
    .filter((action) => isPluginPageShortcut(action) && !pluginPages.includes(action));
  const visibleUnbound = [...settingsUnboundRows(), ...pluginPages, ...orphanedPages].filter((action) => {
    const override = shortcutOverrides[action];
    return matchesShortcut(describe(action), typeof override === 'string' ? displayCombo(override, platform) : '');
  });

  return (
    <div className="settings-page">
      <QuickLaunchSection
        renderCapture={({ label, record, onCapture, onCancel }) => (
          <KeyCaptureOverlay label={label} record={record} onCapture={(accelerator) => onCapture(accelerator)} onCancel={onCancel} />
        )}
      />
      <SettingsSection
        title={t('settings.shortcuts')}
        action={hasOverrides ? (
          <Button
            variant="ghost"
            onClick={() => {
              if (!confirm(t('settings.sc.resetAllConfirm'))) return;
              setShortcutNote(null);
              for (const action of Object.keys(shortcutOverrides) as ShortcutActionId[]) resetShortcut(action);
            }}
          >
            {t('settings.sc.resetAll')}
          </Button>
        ) : undefined}
      >
        <Input
          type="search"
          value={shortcutQuery}
          onChange={(e) => setShortcutQuery(e.target.value)}
          placeholder={t('settings.sc.searchPlaceholder')}
          aria-label={t('settings.sc.searchPlaceholder')}
          data-testid="shortcut-search"
        />
        {shortcutNeedle && !prefixRowVisible && visibleShortcuts.length === 0 && visibleUnbound.length === 0 && (
          <p className="settings-nav-count" aria-live="polite">
            {t('settings.sc.noMatches', { query: shortcutQuery.trim() })}
          </p>
        )}
        {/* The prefix row keeps its own config below — no toggle. */}
        {prefixRowVisible && <KbdRow keys={prefixKeyLabel} description={t('settings.prefixMode')} />}
        {visibleShortcuts.map((entry) => {
          const override = shortcutOverrides[entry.action];
          const disabled = override === null;
          const combo = typeof override === 'string' ? override : concreteCombo(entry, platform);
          // Its default key was already the user's for something else.
          const yielded = override === undefined && !inForce.has(entry.action);
          return (
            <KbdRow
              key={entry.action}
              keys={yielded ? unsetLabel : displayCombo(combo, platform)}
              unset={yielded}
              description={describe(entry.action)}
              // #1152 — a built-in can be switched off; the key then passes
              // through to the terminal (Codex Ctrl+T, a TUI's Alt+Up, …).
              disabled={disabled}
              onToggleDisabled={() => {
                if (disabled) restoreShortcut(entry.action);
                else { setShortcutNote(null); setShortcutOverride(entry.action, null); }
              }}
              toggleTitle={t('settings.shortcutDisableHint')}
              // #1455 — or moved to any other combo.
              onChangeKey={() => setRebinding(entry.action)}
              changeKeyTitle={t('settings.sc.changeKey')}
              onReset={entry.action in shortcutOverrides ? () => restoreShortcut(entry.action) : undefined}
              resetLabel={t('settings.sc.reset')}
              note={shortcutNote?.action === entry.action ? shortcutNote.text : undefined}
            />
          );
        })}
        {visibleUnbound.map((action) => {
          const override = shortcutOverrides[action];
          const bound = typeof override === 'string';
          return (
            <KbdRow
              key={action}
              keys={bound ? displayCombo(override, platform) : unsetLabel}
              description={describe(action)}
              unset={!bound}
              onChangeKey={() => setRebinding(action)}
              changeKeyTitle={t('settings.sc.changeKey')}
              onReset={bound ? () => restoreShortcut(action) : undefined}
              resetLabel={t('settings.sc.reset')}
              note={shortcutNote?.action === action ? shortcutNote.text : undefined}
            />
          );
        })}
      </SettingsSection>
      {rebinding && (
        <KeyCaptureOverlay
          label={t('settings.sc.pressNewKey', { name: describe(rebinding) })}
          record={comboFromEvent}
          onCapture={(combo) => {
            moveShortcut(rebinding, combo);
            setRebinding(null);
          }}
          onCancel={() => setRebinding(null)}
        />
      )}

      {/* Prefix mode configuration */}
      <SettingsSection
        title={t('settings.prefixMode')}
        action={(
          <Button
            variant="ghost"
            onClick={() => { if (confirm(t('settings.prefixResetConfirm'))) resetPrefixConfig(); }}
          >
            {t('settings.prefixReset')}
          </Button>
        )}
      >
        {/* Prefix trigger key */}
        <SettingRow id="prefix" label={t('settings.prefixKey')} description={t('settings.prefixKeyDesc')}>
          <button
            type="button"
            className={`settings-kbd ${FOCUS_RING}`}
            style={{ minWidth: 50, justifyContent: 'center', minHeight: 28 }}
            onClick={() => setCapturingPrefixKey(true)}
          >
            {keyCodeToDisplay(prefixConfig.key)}
          </button>
        </SettingRow>

        {/* Prefix bindings list */}
        <p className="settings-note" style={{ paddingBottom: 4 }}>{t('settings.prefixBindings')}</p>
        {bindingEntries.length === 0 ? (
          <SettingNote>{t('settings.kb.noBindings')}</SettingNote>
        ) : (
          // Laid out like the shortcut rows above: what it does on the left
          // (the one menu that changes it), the key on the right.
          bindingEntries.map(([key, actionId]) => (
            <div key={key} className="settings-row settings-kbd-row">
              <Select
                aria-label={`${t('settings.prefixAction')} (${key})`}
                className="settings-select settings-prefix-action min-w-0"
                value={actionId}
                onChange={(e) => {
                  removePrefixBinding(key);
                  setPrefixBinding(key, e.target.value);
                }}
              >
                {PREFIX_ACTION_IDS.map((aid) => (
                  <option key={aid} value={aid}>{prefixActionLabel(aid, t)}</option>
                ))}
              </Select>
              <span className="flex items-center gap-3 shrink-0">
                <button
                  type="button"
                  className={`settings-kbd settings-kbd-hint ${FOCUS_RING}`}
                  onClick={() => setCapturingBindingKey(key)}
                  title={t('settings.sc.changeKey')}
                  aria-label={`${prefixActionLabel(actionId, t)} (${key}) — ${t('settings.sc.changeKey')}`}
                >
                  {key}
                </button>
                <UiButton
                  variant="icon"
                  onClick={() => removePrefixBinding(key)}
                  title={t('settings.kb.delete')}
                  aria-label={t('settings.kb.delete')}
                >
                  <IconX size={12} />
                </UiButton>
              </span>
            </div>
          ))
        )}
        {/* Add prefix binding */}
        <div className="settings-row" style={{ minHeight: 0 }}>
          <Button variant="secondary" className="self-start" onClick={() => setAddingBinding(true)}>
            <IconPlus size={12} /> {t('settings.prefixAddBinding')}
          </Button>
        </div>
      </SettingsSection>

      {/* Prefix key capture overlay */}
      {capturingPrefixKey && (
        <KeyCaptureOverlay
          label={t('settings.prefixKey')}
          onCapture={(_key, code) => {
            setPrefixKey(code);
            setCapturingPrefixKey(false);
          }}
          onCancel={() => setCapturingPrefixKey(false)}
        />
      )}

      {/* Binding key capture overlay (re-assign existing binding to new key) */}
      {capturingBindingKey && (
        <KeyCaptureOverlay
          label={t('settings.prefixTrigger')}
          onCapture={(captured) => {
            const rawKey = captured.split('+').pop() || captured;
            const oldAction = prefixConfig.bindings[capturingBindingKey];
            if (oldAction) {
              removePrefixBinding(capturingBindingKey);
              setPrefixBinding(rawKey, oldAction);
            }
            setCapturingBindingKey(null);
          }}
          onCancel={() => setCapturingBindingKey(null)}
        />
      )}

      {/* Add new binding: capture key then pick action */}
      {addingBinding && (
        <KeyCaptureOverlay
          label={t('settings.prefixTrigger')}
          onCapture={(captured) => {
            const rawKey = captured.split('+').pop() || captured;
            const usedActions = new Set(Object.values(prefixConfig.bindings));
            const firstUnused = PREFIX_ACTION_IDS.find((a) => !usedActions.has(a)) || PREFIX_ACTION_IDS[0];
            setPrefixBinding(rawKey, firstUnused);
            setAddingBinding(false);
          }}
          onCancel={() => setAddingBinding(false)}
        />
      )}

      {/* Custom keybindings */}
      <SettingsSection id="customkeys" title={t('settings.customKeybindings')}>
        {/* macOS 기본 설정에서 F1–F12는 미디어 키로 동작해 F키 단독 바인딩이 발동하지 않음 → 안내 */}
        {window.electronAPI.platform === 'darwin' && hasBareFunctionKeyBinding(customKeybindings) && (
          <SettingNote>{t('settings.kb.macFnHint')}</SettingNote>
        )}

        {customKeybindings.length === 0 ? (
          <SettingNote>{t('settings.kb.noBindings')}</SettingNote>
        ) : (
          customKeybindings.map((kb) => (
            <div key={kb.id} className="settings-row settings-kbd-row">
              {/* Key badge */}
              <button
                type="button"
                className={`settings-kbd shrink-0 ${FOCUS_RING}`}
                style={{ minWidth: 60, justifyContent: 'center' }}
                onClick={() => setCapturingFor(kb.id)}
              >
                {kb.key}
              </button>

              {/* Conflict warning */}
              {BUILTIN_KEYS.has(kb.key) && (
                <span
                  role="img"
                  aria-label={t('settings.kb.conflict')}
                  title={t('settings.kb.conflict')}
                  className="inline-flex shrink-0"
                  style={{ color: 'var(--accent-yellow)' }}
                >
                  <IconWarning size={12} />
                </span>
              )}

              {/* Label */}
              <Input
                className="settings-input min-w-0"
                style={{ maxWidth: 140 }}
                value={kb.label}
                onChange={(e) => updateKeybinding(kb.id, { label: e.target.value })}
                placeholder={t('settings.kb.label')}
                aria-label={t('settings.kb.label')}
                onClick={(e) => e.stopPropagation()}
              />

              {/* Command */}
              <Input
                className="settings-input font-mono flex-[2] min-w-0"
                value={kb.command}
                onChange={(e) => updateKeybinding(kb.id, { command: e.target.value })}
                placeholder={t('settings.kb.command')}
                aria-label={t('settings.kb.command')}
                onClick={(e) => e.stopPropagation()}
              />

              {/* Send Enter toggle */}
              <Toggle
                checked={kb.sendEnter}
                onChange={(v) => updateKeybinding(kb.id, { sendEnter: v })}
                label={t('settings.kb.sendEnter')}
              />

              {/* Delete */}
              <UiButton
                variant="icon"
                className="shrink-0"
                onClick={() => removeKeybinding(kb.id)}
                title={t('settings.kb.delete')}
                aria-label={t('settings.kb.delete')}
              >
                <IconX size={12} />
              </UiButton>
            </div>
          ))
        )}

        {/* Add button */}
        <div className="settings-row" style={{ minHeight: 0 }}>
          <Button variant="secondary" className="self-start" onClick={() => setCapturingFor('new')}>
            <IconPlus size={12} /> {t('settings.kb.add')}
          </Button>
        </div>
      </SettingsSection>

      {/* Key capture overlay */}
      {capturingFor && (
        <KeyCaptureOverlay
          label={t('settings.kb.pressKey')}
          onCapture={(key, _code) => {
            recordCustomKey(capturingFor, key);
            setCapturingFor(null);
          }}
          onCancel={() => setCapturingFor(null)}
        />
      )}

      {keyConflict && (
        <KeyConflictConfirm
          conflict={keyConflict.conflict}
          onConfirm={() => {
            keyConflict.save();
            setKeyConflict(null);
          }}
          onCancel={() => setKeyConflict(null)}
        />
      )}
    </div>
  );
}

// ─── First-run setup tab (T8b) ────────────────────────────────────────────────
//
// Surfaces the first-run wizard status (Claude detected? wmux MCP registered?
// last-completed timestamp) plus two action buttons:
//   - "Open setup wizard"  → dispatches FIRST_RUN_REOPEN_EVENT window event
//                            (T8a's AppLayout listens and re-mounts the wizard
//                            in mode='reopen').
//   - "Show keyboard cheat sheet" → force-shows the cheat sheet (as the `?`
//                            prefix action does) and closes Settings.
//
// Section name is "First-run setup" (D7-C4 — avoids collision with the
// existing "Onboarding" spotlight tutorial).
//
// Pure helpers are exported for unit tests (mirrors FirstRunWizard pattern —
// vitest runs in a `node` env without a DOM library, so we test via
// renderToStaticMarkup + pure helpers).

/** Format an ISO timestamp as YYYY-MM-DD. Returns '' for undefined / invalid. */
export function formatFirstRunDate(iso: string | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/** Locally-narrowed view of the firstRun preload bridge (matches T1 freeze). */
interface FirstRunBridge {
  check: () => Promise<FirstRunCheckResult>;
}

function firstRunBridgeOrNull(): FirstRunBridge | null {
  const api = (window as unknown as {
    electronAPI?: { firstRun?: FirstRunBridge };
  }).electronAPI;
  return api?.firstRun ?? null;
}

interface FirstRunStatusViewProps {
  status: FirstRunCheckResult | null;
  onOpenWizard: () => void;
  onShowCheatSheet: () => void;
}

/**
 * Pure presentational block exported for renderToStaticMarkup tests.
 *
 * Renders the four status rows + the two action buttons, as rows of General's
 * "Setup and reset" section (no section of its own). State + event wiring
 * lives in {@link TabFirstRunSetup}; this component just receives the data.
 */
export function FirstRunStatusView({ status, onOpenWizard, onShowCheatSheet }: FirstRunStatusViewProps) {
  const t = useT();

  const lastCompleted = status?.completedAt
    ? t('settings.firstRunSetup.lastCompleted', { date: formatFirstRunDate(status.completedAt) })
    : t('settings.firstRunSetup.notCompleted');

  const claudeFound = !!status?.status.claudeFound;
  const mcpRegistered = !!status?.status.mcpRegistered;

  const claudeStatusText = t('settings.firstRunSetup.claudeStatus', {
    status: claudeFound
      ? t('settings.firstRunSetup.statusDetected')
      : t('settings.firstRunSetup.statusNotDetected'),
  });
  const mcpStatusText = t('settings.firstRunSetup.mcpStatus', {
    status: mcpRegistered
      ? t('settings.firstRunSetup.statusRegistered')
      : t('settings.firstRunSetup.statusNotRegistered'),
  });

  return (
    <>
      <div className="settings-row scroll-mt-4" data-setting-id="firstrun" data-testid="first-run-setup-last-completed">
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0 flex flex-col gap-0.5">
            <span className="ui-field-label">{lastCompleted}</span>
            <span className="ui-field-description">{t('settings.firstRunSetupDesc')}</span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Button
              variant="secondary"
              onClick={onShowCheatSheet}
              data-testid="first-run-setup-show-cheat-sheet"
            >
              {t('settings.firstRunSetup.showCheatSheet')}
            </Button>
            <Button
              variant="secondary"
              onClick={onOpenWizard}
              data-testid="first-run-setup-open-wizard"
            >
              {t('settings.firstRunSetup.openWizard')}
            </Button>
          </div>
        </div>
      </div>

      <div className="settings-row settings-kbd-row" style={{ justifyContent: 'flex-start' }} data-testid="first-run-setup-claude-row">
        <StatusBadge ok={claudeFound} okLabel="detected" failLabel="not detected" />
        <span className="settings-kbd-desc">{claudeStatusText}</span>
      </div>

      <div className="settings-row settings-kbd-row" style={{ justifyContent: 'flex-start' }} data-testid="first-run-setup-mcp-row">
        <StatusBadge ok={mcpRegistered} okLabel="registered" failLabel="not registered" />
        <span className="settings-kbd-desc">{mcpStatusText}</span>
      </div>

      {status?.status.claudeJsonPath && (
        <SettingNote
          className="font-mono truncate"
          title={status.status.claudeJsonPath}
          data-testid="first-run-setup-claude-path"
        >
          {status.status.claudeJsonPath}
        </SettingNote>
      )}
    </>
  );
}

/**
 * Settings › First-run setup › "Show keyboard cheat sheet": shown now, like the
 * `?` prefix action, with Settings out of the way (the sheet sits under it).
 * The first-boot queue only auto-shows it after the tour, which this button
 * must not wait for.
 */
export function showCheatSheetFromSettings(): void {
  useStore.getState().setCheatSheetForceShown(true);
  useStore.getState().setSettingsPanelVisible(false);
}

function TabFirstRunSetup() {
  const [status, setStatus] = useState<FirstRunCheckResult | null>(null);

  useEffect(() => {
    const api = firstRunBridgeOrNull();
    if (!api) return;
    let cancelled = false;
    api.check()
      .then((result) => {
        if (!cancelled) setStatus(result);
      })
      .catch(() => {
        // Silent — dev shells without preload should render the empty state.
        if (!cancelled) setStatus(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleOpenWizard = useCallback(() => {
    // Cross-component contract with T8a: AppLayout listens for this event and
    // mounts <FirstRunWizard mode='reopen' />. Zero-payload CustomEvent.
    window.dispatchEvent(new CustomEvent(FIRST_RUN_REOPEN_EVENT));
  }, []);



  return (
    <FirstRunStatusView
      status={status}
      onOpenWizard={handleOpenWizard}
      onShowCheatSheet={showCheatSheetFromSettings}
    />
  );
}

export function TabLabs() {
  const t = useT();
  const compactScrollback = useStore((s) => s.terminalCompactScrollback);
  const setCompactScrollback = useStore((s) => s.setTerminalCompactScrollback);
  const sharedWebgl = useStore((s) => s.terminalSharedWebgl);
  const setSharedWebgl = useStore((s) => s.setTerminalSharedWebgl);
  const wongtty = useStore((s) => s.terminalWongtty);
  const setWongtty = useStore((s) => s.setTerminalWongtty);
  const wongttyFailure = useStore((s) => s.terminalEngineFailure);
  const [labs, setLabs] = useState<LabsStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const live = useRef(true);
  const run = useCallback((request: () => Promise<LabsStatus>) => {
    setBusy(true);
    request().then(
      (r) => { if (live.current) { setLabs(r); setFailed(false); } },
      () => { if (live.current) setFailed(true); },
    ).finally(() => { if (live.current) setBusy(false); });
  }, []);
  useEffect(() => {
    live.current = true;
    run(() => window.electronAPI.settings.getLabs());
    return () => { live.current = false; };
  }, [run]);
  // config.json's flag, when set, wins over labs.json (as in the daemon).
  const ringInConfig = labs?.ringCompressionInConfig ?? null;
  const ringOn = !!labs && (ringInConfig ?? labs.saved.ringCompression);
  return (
    <SettingsSection description={t('settings.labsIntro')}>
      <SettingRow id="labs-compact-scrollback" label={t('settings.labsCompactScrollback')} description={t('settings.labsCompactScrollbackDesc')}>
        <Toggle checked={compactScrollback} onChange={setCompactScrollback} label={t('settings.labsCompactScrollback')} />
      </SettingRow>
      <SettingRow id="labs-shared-webgl" label={t('settings.labsSharedWebgl')} description={t('settings.labsSharedWebglDesc')}>
        <Toggle checked={sharedWebgl} onChange={setSharedWebgl} label={t('settings.labsSharedWebgl')} />
      </SettingRow>
      <SettingRow id="labs-wongtty" label={t('settings.labsWongtty')} description={t('settings.labsWongttyDesc')}>
        <Toggle checked={wongtty} onChange={setWongtty} label={t('settings.labsWongtty')} />
      </SettingRow>
      {wongtty && wongttyFailure && <SettingNote tone="danger" role="alert">{t('settings.labsWongttyFailed', { message: wongttyFailure.message })}</SettingNote>}
      <SettingRow id="labs-ring-compression" label={t('settings.labsRingCompression')} description={t('settings.labsRingCompressionDesc')}>
        <Toggle
          checked={ringOn}
          disabled={!labs || busy || ringInConfig !== null}
          onChange={(on) => run(() => window.electronAPI.settings.setLabs({ ringCompression: on }))}
          label={t('settings.labsRingCompression')}
        />
      </SettingRow>
      {ringInConfig === true && <SettingNote>{t('settings.labsRingCompressionInConfig')}</SettingNote>}
      {ringInConfig === false && <SettingNote>{t('settings.labsRingCompressionOffInConfig')}</SettingNote>}
      {labs?.restartRequired && <SettingNote>
        {t('settings.labsRestartDaemon')}<br /><code className="ui-code">{labs.stopCommand}</code>
      </SettingNote>}
      {failed && <SettingNote tone="danger" role="alert">{t('settings.labsError')}{' '}
        <Button variant="secondary" disabled={busy} onClick={() => run(() => window.electronAPI.settings.getLabs())}>{t('settings.terminalEngineRetry')}</Button>
      </SettingNote>}
    </SettingsSection>
  );
}

function TabAbout() {
  const t = useT();

  return (
    <div className="settings-page">
      {/* Product header — left-aligned, name + version inline (no centered hero) */}
      <Card className="flex items-center gap-3 px-4 py-4">
        <span
          className="grid place-items-center rounded-[10px] shrink-0"
          style={{ width: 40, height: 40, backgroundColor: 'var(--surface-fill-hover)', color: 'var(--text-main)' }}
        >
          <Icon size={22}><path d="M7 1.5 L8 6 L12.5 7 L8 8 L7 12.5 L6 8 L1.5 7 L6 6 Z" /></Icon>
        </span>
        <div className="min-w-0">
          <div className="flex items-baseline gap-2">
            <span className="text-[16px] font-semibold text-[color:var(--text-main)]">wmux</span>
            {/* The version string is machine evidence. */}
            <span className="text-[11px] font-mono tabular-nums text-[color:var(--text-sub)]">v{__APP_VERSION__}</span>
          </div>
          <p data-setting-id="version" className="ui-field-description m-0 mt-0.5 truncate scroll-mt-4">
            {t(catalogKeysOn('version', window.electronAPI?.platform).labelKey)}
          </p>
        </div>
      </Card>

      <SettingsSection title={t('settings.builtWith')}>
        {[
          'Electron 41',
          'React 19 + TypeScript 5.9',
          'xterm.js 6 + node-pty',
          'Vite 5 + Tailwind CSS 3',
          'Zustand 5 + Immer',
        ].map((item) => (
          <div key={item} className="settings-row settings-kbd-row" style={{ minHeight: 36 }}>
            <span className="settings-kbd-desc">{item}</span>
          </div>
        ))}
      </SettingsSection>

      <SettingsSection title={t('settings.links')}>
        <a
          href="https://github.com/openwong2kim/wmux"
          target="_blank"
          rel="noopener noreferrer"
          className={`settings-row settings-kbd-row justify-start gap-2 text-[13px] text-[color:var(--accent-blue)] hover:underline ${FOCUS_RING}`}
          style={{ justifyContent: 'flex-start' }}
        >
          <IconExternalLink />
          <span>{t('settings.githubRepo')}</span>
        </a>
        <StarWmuxRow />
      </SettingsSection>
    </div>
  );
}

/**
 * "Star wmux on GitHub": always here, whatever the sidebar prompt's state.
 * The same action as the sidebar row (gh when signed in, else the repository
 * page), and it ends that prompt too.
 */
function StarWmuxRow() {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<'starred' | 'failed' | null>(null);
  const star = async () => {
    if (busy) return;
    setBusy(true);
    setResult(null);
    const outcome = await runStarAction();
    setBusy(false);
    if (outcome === 'starred' || outcome === 'failed') setResult(outcome);
  };
  return (
    <SettingRow id="stargithub" label={t('starPrompt.settingsLabel')} description={t('starPrompt.settingsDescription')}>
      {result === 'starred' ? (
        <span role="status" className="text-[12px] text-[color:var(--text-sub)]">{t('starPrompt.thanks')}</span>
      ) : (
        <span className="flex items-center gap-2">
          {/* Neither gh nor the browser worked: a muted reason, never a colour. */}
          {result === 'failed' && (
            <span role="status" className="text-[12px] text-[color:var(--text-sub)]">{t('starPrompt.failed')}</span>
          )}
          <Button onClick={() => { void star(); }} disabled={busy} data-testid="settings-star-github">
            {t('starPrompt.starShort')}
          </Button>
        </span>
      )}
    </SettingRow>
  );
}

// ─── SettingsPanel ─────────────────────────────────────────────────────────────

// ─── Inspect decision helpers (pure — unit-testable in the node env) ─────────
//
// The SettingsPanel behaviour that matters for inspect mode reduces to three
// pure decisions. Extracting them keeps the (DOM-bound) component thin and lets
// the node-env vitest suite assert the contract directly — the visual scroll /
// flash remains dogfood-only, but the branch logic is fully covered.

/**
 * D-esc (mandatory regression): should an Escape keypress close Settings?
 * NO while inspect is active (the overlay owns ESC → exitInspect); YES
 * otherwise — preserving the pre-inspect behaviour exactly.
 */
export function shouldEscCloseSettings(inspectModeActive: boolean): boolean {
  return !inspectModeActive;
}

/**
 * D-settings: render the collapsed floating bar (true) vs the full modal
 * (false). Collapse only when inspect minimized AND there is no pending target
 * to edit, OR the user dismissed that target back to the bar.
 */
export function shouldShowInspectBar(
  inspectMinimized: boolean,
  hasTarget: boolean,
  dismissedTarget: boolean,
): boolean {
  return inspectMinimized && (!hasTarget || dismissedTarget);
}

/**
 * D-hover: does a given editable token row match the current inspect target?
 *
 * Matched on the TOKEN ALONE — never the role. Each editable token maps to
 * exactly one TokenRow, so the token uniquely identifies the row. The click
 * role (`target.role`) stays the element's representative role for the overlay's
 * highlight/menu labeling, but a derived region routes to its source token while
 * keeping that representative role (e.g. bgOverlay border → token 'bgSurface',
 * role 'border'). Requiring role equality here would then leave that pick with
 * no matching row (bgSurface's canonical role is 'bg') and dead-click the
 * largest clickable surfaces. Token-only matching makes every routed pick open
 * its row.
 */
export function isInspectTargetRow(
  target: { token: UIThemeTokenKey; role: TokenRole } | null,
  tokenKey: UIThemeTokenKey,
): boolean {
  return target !== null && target.token === tokenKey;
}

// ─── Inspect minimized bar (D-settings) ─────────────────────────────────────
//
// While point-and-style is active, the full Settings modal shrinks to a small
// fixed corner bar so the live app underneath is visible to click. Pure prop
// component (no store) so it renders under `renderToStaticMarkup` in tests.
//
// FIXED high-contrast styling on purpose: the user may be actively breaking the
// theme tokens, so this bar must stay readable. It therefore NEVER uses
// var(--*) — every color is a self-sufficient hardcoded pair, mirroring the
// ContrastBadge rationale (plans/color-customization-inspect-mode.md §4.4).
export function InspectMinimizedBar({
  t,
  onDone,
}: {
  t: (key: string, vars?: Record<string, string | number>) => string;
  onDone: () => void;
}) {
  return (
    <div
      data-testid="inspect-minimized-bar"
      role="status"
      className="fixed bottom-4 right-4 z-50 flex items-center gap-3 rounded-[7px] px-4 py-3 shadow-2xl"
      style={{
        width: 320,
        backgroundColor: '#111827',
        color: '#F9FAFB',
        border: '1px solid #374151',
        boxShadow: '0 12px 32px rgba(0,0,0,0.6)',
      }}
    >
      <span className="inline-flex items-center shrink-0" style={{ color: '#60A5FA' }}>
        <Icon><circle cx="7" cy="7" r="3" /><line x1="7" y1="1.5" x2="7" y2="3.5" /><line x1="7" y1="10.5" x2="7" y2="12.5" /><line x1="1.5" y1="7" x2="3.5" y2="7" /><line x1="10.5" y1="7" x2="12.5" y2="7" /></Icon>
      </span>
      <span className="flex-1 text-[12px] font-medium truncate">{t('settings.inspect.picking')}</span>
      <button
        type="button"
        data-testid="inspect-done"
        onClick={onDone}
        className="shrink-0 rounded px-2.5 py-1 text-[12px] font-semibold focus-visible:outline-none focus-visible:ring-2"
        style={{ backgroundColor: '#2563EB', color: '#FFFFFF', border: '1px solid #1D4ED8' }}
      >
        {t('settings.inspect.done')}
      </button>
    </div>
  );
}

export default function SettingsPanel({ initialTab }: { initialTab?: string }) {
  const t = useT();
  const visible   = useStore((s) => s.settingsPanelVisible);
  const setVisible = useStore((s) => s.setSettingsPanelVisible);

  // Inspect mode (D-settings / D-esc). When minimized AND no target is pending,
  // render the small floating bar instead of the full modal; while inspect is
  // active the ESC handler is suppressed (the overlay owns ESC → exitInspect).
  const inspectModeActive = useStore((s) => s.inspectModeActive);
  const inspectMinimized = useStore((s) => s.inspectMinimized);
  const inspectTargetToken = useStore((s) => s.inspectTargetToken);
  const inspectXtermTarget = useStore((s) => s.inspectXtermTarget);
  const exitInspect = useStore((s) => s.exitInspect);
  const clearInspectTarget = useStore((s) => s.clearInspectTarget);

  // A pending target (overlay clicked a region/terminal slot) temporarily
  // restores the full modal so the user can edit that color — Settings stays
  // mounted the whole time (D-settings). We don't mutate the store's
  // inspectMinimized (owned by uiSlice); the local `dismissedTarget` lets the
  // user collapse back to the bar after editing without leaving inspect.
  const hasTarget = inspectTargetToken !== null || inspectXtermTarget !== null;
  const [dismissedTarget, setDismissedTarget] = useState(false);
  // Reset the dismissal whenever a *new* target arrives so the next click
  // re-expands the editor even if the previous one was dismissed.
  useEffect(() => {
    if (hasTarget) setDismissedTarget(false);
  }, [inspectTargetToken, inspectXtermTarget, hasTarget]);
  const showBar = shouldShowInspectBar(inspectMinimized, hasTarget, dismissedTarget);

  // Every id that reaches the state goes through resolveSettingsTab, so a
  // retired or unknown id (an old deep link) opens a real tab, never nothing.
  // A tab asked for from elsewhere (`openSettingsTab`) wins over the default.
  const [activeTab, setActiveTabState] = useState<TabId>(
    () => resolveSettingsTab(initialTab ?? useStore.getState().settingsInitialTab),
  );
  const setActiveTab = useCallback((id: string) => setActiveTabState(resolveSettingsTab(id)), []);
  const requestedTab = useStore((s) => s.settingsInitialTab);
  useEffect(() => {
    if (!requestedTab) return;
    setActiveTab(requestedTab);
    useStore.getState().clearSettingsInitialTab();
  }, [requestedTab, setActiveTab]);
  const ownedDialogs = useRef(0);
  const registerOwnedDialog = useCallback((delta: number) => { ownedDialogs.current += delta; }, []);
  const [searchQuery, setSearchQuery] = useState('');
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const searchHits = useMemo(
    () => matchSettings(
      searchQuery,
      t,
      SETTINGS_CATALOG
        .filter((entry) => catalogEntryOnPlatform(entry, window.electronAPI?.platform))
        .map((entry) => catalogEntryFor(entry, window.electronAPI?.platform)),
    ),
    [searchQuery, t],
  );
  const searching = searchQuery.trim().length > 0;

  const jumpTo = useCallback((id: string) => {
    const entry = SETTINGS_CATALOG.find((item) => item.id === id);
    if (!entry) return;
    setSearchQuery('');
    setActiveTab(entry.tab);
    setHighlightId(id);
  }, [setActiveTab]);

  useEffect(() => {
    if (!highlightId || searching) return;
    const el = panelRef.current?.querySelector<HTMLElement>(`[data-setting-id="${highlightId}"]`);
    el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    el?.classList.add('settings-flash');
    const timer = window.setTimeout(() => {
      el?.classList.remove('settings-flash');
      setHighlightId(null);
    }, 1600);
    return () => window.clearTimeout(timer);
  }, [highlightId, searching, activeTab]);

  // When a target arrives while collapsed, surface the editor on the Appearance
  // tab so the auto-opened TokenRow / xterm slot is actually on screen.
  useEffect(() => {
    if (hasTarget && !dismissedTarget) setActiveTab('appearance');
  }, [hasTarget, dismissedTarget, setActiveTab]);

  const TAB_META: Record<TabId, { label: string; icon: ReactNode }> = {
    general:              { label: t('settings.tabGeneral'),       icon: <IconGeneral /> },
    appearance:           { label: t('settings.tabAppearance'),    icon: <IconAppearance /> },
    terminal:             { label: t('settings.tabTerminal'),      icon: <IconTerminal /> },
    shortcuts:            { label: t('settings.tabKeyboard'),      icon: <IconShortcuts /> },
    notifications:        { label: t('settings.tabNotifications'), icon: <IconNotifications /> },
    labs:                 { label: t('settings.tabLabs'),          icon: <IconLabs /> },
    'claude-integration': { label: t('settings.tabClaudeCode'),    icon: <IconClaude /> },
    accounts:             { label: t('settings.tabAccounts'),      icon: <IconUsers /> },
    factory:              { label: t('settings.tabFactory'),       icon: <IconRobot /> },
    roles:                { label: t('settings.tabRoles'),         icon: <IconRobot /> },
    tokens:               { label: t('settings.tabTokens'),        icon: <IconAgents /> },
    browser:              { label: t('settings.tabBrowser'),       icon: <IconBrowser /> },
    'computer-use':       { label: t('settings.tabComputerUse'),   icon: <IconComputer /> },
    remote:               { label: t('settings.tabRemote'),        icon: <IconRemoteDevices /> },
    lanlink:              { label: t('settings.tabLan'),           icon: <IconLanLink /> },
    about:                { label: t('settings.tabAbout'),         icon: <IconAbout /> },
  };

  // Close on Escape (D-esc). While inspect is active the overlay owns ESC
  // (ESC → exitInspect, leaving Settings mounted), so this handler MUST NOT
  // close Settings — it no-ops. When inspect is NOT active, ESC closes Settings
  // exactly as before (mandatory regression: the non-inspect path is unchanged).
  useEffect(() => {
    if (!visible) return;
    const handler = (e: KeyboardEvent) => {
      // A dialog Settings opened owns the keyboard (see useOwnedDialog).
      if (ownedDialogs.current > 0) return;
      // The palette and the notification panel float above every page and
      // own their keys: Escape closes them first, never Settings underneath.
      const above = useStore.getState();
      if (above.commandPaletteVisible || above.notificationPanelVisible) return;
      if ((e.metaKey || e.ctrlKey) && (e.key === 'f' || e.key === 'F')) {
        e.preventDefault();
        e.stopPropagation();
        searchRef.current?.focus();
        return;
      }
      if (e.key === 'Escape') {
        // suppressed while inspect active — overlay handles ESC (D-esc).
        if (!shouldEscCloseSettings(inspectModeActive)) return;
        if (searchQuery.trim()) {
          e.stopPropagation();
          setSearchQuery('');
          return;
        }
        e.stopPropagation();
        setVisible(false);
      }
    };
    window.addEventListener('keydown', handler, { capture: true });
    return () => window.removeEventListener('keydown', handler, { capture: true });
  }, [visible, setVisible, inspectModeActive, searchQuery]);

  if (!visible) return null;

  // D-settings: collapsed to the floating bar while picking. "Done" exits
  // inspect; Settings stays mounted (exitInspect keeps settingsPanelVisible).
  if (showBar) {
    return <InspectMinimizedBar t={t} onDone={() => exitInspect()} />;
  }

  // Close affordances (X / footer Close / backdrop). When inspect is active the
  // full modal is only a temporary editor for a pending target — closing it
  // collapses back to the floating bar so the user keeps picking, rather than
  // tearing the whole Settings panel down out from under the overlay. When
  // inspect is NOT active, this closes Settings as before.
  const handleClose = () => {
    if (inspectModeActive) {
      setDismissedTarget(true);
      // Integration contract: clear the pending target so the overlay resumes
      // hover inspection (overlayShouldCapture flips back to true). Without this
      // the target stays set, the overlay keeps yielding capture, and the user
      // can never hover-pick a second region — inspect is stranded after one
      // click. This collapses Settings to the floating bar and re-arms picking.
      clearInspectTarget();
      return;
    }
    setVisible(false);
  };

  return (
    // A rail page: Settings fills the sheet in place of the Workspaces page
    // (RailPage), with its own section nav on the left — an app screen, not a
    // dialog stacked on top. Esc (keydown handler above) or the header X go
    // back to Workspaces. `ui-surface` scopes the quiet-surface tokens
    // (hairlines, flat buttons, 10px inputs) to it.
    <OwnedDialogContext.Provider value={registerOwnedDialog}>
    <div
      className="ui-surface settings-screen wmux-page flex flex-col"
      data-rail-page="settings"
      style={{ backgroundColor: 'var(--bg-base)' }}
    >
      {/* Panel — fills the full-bleed surface */}
      <div
        ref={panelRef}
        className="flex flex-col flex-1 min-h-0 overflow-hidden"
        style={{ backgroundColor: 'var(--bg-base)' }}
      >
        {/* Header */}
        <div className="settings-header shrink-0">
          <h2 className="settings-header-title">{t('settings.title')}</h2>
          <UiButton
            variant="icon"
            className="settings-header-close"
            onClick={handleClose}
            aria-label={t('settings.close')}
          >
            <IconX />
          </UiButton>
        </div>

        {/* Body: left nav + right content */}
        <div className="flex flex-1 min-h-0">
          {/* Left tab navigation */}
          <nav className="settings-nav" aria-label={t('settings.title')}>
            <div className="settings-nav-search">
              <Input
                ref={searchRef}
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={t('settings.searchPlaceholder')}
                aria-label={t('settings.searchPlaceholder')}
                data-testid="settings-search"
              />
              <p className="settings-nav-count" aria-live="polite">
                {searching
                  ? (searchHits.length
                    ? t('settings.searchMatches', { n: searchHits.length })
                    : t('settings.searchNoMatches', { query: searchQuery.trim() }))
                  : ''}
              </p>
            </div>
            <div className="settings-nav-list">
              {SETTINGS_NAV_GROUPS.map((group) => (
                <div key={group.id} className="settings-nav-group">
                  {group.labelKey && (
                    <div className="settings-nav-heading">{t(group.labelKey)}</div>
                  )}
                  {group.tabs.map((tabId) => {
                    const tab = TAB_META[tabId];
                    const isActive = !searching && activeTab === tabId;
                    const hits = searching ? tabHitCount(tabId, searchHits) : 0;
                    return (
                      <button
                        key={tabId}
                        type="button"
                        data-settings-tab={tabId}
                        onClick={() => {
                          setSearchQuery('');
                          setActiveTab(tabId);
                        }}
                        aria-current={isActive ? 'page' : undefined}
                        data-dim={searching && hits === 0 ? 'true' : undefined}
                        className={`settings-nav-row ${FOCUS_RING}`}
                      >
                        <span className="settings-nav-icon inline-flex items-center leading-none">
                          {tab.icon}
                        </span>
                        <span className="flex-1 truncate">{tab.label}</span>
                        {searching && hits > 0 && (
                          <span className="settings-nav-hits">{hits}</span>
                        )}
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
          </nav>

          {/* Right content — scrolls full-width, but the content column is
              centered at a readable max-width so full-bleed doesn't stretch
              toggle rows across the whole screen. */}
          <div className="settings-content">
            <div className="settings-column">
              {searching ? (
                <SettingsSearchResults
                  query={searchQuery}
                  hits={searchHits}
                  tabLabel={(tab) => TAB_META[tab].label}
                  t={t}
                  onJump={jumpTo}
                />
              ) : (
                <>
                  <h1 className="settings-page-title" data-testid="settings-page-title">{TAB_META[activeTab].label}</h1>
                  <div className="settings-page" data-settings-page={activeTab}>
                    {activeTab === 'general'            && <TabGeneral />}
                    {activeTab === 'appearance'         && <TabAppearance />}
                    {activeTab === 'terminal'           && <TabTerminal />}
                    {activeTab === 'shortcuts'          && <TabShortcuts />}
                    {activeTab === 'notifications'      && <TabNotifications />}
                    {activeTab === 'labs'               && <TabLabs />}
                    {activeTab === 'claude-integration' && <TabClaudeCode />}
                    {activeTab === 'accounts'           && <><AccountsSection /><AgyAccountsSection /></>}
                    {activeTab === 'factory'            && <FactoryTab />}
                    {activeTab === 'roles'              && <TabRoles />}
          {activeTab === 'tokens'             && <TokenUsageTab onOpenTab={setActiveTab} />}
                    {activeTab === 'browser'            && <TabBrowser />}
                    {activeTab === 'computer-use'       && <TabComputerUse />}
                    {activeTab === 'remote'             && <TabRemote />}
                    {activeTab === 'lanlink'            && <><LanConnectionsLink /><LanLinkSection /><A2aRemoteSection /><RemoteSpawnSection /></>}
                    {activeTab === 'about'              && <TabAbout />}
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
    </OwnedDialogContext.Provider>
  );
}
