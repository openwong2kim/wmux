/**
 * D2 — the reboot-recovery pill re-asserts the role's bound model.
 *
 * The pill (Pane.tsx, `resumeHint && resumePtyReady && !supervision` IIFE) takes
 * precedence right after a reboot and constructs its own resume-command strings
 * typed straight to the PTY. Round 1 fixed the persistent chip
 * (buildPaneResumeCommand) but NOT this pill, so a role-bound pane recovering
 * right after a reboot resumed WITHOUT its bound `--model` — contradicting the
 * "a bound model survives a reboot" guarantee.
 *
 * `planRecoveryPillType` is the pure decision the pill's primary click performs.
 * The repo's vitest runs node-env (no jsdom / RTL — see the sibling
 * Pane.enforcedModelBadge.test.ts), so we assert the exact typed string here
 * rather than mounting the component and spying on window.electronAPI.pty.write.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AUTO_RESUME_CONTINUE_PROMPT, AUTO_RESUME_UNREADABLE_RETRIES, AUTO_RESUME_UNREADABLE_RETRY_MS, autoResumeRetryDelay, claimAutoResume, markResumePillUsed, releaseAutoResume, planAutoResume, planRecoveryPillType, recoveryPillTarget, resolveRecoveryPillPermissions, forgetAutoResumeClaims, mayAutoResume } from '../Pane';
import type { RoleBinding } from '../../../../shared/orchestratorRole';
import { FOLDER_TRUST_LAUNCH_REFUSAL, FOLDER_TRUST_UNREADABLE_REFUSAL } from '../../../../shared/folderTrustWording';

const SID = 'a1b2c3d4-0000-0000-0000-9f8e7d6c5b4a';
// A Reviewer role bound to claude/haiku — the fleet guarantee under test.
const reviewer: RoleBinding = { agent: 'claude', model: 'haiku' };

describe('planRecoveryPillType — role model on the launcher-prefixed variants', () => {
  it('forceSkip whole line (toggle ON) injects --model and clears the hint', () => {
    const plan = planRecoveryPillType({
      launcher: 'claude',
      sessionId: SID,
      permFlag: '--dangerously-skip-permissions',
      forceSkip: true,
      resumeStage: 0,
      roleBinding: reviewer,
    });
    expect(plan).toMatchObject({
      text: `claude --model haiku --dangerously-skip-permissions --resume ${SID}`,
      clearHint: true,
      advanceStage: false,
      rewritten: true,
    });
  });

  it('session picker (no session) injects --model but ignores forceSkip (#1916, #1946)', () => {
    const plan = planRecoveryPillType({
      launcher: 'claude',
      sessionId: undefined,
      permFlag: '--dangerously-skip-permissions',
      forceSkip: true,
      resumeStage: 0,
      roleBinding: reviewer,
    });
    expect(plan?.text).toBe('claude --model haiku --resume');
    expect(plan?.rewritten).toBe(true);
  });

  it('default-mode whole line (toggle OFF, no permission flag) injects --model in one click', () => {
    const plan = planRecoveryPillType({
      launcher: 'claude',
      sessionId: SID,
      permFlag: '',
      forceSkip: false,
      resumeStage: 0,
      roleBinding: reviewer,
    });
    expect(plan).toMatchObject({
      text: `claude --model haiku --resume ${SID}`,
      clearHint: true,
      advanceStage: false,
      rewritten: true,
    });
  });

  it('no-binding session picker (--resume) injects --model', () => {
    const plan = planRecoveryPillType({
      launcher: 'claude',
      sessionId: undefined,
      permFlag: '',
      forceSkip: false,
      resumeStage: 0,
      roleBinding: reviewer,
    });
    expect(plan?.text).toBe('claude --model haiku --resume');
    expect(plan?.clearHint).toBe(true);
  });
});

describe('planRecoveryPillType — two-stage assembly puts the model on the base', () => {
  it('stage 0 types the permission-restore base WITH the model, then advances', () => {
    const plan = planRecoveryPillType({
      launcher: 'claude',
      sessionId: SID,
      permFlag: '--permission-mode plan',
      forceSkip: false,
      resumeStage: 0,
      roleBinding: reviewer,
    });
    expect(plan).toMatchObject({
      text: 'claude --model haiku --permission-mode plan',
      clearHint: false,
      advanceStage: true,
      rewritten: true,
    });
  });

  it('stage 1 continuation is a bare resume fragment — NOT launcher-prefixed, NOT rewritten', () => {
    const plan = planRecoveryPillType({
      launcher: 'claude',
      sessionId: SID,
      permFlag: '--permission-mode plan',
      forceSkip: false,
      resumeStage: 1,
      roleBinding: reviewer,
    });
    // The fragment carries no launcher stem, so applyRoleBinding no-ops on it —
    // the model must NOT be injected here (it already rode the stage-0 base).
    expect(plan?.text).toBe(` --resume ${SID}`);
    expect(plan?.text).not.toContain('--model');
    expect(plan?.rewritten).toBe(false);
    expect(plan?.clearHint).toBe(true);
  });

  it('the two typed fragments assemble into one valid line carrying --model', () => {
    const base = planRecoveryPillType({
      launcher: 'claude', sessionId: SID, permFlag: '--permission-mode plan',
      forceSkip: false, resumeStage: 0, roleBinding: reviewer,
    });
    const cont = planRecoveryPillType({
      launcher: 'claude', sessionId: SID, permFlag: '--permission-mode plan',
      forceSkip: false, resumeStage: 1, roleBinding: reviewer,
    });
    // Stage 0 types the base (no clear); stage 1 appends the fragment. What the
    // shell ends up with is base + fragment on a single line.
    const assembled = `${base?.text}${cont?.text}`;
    expect(assembled).toBe(`claude --model haiku --permission-mode plan --resume ${SID}`);
  });
});

// #1677 — the pill's explicit "skip permissions: OFF" wins over a role's
// skipPermissions; model/effort injection is unchanged.
describe('planRecoveryPillType — role skipPermissions vs the toggle', () => {
  const skipRole: RoleBinding = { agent: 'claude', model: 'haiku', skipPermissions: true };

  it('toggle OFF: the permission-restore base carries no skip flag', () => {
    const plan = planRecoveryPillType({
      launcher: 'claude', sessionId: SID, permFlag: '--permission-mode plan',
      forceSkip: false, resumeStage: 0, roleBinding: skipRole,
    });
    expect(plan?.text).toBe('claude --model haiku --permission-mode plan');
  });

  it('toggle OFF without a captured mode: one line, still no skip flag', () => {
    const plan = planRecoveryPillType({
      launcher: 'claude', sessionId: SID, permFlag: '',
      forceSkip: false, resumeStage: 0, roleBinding: skipRole,
    });
    expect(plan?.text).toBe(`claude --model haiku --resume ${SID}`);
  });

  it('toggle ON: exactly one skip flag', () => {
    const plan = planRecoveryPillType({
      launcher: 'claude', sessionId: SID, permFlag: '--dangerously-skip-permissions',
      forceSkip: true, resumeStage: 0, roleBinding: skipRole,
    });
    expect(plan?.text).toBe(`claude --model haiku --dangerously-skip-permissions --resume ${SID}`);
  });

  it('codex (no toggle) still gets the role skip flag', () => {
    const plan = planRecoveryPillType({
      launcher: 'codex', sessionId: 'sess-77', permFlag: '',
      forceSkip: false, resumeStage: 0, roleBinding: { agent: 'codex', skipPermissions: true },
    });
    expect(plan?.text).toBe('codex --dangerously-bypass-approvals-and-sandbox resume sess-77');
  });

  // #1681 — a skip flag in the role's args used to survive an explicit OFF.
  it('toggle OFF drops the skip flag from the role args on both stages, keeping the other args', () => {
    const argsRole: RoleBinding = { agent: 'claude', model: 'haiku', args: '--dangerously-skip-permissions --verbose' };
    const stage0 = planRecoveryPillType({
      launcher: 'claude', sessionId: SID, permFlag: '--permission-mode plan',
      forceSkip: false, resumeStage: 0, roleBinding: argsRole,
    });
    expect(stage0?.text).toBe('claude --model haiku --permission-mode plan --verbose');
    const oneLine = planRecoveryPillType({
      launcher: 'claude', sessionId: undefined, permFlag: '',
      forceSkip: false, resumeStage: 0, roleBinding: argsRole,
    });
    expect(oneLine?.text).toBe('claude --model haiku --resume --verbose');
  });

  it('codex (no toggle) keeps a skip flag in the role args', () => {
    const plan = planRecoveryPillType({
      launcher: 'codex', sessionId: 'sess-77', permFlag: '',
      forceSkip: false, resumeStage: 0, roleBinding: { agent: 'codex', args: '--yolo' },
    });
    expect(plan?.text).toBe('codex resume sess-77 --yolo');
  });
});

describe('planRecoveryPillType — gates that must NOT rewrite', () => {
  it('no role binding → command is untouched (the fix does not touch the unbound path)', () => {
    const plan = planRecoveryPillType({
      launcher: 'claude',
      sessionId: SID,
      permFlag: '--dangerously-skip-permissions',
      forceSkip: true,
      resumeStage: 0,
      roleBinding: undefined,
    });
    expect(plan?.text).toBe(`claude --dangerously-skip-permissions --resume ${SID}`);
    expect(plan?.text).not.toContain('--model');
    expect(plan?.rewritten).toBe(false);
  });

  it('binding names a DIFFERENT agent than the launcher → no injection (applyRoleBinding gate)', () => {
    const plan = planRecoveryPillType({
      launcher: 'claude',
      sessionId: SID,
      permFlag: '',
      forceSkip: false,
      resumeStage: 0,
      roleBinding: { agent: 'codex', model: 'gpt-5.5' },
    });
    expect(plan?.text).toBe(`claude --resume ${SID}`);
    expect(plan?.rewritten).toBe(false);
  });

  it('codex binding on a codex launcher injects --model (launcher-agnostic)', () => {
    const plan = planRecoveryPillType({
      launcher: 'codex',
      sessionId: 'sess-77',
      permFlag: '',
      forceSkip: false,
      resumeStage: 0,
      roleBinding: { agent: 'codex', model: 'gpt-5.5' },
    });
    expect(plan?.text).toBe('codex --model gpt-5.5 resume sess-77');
    expect(plan?.rewritten).toBe(true);
  });

  it('non-resumable launcher → null (pill should not have shown)', () => {
    expect(
      planRecoveryPillType({
        launcher: 'gemini',
        sessionId: SID,
        permFlag: '',
        forceSkip: false,
        resumeStage: 0,
        roleBinding: reviewer,
      }),
    ).toBeNull();
  });
});

// A folder the daemon reports gone (cwdMissing) wins over a pane cwd that
// still names it: the pill offers only the notice and Copy, and nothing is
// resumed on start.
describe('cwdMissing — the pill and the automatic resume', () => {
  const gone = { agent: 'claude', cwd: '/repo/wt-gone', sessionId: SID, cwdMissing: true };

  it('the pill takes the lost-folder branch even when the pane cwd matches', () => {
    expect(recoveryPillTarget(gone, 'claude', true)).toEqual({ exactOk: false, lostFolder: true });
    expect(recoveryPillTarget(gone, 'claude', false)).toEqual({ exactOk: false, lostFolder: true });
    expect(recoveryPillTarget({ ...gone, cwdMissing: undefined }, 'claude', true)).toEqual({ exactOk: true, lostFolder: false });
    expect(recoveryPillTarget(gone, 'codex', true)).toEqual({ exactOk: false, lostFolder: false });
  });

  it('nothing is typed on start for a gone folder, even from a matching cwd', () => {
    expect(planAutoResume({ enabled: true, agent: 'claude', binding: gone, paneCwds: ['/repo/wt-gone'], roleBinding: undefined })).toBeNull();
  });
});

describe('planAutoResume — Codex panes resume themselves on app start', () => {
  const binding = { agent: 'codex', cwd: 'C:/git/Heartbound', sessionId: SID };

  it('resumes the exact Codex thread when the binding matches the pane cwd', () => {
    expect(planAutoResume({ enabled: true, agent: 'codex', binding, paneCwds: ['C:/git/Heartbound'], roleBinding: undefined }))
      .toBe(`codex resume ${SID}`);
  });

  it('never types a Claude permission flag on a Codex line', () => {
    const line = planAutoResume({
      enabled: true,
      agent: 'codex',
      binding: { ...binding, permissionMode: 'acceptEdits' },
      paneCwds: ['C:/git/Heartbound'],
      roleBinding: undefined,
    });
    expect(line).toBe(`codex resume ${SID}`);
  });

  it('never types the bypass flag for a role with skipPermissions', () => {
    expect(planAutoResume({
      enabled: true, agent: 'codex', binding, paneCwds: ['C:/git/Heartbound'],
      roleBinding: { agent: 'codex', skipPermissions: true },
    })).toBe(`codex resume ${SID}`);
  });

  it('drops the bypass flag from the role args', () => {
    expect(planAutoResume({
      enabled: true, agent: 'codex', binding, paneCwds: ['C:/git/Heartbound'],
      roleBinding: { agent: 'codex', args: '--dangerously-bypass-approvals-and-sandbox' },
    })).toBe(`codex resume ${SID}`);
  });

  it('types nothing when the binding belongs to another agent or folder, or the setting is off', () => {
    expect(planAutoResume({ enabled: true, agent: 'codex', binding: { ...binding, agent: 'claude' }, paneCwds: ['C:/git/Heartbound'], roleBinding: undefined }))
      .toBeNull();
    expect(planAutoResume({ enabled: true, agent: 'codex', binding, paneCwds: ['C:/elsewhere'], roleBinding: undefined }))
      .toBeNull();
    expect(planAutoResume({ enabled: false, agent: 'codex', binding, paneCwds: ['C:/git/Heartbound'], roleBinding: undefined }))
      .toBeNull();
  });
});

describe('planAutoResume — Claude panes resume themselves on app start', () => {
  const binding = { agent: 'claude', cwd: 'C:/git/wmux', sessionId: SID };

  it('resumes the exact conversation when the binding matches the pane cwd', () => {
    expect(planAutoResume({ enabled: true, agent: 'claude', binding, paneCwds: ['c:/git/wmux/'], roleBinding: undefined }))
      .toBe(`claude --resume ${SID}`);
  });

  // #1946: `claude --continue` would reopen the same newest conversation in
  // every recovered pane sharing the folder. Without an exact binding nothing
  // is typed; the pill stays up and offers the session picker.
  it('types nothing without a matching binding, leaving the pill', () => {
    expect(planAutoResume({ enabled: true, agent: 'claude', binding: undefined, paneCwds: ['C:/git/wmux'], roleBinding: undefined }))
      .toBeNull();
    expect(planAutoResume({ enabled: true, agent: 'claude', binding, paneCwds: ['C:/elsewhere'], roleBinding: undefined }))
      .toBeNull();
    expect(planAutoResume({ enabled: true, agent: 'claude', binding: { ...binding, agent: 'codex' }, paneCwds: ['C:/git/wmux'], roleBinding: undefined }))
      .toBeNull();
  });

  it('restores the captured permission mode on one line, and never adds bypass', () => {
    const line = planAutoResume({
      enabled: true,
      agent: 'claude',
      binding: { ...binding, permissionMode: 'acceptEdits' },
      paneCwds: ['C:/git/wmux'],
      roleBinding: undefined,
    });
    expect(line).toContain(`--resume ${SID}`);
    expect(line).toContain('acceptEdits');
    expect(line).not.toContain('--dangerously-skip-permissions');
    expect(planAutoResume({ enabled: true, agent: 'claude', binding, paneCwds: [], roleBinding: undefined }))
      .toBeNull();
  });

  it('never adds --dangerously-skip-permissions for a saved bypassPermissions mode', () => {
    const line = planAutoResume({
      enabled: true,
      agent: 'claude',
      binding: { ...binding, permissionMode: 'bypassPermissions' },
      paneCwds: ['C:/git/wmux'],
      roleBinding: undefined,
    });
    expect(line).toBe(`claude --resume ${SID}`);
  });

  it('leaves other agents and non-agent panes alone', () => {
    expect(planAutoResume({ enabled: true, agent: 'codex', binding: undefined, paneCwds: [], roleBinding: undefined })).toBeNull();
    expect(planAutoResume({ enabled: true, agent: undefined, binding: undefined, paneCwds: [], roleBinding: undefined })).toBeNull();
  });
});

describe('planAutoResume — never types into a pane whose agent is already running', () => {
  // The daemon now survives an app quit, so a pane it recovered once keeps its
  // resume hint across app restarts while the resumed Claude runs in it. Typing
  // the resume line then lands in Claude's own input box, once per restart.
  const binding = { agent: 'claude', cwd: 'C:/git/wmux', sessionId: SID };
  const base = { enabled: true, agent: 'claude', binding, paneCwds: ['C:/git/wmux'], roleBinding: undefined } as const;

  it('stays out while the shell reports a running command or the agent process is alive', () => {
    expect(planAutoResume({ ...base, commandRunning: true })).toBeNull();
    expect(planAutoResume({ ...base, agentAlive: true })).toBeNull();
  });

  it('the Pane effect re-checks liveness right before writing', () => {
    const source = readFileSync(resolve(__dirname, '../Pane.tsx'), 'utf8');
    expect(source).toMatch(/commandRunningByPtyId\[ptyId\] === true \|\| agentAliveByPtyId\[ptyId\] === true\) \{[\s\S]{0,200}?clearResumeHint\(ptyId\);\s*return;/);
  });

  it('the planner gets the live signals, and the pill hides while the agent runs', () => {
    const source = readFileSync(resolve(__dirname, '../Pane.tsx'), 'utf8');
    expect(source).toMatch(/commandRunning: useStore\.getState\(\)\.commandRunningByPtyId\[ptyId\],\s*agentAlive: useStore\.getState\(\)\.agentAliveByPtyId\[ptyId\],/);
    expect(source).toMatch(/\{resumeHint && !resumeAgentLive && /);
  });

  it('still resumes at an idle prompt, or when neither signal is known', () => {
    expect(planAutoResume({ ...base, commandRunning: false, agentAlive: false })).toBe(`claude --resume ${SID}`);
    expect(planAutoResume({ ...base })).toBe(`claude --resume ${SID}`);
  });
});

describe('planAutoResume — the opt-in setting (#1826)', () => {
  const binding = { agent: 'claude', cwd: 'C:/git/wmux', sessionId: SID };

  it('types nothing into a recovered Claude pane while the setting is off', () => {
    expect(planAutoResume({ enabled: false, agent: 'claude', binding, paneCwds: ['C:/git/wmux'], roleBinding: undefined }))
      .toBeNull();
    expect(planAutoResume({ enabled: false, agent: 'claude', binding: undefined, paneCwds: ['C:/git/wmux'], roleBinding: undefined }))
      .toBeNull();
  });

  it('the Pane effect reads the setting at decision time and re-checks it before writing', () => {
    // No Pane mount harness exists; pin the wiring so the only pty.write path
    // of this feature cannot bypass the choice (resumeOnStartFor).
    const source = readFileSync(resolve(__dirname, '../Pane.tsx'), 'utf8');
    expect(source).toMatch(/planAutoResume\(\{\s*\.\.\.resumeOnStartFor\(useStore\.getState\(\), \{ ptyId \}\),/);
    expect(source).not.toMatch(/\.claudeResumeOnStart/);
    // Not a subscription: flipping the switch on must not type into panes
    // that already show the pill.
    expect(source).not.toMatch(/useStore\(\(s\) => resumeOnStartFor/);
    expect(source).toMatch(/\[ptyId, resumePtyReady, resumeHint, resumeBinding, supervision, chatV2OwnsPane\]\);/);
    expect(source).toMatch(/if \(!resumeOnStartFor\(useStore\.getState\(\), \{ ptyId \}\)\.enabled\) return;[^\n]*\n\s*if \(useStore\.getState\(\)\.resumeHintByPtyId/);
    // The line is planned again right before it is typed, so a choice taken back
    // during the wait types nothing, a permission mode included.
    expect(source).toMatch(/const line = planLine\(now\.resumeWasRunning === true\);\s*if \(!line\) return;\s*if \(!claimAutoResume/);
  });
});

describe('mayAutoResume — a pane that shows the pill waits for the person', () => {
  it('a choice switched on later is for the next restart, not for the pane already on offer', () => {
    forgetAutoResumeClaims();
    expect(mayAutoResume('p-pill', false)).toBe(false);
    expect(mayAutoResume('p-pill', true)).toBe(false); // a later pass, the item now checked
    expect(claimAutoResume('p-pill')).toBe(false);
    expect(mayAutoResume('p-on', true)).toBe(true);
    expect(mayAutoResume('p-on', true)).toBe(true); // asking alone uses nothing up
    forgetAutoResumeClaims(); // the next daemon recovered the panes
    expect(mayAutoResume('p-pill', true)).toBe(true);
  });

  it('the Pane effect asks it once the resume is on offer, before the shell is ready', () => {
    const source = readFileSync(resolve(__dirname, '../Pane.tsx'), 'utf8');
    expect(source).toMatch(/if \(!ptyId \|\| !resumeHint \|\| !mayAutoResume\(ptyId, resumeOnStartFor\(useStore\.getState\(\), \{ ptyId \}\)\.enabled\)\) return;\s*if \(!resumePtyReady /);
  });
});

describe('planAutoResume — the permission mode through the workspace\'s own choice', () => {
  const base = {
    enabled: true, agent: 'claude', paneCwds: ['C:/git/wmux'], roleBinding: undefined,
    binding: { agent: 'claude', cwd: 'C:/git/wmux', sessionId: SID, permissionMode: 'bypassPermissions' as const },
  };
  const BYPASS = `claude --dangerously-skip-permissions --resume ${SID}`;

  it('brings Claude Code back in bypassPermissions only with keepBypass', () => {
    expect(planAutoResume({ ...base, keepBypass: true })).toBe(BYPASS);
    expect(planAutoResume({ ...base, keepBypass: true, wasRunning: true })).toBe(`${BYPASS} "${AUTO_RESUME_CONTINUE_PROMPT}"`);
    expect(planAutoResume({ ...base, keepBypass: false })).toBe(`claude --resume ${SID}`);
    expect(planAutoResume({ ...base })).toBe(`claude --resume ${SID}`);
  });

  it('types the flag once when the role skips permissions too', () => {
    const roleBinding = { agent: 'claude', skipPermissions: true } as never;
    expect(planAutoResume({ ...base, keepBypass: true, roleBinding })).toBe(BYPASS);
    expect(planAutoResume({ ...base, roleBinding })).toBe(`claude --resume ${SID}`);
  });

  it('adds no bypass to a session that did not run in it, whatever the role says', () => {
    const roleBinding = { agent: 'claude', skipPermissions: true } as never;
    for (const [permissionMode, line] of [
      ['acceptEdits', `claude --permission-mode acceptEdits --resume ${SID}`],
      [undefined, `claude --resume ${SID}`],
    ] as const) {
      expect(planAutoResume({ ...base, keepBypass: true, roleBinding, binding: { ...base.binding, permissionMode } })).toBe(line);
    }
  });

  it('never adds one to Codex, and types nothing while off', () => {
    const codex = { ...base, agent: 'codex', binding: { ...base.binding, agent: 'codex' } };
    expect(planAutoResume({ ...codex, keepBypass: true, roleBinding: { agent: 'codex', skipPermissions: true } as never })).toBe(`codex resume ${SID}`);
    expect(planAutoResume({ ...base, enabled: false, keepBypass: true })).toBeNull();
  });
});

describe('planAutoResume — session id validation', () => {
  it('types only a well-formed session id, otherwise types nothing (#1946)', () => {
    const base = { enabled: true, agent: 'claude', paneCwds: ['C:/git/wmux'], roleBinding: undefined };
    expect(planAutoResume({ ...base, binding: { agent: 'claude', cwd: 'C:/git/wmux', sessionId: SID } }))
      .toBe(`claude --resume ${SID}`);
    for (const sessionId of ['not a session id', `${SID} extra`, 'rollout-2026-10-01', SID.toUpperCase(), '']) {
      expect(planAutoResume({ ...base, binding: { agent: 'claude', cwd: 'C:/git/wmux', sessionId, permissionMode: 'acceptEdits' } }))
        .toBeNull();
    }
  });
});

describe('planAutoResume — a turn the old daemon died in is continued', () => {
  const PROMPT = `"${AUTO_RESUME_CONTINUE_PROMPT}"`;
  const claude = { enabled: true, agent: 'claude', binding: { agent: 'claude', cwd: 'C:/git/wmux', sessionId: SID }, paneCwds: ['C:/git/wmux'], roleBinding: undefined };
  const codex = { enabled: true, agent: 'codex', binding: { agent: 'codex', cwd: 'C:/git/Heartbound', sessionId: SID }, paneCwds: ['C:/git/Heartbound'], roleBinding: undefined };

  it('appends the quoted prompt after the session id when the agent was running', () => {
    expect(planAutoResume({ ...claude, wasRunning: true })).toBe(`claude --resume ${SID} ${PROMPT}`);
    expect(planAutoResume({ ...codex, wasRunning: true })).toBe(`codex resume ${SID} ${PROMPT}`);
  });

  it('puts the prompt after the permission flag and the id on a one-line restore', () => {
    const line = planAutoResume({ ...claude, binding: { ...claude.binding, permissionMode: 'acceptEdits' }, wasRunning: true });
    expect(line).toMatch(new RegExp(`acceptEdits --resume ${SID} "${AUTO_RESUME_CONTINUE_PROMPT.replace(/\./g, '\\.')}"$`));
  });

  it('adds nothing when the agent was idle or the daemon did not say', () => {
    expect(planAutoResume({ ...claude, wasRunning: false })).toBe(`claude --resume ${SID}`);
    expect(planAutoResume({ ...claude })).toBe(`claude --resume ${SID}`);
    expect(planAutoResume({ ...codex, wasRunning: false })).toBe(`codex resume ${SID}`);
  });

  it('keeps every guard: nothing is typed into a running agent, or without an exact binding', () => {
    expect(planAutoResume({ ...claude, wasRunning: true, commandRunning: true })).toBeNull();
    expect(planAutoResume({ ...claude, wasRunning: true, agentAlive: true })).toBeNull();
    expect(planAutoResume({ ...claude, wasRunning: true, agentSighted: true })).toBeNull();
    expect(planAutoResume({ ...claude, wasRunning: true, binding: undefined })).toBeNull();
    expect(planAutoResume({ ...claude, wasRunning: true, enabled: false })).toBeNull();
  });

  it('is a plain ASCII sentence one pair of double quotes keeps literal in pwsh, cmd and POSIX shells', () => {
    expect(AUTO_RESUME_CONTINUE_PROMPT).toMatch(/^[A-Za-z ,.]+$/);
  });

  it('the Resume pill never carries the prompt', () => {
    const plan = planRecoveryPillType({ launcher: 'claude', sessionId: SID, permFlag: '', forceSkip: false, resumeStage: 0, roleBinding: undefined });
    expect(plan?.text).toBe(`claude --resume ${SID}`);
  });

  it('the Pane effect reads the mark off the list taken right before typing', () => {
    const source = readFileSync(resolve(__dirname, '../Pane.tsx'), 'utf8');
    expect(source).toMatch(/const line = planLine\(now\.resumeWasRunning === true\);/);
  });
});

describe('automatic resume vs the Resume pill', () => {
  it('a pill click on a pty blocks the automatic resume for it', () => {
    markResumePillUsed('pty-pill-clicked');
    expect(claimAutoResume('pty-pill-clicked')).toBe(false);
  });

  it('each pty is resumed automatically at most once', () => {
    expect(claimAutoResume('pty-auto-once')).toBe(true);
    expect(claimAutoResume('pty-auto-once')).toBe(false);
  });

  it('a resume main refused hands the claim back, unless the pill was used meanwhile', () => {
    expect(claimAutoResume('pty-refused')).toBe(true);
    releaseAutoResume('pty-refused');
    expect(claimAutoResume('pty-refused')).toBe(true);
    markResumePillUsed('pty-refused');
    releaseAutoResume('pty-refused');
    expect(claimAutoResume('pty-refused')).toBe(false);
    // The refusal path gives the claim back before it logs.
    const source = readFileSync(resolve(__dirname, '../Pane.tsx'), 'utf8');
    expect(source).toMatch(/writeLaunch\(ptyId, line, true\)\.then\([\s\S]{0,120}\(err: unknown\) => \{\s*releaseAutoResume\(ptyId\);\s*console\.warn\('\[wmux:resume\] the resume line was not typed'/);
  });

  it('the pill marks the pty before typing, and the timer claims it before writing', () => {
    const source = readFileSync(resolve(__dirname, '../Pane.tsx'), 'utf8');
    expect(source).toMatch(/markResumePillUsed\(ptyId\);[\s\S]{0,600}?const typed = plan\.clearHint \? typeAndClear\(plan\.text\) : type\(plan\.text\);/);
    // A line main refused keeps the hint and the stage: both move only once it was typed.
    expect(source).toMatch(/if \(ok\) useStore\.getState\(\)\.clearResumeHint\(ptyId\);/);
    expect(source).toMatch(/void typed\.then\(\(ok\) => \{ if \(ok\) setResumeStage\(1\); \}\);/);
    expect(source).toMatch(/writeLaunch\(ptyId, line, true\)\.then\(\s*\(\) => useStore\.getState\(\)\.clearResumeHint\(ptyId\),/);
    expect(source).toMatch(/if \(!claimAutoResume\(ptyId\)\) return;[^\n]*\n(\s*\/\/[^\n]*\n)*\s*window\.electronAPI\.pty\.writeLaunch\(ptyId, line, true\)/);
  });
});

// #1916 — the pill's skip toggle starts at the recorded mode, and the
// session picker (#1946) never carries --dangerously-skip-permissions.
describe('recovery pill permissions (#1916)', () => {
  const BYPASS = '--dangerously-skip-permissions';
  // What one primary click types, from the pill's own inputs.
  const typed = (args: {
    launcher?: string;
    sessionId: string | undefined;
    recordedMode?: Parameters<typeof resolveRecoveryPillPermissions>[0]['recordedMode'];
    skipOverride?: boolean;
    roleBinding?: RoleBinding;
  }) => {
    const launcher = args.launcher ?? 'claude';
    const perms = resolveRecoveryPillPermissions({
      launcher, sessionId: args.sessionId, recordedMode: args.recordedMode, skipOverride: args.skipOverride,
    });
    const plan = planRecoveryPillType({
      launcher, sessionId: args.sessionId, permFlag: perms.permFlag, forceSkip: perms.forceSkip,
      resumeStage: 0, roleBinding: args.roleBinding,
    });
    return { perms, text: plan?.text };
  };

  it('no binding: the toggle is not offered and the pill opens the plain picker', () => {
    const { perms, text } = typed({ sessionId: undefined });
    expect(perms).toEqual({ canSkip: false, skipChecked: false, forceSkip: false, permFlag: '' });
    expect(text).toBe('claude --resume');
  });

  it('no binding: even a checked toggle cannot put bypass on the picker', () => {
    const { perms, text } = typed({ sessionId: undefined, recordedMode: 'bypassPermissions', skipOverride: true });
    expect(perms.forceSkip).toBe(false);
    expect(perms.permFlag).toBe('');
    expect(text).toBe('claude --resume');
  });

  it('no binding: a role skip flag (option or args) is withheld on the picker', () => {
    expect(typed({ sessionId: undefined, roleBinding: { agent: 'claude', skipPermissions: true } }).text)
      .toBe('claude --resume');
    expect(typed({ sessionId: undefined, roleBinding: { agent: 'claude', args: `${BYPASS} --verbose` } }).text)
      .toBe('claude --resume --verbose');
  });

  it('no binding, codex: the role skip flag is withheld on the codex picker too', () => {
    expect(typed({ launcher: 'codex', sessionId: undefined, roleBinding: { agent: 'codex', skipPermissions: true } }).text)
      .toBe('codex resume');
  });

  it('binding without a permission mode: toggle offered, OFF by default, plain --resume', () => {
    const { perms, text } = typed({ sessionId: SID });
    expect(perms).toMatchObject({ canSkip: true, skipChecked: false, forceSkip: false, permFlag: '' });
    expect(text).toBe(`claude --resume ${SID}`);
  });

  it('binding recorded as default mode: OFF by default, plain --resume', () => {
    const { perms, text } = typed({ sessionId: SID, recordedMode: 'default' });
    expect(perms.skipChecked).toBe(false);
    expect(text).toBe(`claude --resume ${SID}`);
  });

  it('binding recorded as bypassPermissions: ON by default, one line with bypass', () => {
    const { perms, text } = typed({ sessionId: SID, recordedMode: 'bypassPermissions' });
    expect(perms).toMatchObject({ canSkip: true, skipChecked: true, forceSkip: true, permFlag: BYPASS });
    expect(text).toBe(`claude ${BYPASS} --resume ${SID}`);
  });

  it('binding recorded as bypassPermissions, toggle switched OFF: no bypass at all', () => {
    const { perms, text } = typed({ sessionId: SID, recordedMode: 'bypassPermissions', skipOverride: false });
    expect(perms.permFlag).toBe('');
    expect(text).toBe(`claude --resume ${SID}`);
  });

  it('binding recorded as plan: OFF by default, the plan mode is restored (staged base)', () => {
    const { perms, text } = typed({ sessionId: SID, recordedMode: 'plan' });
    expect(perms.skipChecked).toBe(false);
    expect(perms.permFlag).toBe('--permission-mode plan');
    expect(text).toBe('claude --permission-mode plan');
  });

  it('binding recorded as plan, toggle switched ON: bypass on the exact resume', () => {
    expect(typed({ sessionId: SID, recordedMode: 'plan', skipOverride: true }).text)
      .toBe(`claude ${BYPASS} --resume ${SID}`);
  });

  it('codex: no toggle, no permission flag', () => {
    const perms = resolveRecoveryPillPermissions({
      launcher: 'codex', sessionId: 'sess-77', recordedMode: 'bypassPermissions', skipOverride: undefined,
    });
    expect(perms.canSkip).toBe(false);
    expect(perms.permFlag).toBe('');
  });

  it('the pill holds only an explicit override, not a default-on toggle', () => {
    const src = readFileSync(resolve(__dirname, '../Pane.tsx'), 'utf8');
    expect(src).not.toContain('useState(true);\n  // Never carry a stale stage/toggle');
    expect(src).toContain('const [resumeSkipOverride, setResumeSkipOverride] = useState<boolean | undefined>(undefined);');
  });

  it('no binding: a permission choice in the role args is withheld on the picker too', () => {
    expect(typed({ sessionId: undefined, roleBinding: { agent: 'claude', args: '--permission-mode bypassPermissions --verbose' } }).text)
      .toBe('claude --resume --verbose');
    expect(typed({ sessionId: undefined, roleBinding: { agent: 'claude', args: '--permission-mode acceptEdits' } }).text)
      .toBe('claude --resume');
  });

  it('an exact resume keeps the role args as before', () => {
    expect(typed({ sessionId: SID, roleBinding: { agent: 'claude', args: '--permission-mode acceptEdits' } }).text)
      .toBe(`claude --resume ${SID} --permission-mode acceptEdits`);
  });

  it('stage 1 always appends the bare resume arg, even if the toggle was switched ON meanwhile', () => {
    const plan = planRecoveryPillType({
      launcher: 'claude', sessionId: SID, permFlag: BYPASS, forceSkip: true, resumeStage: 1, roleBinding: undefined,
    });
    expect(plan).toMatchObject({ text: ` --resume ${SID}`, clearHint: true, advanceStage: false });
  });

  it('the toggle is locked after the staged first click', () => {
    const src = readFileSync(resolve(__dirname, '../Pane.tsx'), 'utf8');
    expect(src).toContain('disabled={resumeStage === 1}');
  });
});

// #1946 — several recovered Codex panes in one folder each typed
// `codex resume --last`, so every one of them reopened the same newest thread.
// Without an exact binding the pill now opens the agent's session picker.
describe('recovery pill without an exact session opens the picker (#1946)', () => {
  const THREAD = '0199a1b2-0000-7000-8000-9f8e7d6c5b4a';
  const BYPASS = '--dangerously-skip-permissions';
  const pill = (launcher: string, sessionId: string | undefined, over: {
    recordedMode?: Parameters<typeof resolveRecoveryPillPermissions>[0]['recordedMode'];
    skipOverride?: boolean;
    roleBinding?: RoleBinding;
  } = {}) => {
    const perms = resolveRecoveryPillPermissions({
      launcher, sessionId, recordedMode: over.recordedMode, skipOverride: over.skipOverride,
    });
    return planRecoveryPillType({
      launcher, sessionId, permFlag: perms.permFlag, forceSkip: perms.forceSkip,
      resumeStage: 0, roleBinding: over.roleBinding,
    });
  };

  it('bound: the exact thread, unchanged', () => {
    expect(pill('codex', THREAD)?.text).toBe(`codex resume ${THREAD}`);
    expect(pill('claude', SID)?.text).toBe(`claude --resume ${SID}`);
  });

  it('unbound, a single pane: the picker', () => {
    expect(pill('codex', undefined)).toMatchObject({ text: 'codex resume', clearHint: true, advanceStage: false });
    expect(pill('claude', undefined)).toMatchObject({ text: 'claude --resume', clearHint: true, advanceStage: false });
  });

  it('unbound, three panes sharing a folder: each opens the picker, none types --last', () => {
    // The pill is planned per pane from that pane's own binding only, so panes
    // sharing a folder cannot all land on the same newest thread.
    const lines = ['p1', 'p2', 'p3'].map(() => pill('codex', undefined)?.text);
    expect(lines).toEqual(['codex resume', 'codex resume', 'codex resume']);
    for (const line of lines) expect(line).not.toMatch(/--last|--continue/);
  });

  it('one pane bound, its siblings not: the bound one gets its thread, the others the picker', () => {
    expect([pill('codex', THREAD), pill('codex', undefined), pill('codex', undefined)].map((p) => p?.text))
      .toEqual([`codex resume ${THREAD}`, 'codex resume', 'codex resume']);
  });

  it('no bypass flag ever rides the picker (#1916)', () => {
    for (const recordedMode of ['bypassPermissions', 'plan', undefined] as const) {
      for (const skipOverride of [true, false, undefined]) {
        const text = pill('claude', undefined, {
          recordedMode, skipOverride, roleBinding: { agent: 'claude', skipPermissions: true, args: `${BYPASS} --permission-mode plan` },
        })?.text;
        expect(text).toBe('claude --resume');
      }
    }
    expect(pill('codex', undefined, { roleBinding: { agent: 'codex', skipPermissions: true } })?.text).toBe('codex resume');
  });

  it('a role model lands before the picker, leaving no bare word after resume', () => {
    // `codex resume <word>` and `claude --resume <word>` would read the word as
    // a session id / search term, so nothing may follow the picker token bare.
    expect(pill('codex', undefined, { roleBinding: { agent: 'codex', model: 'gpt-5' } })?.text)
      .toBe('codex --model gpt-5 resume');
    expect(pill('claude', undefined, { roleBinding: { agent: 'claude', model: 'haiku', effort: 'low' } })?.text)
      .toBe('claude --model haiku --effort low --resume');
  });

  it('the pill labels the picker as a choice, not a resume', () => {
    const src = readFileSync(resolve(__dirname, '../Pane.tsx'), 'utf8');
    expect(src).toMatch(/sessionId\s*\?\s*`▶ \$\{t\('resume\.label', \{ agent: agentName \}\)\}`\s*:\s*`▶ \$\{t\('resume\.pickLabel', \{ agent: agentName \}\)\}`/);
    expect(src).toContain("!sessionId ? t('resume.pickerNote') : ''");
    expect(src).toContain("sessionId ? t('resume.tooltip') : t('resume.pickTooltip')");
  });
});

describe('automatic resume refused because the screen could not be read', () => {
  const unreadable = new Error(`Error invoking remote method 'pty:writeLaunch': Error: PTY_WRITE_LAUNCH: ${FOLDER_TRUST_UNREADABLE_REFUSAL}`);

  it('tries again a few times, spaced out, and then stops', () => {
    const waits: Array<number | null> = [];
    for (let tries = 0; tries <= AUTO_RESUME_UNREADABLE_RETRIES; tries++) waits.push(autoResumeRetryDelay(unreadable, tries));
    expect(waits).toEqual([...Array(AUTO_RESUME_UNREADABLE_RETRIES).fill(AUTO_RESUME_UNREADABLE_RETRY_MS), null]);
  });

  it('never tries again at a folder-trust prompt on screen, or after any other refusal', () => {
    expect(autoResumeRetryDelay(new Error(`PTY_WRITE_LAUNCH: ${FOLDER_TRUST_LAUNCH_REFUSAL}`), 0)).toBeNull();
    expect(autoResumeRetryDelay(new Error('PTY_WRITE_LAUNCH: the session is not live'), 0)).toBeNull();
  });

  it('the pane schedules the retry on the same timer its cleanup clears, and only while not cancelled', () => {
    const source = readFileSync(resolve(__dirname, '../Pane.tsx'), 'utf8');
    // A fenced tab's refusal is not tried again: the same line meets the same refusal.
    expect(source).toMatch(/releaseAutoResume\(ptyId\);[\s\S]{0,600}?const fenceRefused = notePaneFenceError\(ptyId, err\);[\s\S]{0,300}?const wait = cancelled \|\| fenceRefused \? null : autoResumeRetryDelay\(err, retries\);\s*if \(wait !== null\) \{\s*retries\+\+;\s*timer = setTimeout\(attempt, wait\);/);
    expect(source).toMatch(/let timer = setTimeout\(attempt, 400\);\s*return \(\) => \{\s*cancelled = true;\s*clearTimeout\(timer\);/);
  });
});

describe('the automatic resume looks at the terminal the pane draws', () => {
  it('a browser or editor beside it may have the focus', () => {
    // The hook itself runs in Layout/__tests__/UnseenResumeHost.dynamic.test.tsx.
    const source = readFileSync(resolve(__dirname, '../Pane.tsx'), 'utf8');
    expect(source).toMatch(/useAutoResume\(pane, workspace, splitShownTerminal\(pane\)\);/);
  });
});
