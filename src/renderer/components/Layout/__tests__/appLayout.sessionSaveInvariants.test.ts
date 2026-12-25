/**
 * v2 RCA fix (reboot-reattach, axis A) — AppLayout session-save invariants.
 *
 * Structural test (house pattern: sessionEnd.daemonShutdown.os.test.ts,
 * pty.handler.resize-retry.test.ts): AppLayout has no jsdom fixture, and these
 * invariants encode review-confirmed data-loss/correctness decisions that a
 * refactor could silently undo with every unit test staying green:
 *
 *   1. The startup save runs on the SUCCESS path only, generation-guarded —
 *      NOT in the finally (the catch just ran clearAllPtyState; persisting
 *      that wipes good ptyIds from disk — codex P1).
 *   2. The registered saver + beforeunload are BOTH gated on sessionLoadedRef
 *      (a failed session.load must never let the default empty workspace
 *      overwrite a good session.json — Claude adversarial P2).
 *   3. Rebind/clear actions apply through a compare-and-swap on the surface's
 *      CURRENT ptyId (a ≥600ms-stale snapshot must not stomp a ptyId that
 *      useTerminal's own reattach already replaced — Claude adversarial P2).
 *   4. Startup's timeout is a rolling no-progress watchdog, and every remote
 *      reconcile stage resets it (a valid multi-RPC pass may exceed 15s).
 */
import { describe, it, expect } from 'vitest';
import * as path from 'node:path';
import ts from 'typescript';
import { selectPcRailPersisted } from '../../../stores/selectors/pcRail';
import { multiviewGroupsForSave } from '../../../utils/multiviewGroups';
import { readSourceText } from '../../../../test-utils/sourceText';

describe('AppLayout — axis A session-save invariants', () => {
  const appLayoutPath = path.join(__dirname, '..', 'AppLayout.tsx');
  const source = readSourceText(appLayoutPath);

  function startupRegion(): string {
    const start = source.indexOf('// 앱 시작 시 세션 복원');
    expect(start, 'startup restore effect not found').toBeGreaterThanOrEqual(0);
    const end = source.indexOf('First-run wizard', start);
    return source.slice(start, end > 0 ? end : start + 8000);
  }

  it('startup save is success-only + generation-guarded, and NOT in the finally', () => {
    const region = startupRegion();
    expect(region).toMatch(/if \(gen === startupGenRef\.current\) saveSessionNow\(\);/);
    const finallyIdx = region.indexOf('} finally {');
    expect(finallyIdx).toBeGreaterThan(0);
    const finallyBlock = region.slice(finallyIdx, region.indexOf('})();', finallyIdx));
    expect(finallyBlock).not.toContain('saveSessionNow');
  });

  it('uses a rolling progress timeout and routes every reconcile IPC through it', () => {
    const startup = startupRegion();
    expect(startup).toContain('runWithProgressTimeout(');
    expect(startup).toMatch(/reconcilePtys\(signal, reportProgress\)/);
    expect(startup).not.toContain('Promise.race([');

    const reconcileStart = source.indexOf('const reconcilePtys = useCallback');
    const reconcileEnd = source.indexOf('// 앱 시작 시 세션 복원', reconcileStart);
    expect(reconcileStart, 'reconcile callback not found').toBeGreaterThanOrEqual(0);
    expect(reconcileEnd, 'startup effect boundary not found').toBeGreaterThan(reconcileStart);
    const reconcile = source.slice(reconcileStart, reconcileEnd);

    const helperStart = reconcile.indexOf('const invokeReconcile = async <T,>');
    const firstStageStart = reconcile.indexOf('const listResult = await invokeReconcile', helperStart);
    expect(helperStart, 'progress-aware IPC helper not found').toBeGreaterThanOrEqual(0);
    expect(firstStageStart, 'first reconcile IPC stage not found').toBeGreaterThan(helperStart);

    const helper = reconcile.slice(helperStart, firstStageStart);
    expect(helper).toMatch(
      // #2398 — through the reconcile's own non-toasting invoker.
      /const result = await reconcileInvoke<T>\(call\);\s*reportProgress\?\.\(\);\s*return result;/,
    );

    // Keep the invariant extensible: every current or future reconcile IPC
    // stage must use the progress-aware helper, without pinning an exact count.
    const stages = reconcile.slice(firstStageStart);
    expect(stages).not.toMatch(/await (ipcInvoke|reconcileInvoke)</);
    expect(stages).toMatch(/await invokeReconcile</);
  });

  it('registered saver and beforeunload share the sessionLoadedRef guard', () => {
    // The guarded closure must check sessionLoadedRef before saving…
    expect(source).toMatch(/const saveSessionGuarded = \(\) => \{\s*\n\s*if \(!sessionLoadedRef\.current\) return;/);
    // …and be the thing registered AND bound to beforeunload (not the raw saver).
    expect(source).toMatch(/registerSessionSaver\(saveSessionGuarded\)/);
    expect(source).toMatch(/addEventListener\('beforeunload', saveSessionGuarded\)/);
    expect(source).not.toMatch(/addEventListener\('beforeunload', saveSession\)/);
  });

  it.each([true, false])('serializes the Anthropic usage opt-in as %s', (enabled) => {
    // Execute the production builder without bootstrapping AppLayout's UI.
    const tree = ts.createSourceFile('AppLayout.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const builder = tree.statements.find(
      (node) => ts.isFunctionDeclaration(node) && node.name?.text === 'buildSessionData',
    );
    expect(builder, 'buildSessionData declaration not found').toBeDefined();
    const code = ts.transpileModule(builder!.getText(tree), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
    // The builder's imported helpers, passed in alongside the store.
    const build = new Function('useStore', 'selectPcRailPersisted', 'multiviewGroupsForSave', `${code}; return buildSessionData(new Map());`);
    const snapshot = build({ getState: () => ({
      anthropicUsageEnabled: enabled,
      workspaces: [],
      multiviewIds: [],
      multiviewSavedGroups: [],
      archivedWorkspaces: [],
      orchestratorRoleBindings: {},
      layoutTemplates: [],
      recentCommands: [],
      toolbarSnippets: [],
      surfaceDismissedQuestion: {},
    }) }, selectPcRailPersisted, multiviewGroupsForSave);
    const persisted = JSON.parse(JSON.stringify(snapshot));
    expect(Object.hasOwn(persisted, 'anthropicUsageEnabled')).toBe(true);
    expect(persisted.anthropicUsageEnabled).toBe(enabled);
    // An empty dismissed-question record is left out of the file.
    expect(Object.hasOwn(persisted, 'surfaceDismissedQuestion')).toBe(false);
  });

  it('persists dismissed pending questions so a restart cannot bring them back', () => {
    const tree = ts.createSourceFile('AppLayout.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const builder = tree.statements.find(
      (node) => ts.isFunctionDeclaration(node) && node.name?.text === 'buildSessionData',
    );
    const code = ts.transpileModule(builder!.getText(tree), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const build = new Function('useStore', 'selectPcRailPersisted', 'multiviewGroupsForSave', `${code}; return buildSessionData(new Map());`);
    const snapshot = build({ getState: () => ({
      workspaces: [],
      multiviewIds: [],
      multiviewSavedGroups: [],
      archivedWorkspaces: [],
      orchestratorRoleBindings: {},
      layoutTemplates: [],
      recentCommands: [],
      toolbarSnippets: [],
      surfaceDismissedQuestion: { 'pty-1': 'Shall I merge?' },
    }) }, selectPcRailPersisted, multiviewGroupsForSave);
    expect(JSON.parse(JSON.stringify(snapshot)).surfaceDismissedQuestion).toEqual({ 'pty-1': 'Shall I merge?' });
  });

  it('saves the notification effects, including false values and a non-default opacity (#2294)', () => {
    const tree = ts.createSourceFile('AppLayout.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const builder = tree.statements.find(
      (node) => ts.isFunctionDeclaration(node) && node.name?.text === 'buildSessionData',
    );
    const code = ts.transpileModule(builder!.getText(tree), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const build = new Function('useStore', 'selectPcRailPersisted', 'multiviewGroupsForSave', `${code}; return buildSessionData(new Map());`);
    const snapshot = JSON.parse(JSON.stringify(build({ getState: () => ({
      workspaces: [],
      multiviewIds: [],
      multiviewSavedGroups: [],
      archivedWorkspaces: [],
      orchestratorRoleBindings: {},
      layoutTemplates: [],
      recentCommands: [],
      toolbarSnippets: [],
      surfaceDismissedQuestion: {},
      paneRingEnabled: false,
      paneFlashEnabled: false,
      taskbarFlashEnabled: false,
      paneGlowOpacity: 0.85,
      finishedPaneMode: 'pane',
    }) }, selectPcRailPersisted, multiviewGroupsForSave)));
    expect([snapshot.paneRingEnabled, snapshot.paneFlashEnabled, snapshot.taskbarFlashEnabled, snapshot.paneGlowOpacity, snapshot.finishedPaneMode])
      .toEqual([false, false, false, 0.85, 'pane']);
  });

  it('persists the usage-limit auto-resume setting explicitly, including false', () => {
    expect(source).toMatch(/usageLimitAutoResume:\s*state\.usageLimitAutoResume/);
  });

  it('persists the Claude resume-on-start opt-in explicitly, including false', () => {
    expect(source).toMatch(/claudeResumeOnStart:\s*state\.claudeResumeOnStart/);
  });

  it('persists Open the Inbox on launch explicitly, including false', () => {
    expect(source).toMatch(/inboxOnLaunch:\s*state\.inboxOnLaunch/);
  });

  it('persists the Fleet layout (list or board)', () => {
    expect(source).toMatch(/fleetLayout:\s*state\.fleetLayout/);
  });

  it('persists the Fleet list grouping (status or device)', () => {
    expect(source).toMatch(/fleetGroupBy:\s*state\.fleetGroupBy/);
  });

  // Fix B — cap-skipped suspended promote. Boot recovery honours a session cap,
  // so a workspace beyond the cap came back with its ptyId absent and reconcile
  // destructively cleared it (losing the pane's scrollback and identity). The
  // promote attempt must therefore run BEFORE the clear path, and only ptyIds
  // that are still absent afterwards may be cleared or rebound.
  describe('Fix B — promote before clear', () => {
    function reconcileRegion(): string {
      const start = source.indexOf('if (absentCandidates.length > 0');
      expect(start, 'absent-candidate branch not found').toBeGreaterThanOrEqual(0);
      return source.slice(start, start + 4000);
    }

    it('attempts a promote before computing the clear set', () => {
      const region = reconcileRegion();
      const promoteAt = region.indexOf('pty.promote(');
      const clearAt = region.indexOf('const firstAbsent');
      expect(promoteAt, 'promote call not found').toBeGreaterThanOrEqual(0);
      expect(clearAt, 'firstAbsent not found').toBeGreaterThanOrEqual(0);
      expect(promoteAt).toBeLessThan(clearAt);
    });

    it('only asks the daemon to promote ptyIds it confirmed are SUSPENDED', () => {
      const region = reconcileRegion();
      // The suspended set comes from an includeSuspended listing, not from the
      // absent set — promoting an id that is merely missing would spawn a
      // session the daemon never had.
      expect(region).toMatch(/pty\.list\(\{ includeSuspended: true \}\)/);
      expect(region).toMatch(/state === 'suspended'/);
      expect(region).toMatch(/const suspended = suspendedById\.get\(candidate\.ptyId\);\s*if \(!suspended\) \{[\s\S]*?stillAbsent\.push\(candidate\);/);
    });

    it('keeps a FAILED promote on the clear path (cap hit / spawn error)', () => {
      const region = reconcileRegion();
      // Both the ipc-level failure and a {success:false} body must fall through
      // to stillAbsent, or a pane whose promote failed would be left bound to a
      // ptyId that does not exist.
      expect(region).toMatch(/if \(promoteRes\.ok && promoteRes\.data\.success\)/);
      const elseAt = region.indexOf('} else {', region.indexOf('promoteRes.ok && promoteRes.data.success'));
      expect(elseAt).toBeGreaterThan(0);
      expect(region.slice(elseAt, elseAt + 400)).toContain('stillAbsent.push(candidate)');
    });

    it('falls back to the pre-Fix-B behaviour when the promote API is absent', () => {
      // An older main process (or local mode) exposes no pty.promote; reconcile
      // must then treat every absent candidate exactly as before.
      const region = reconcileRegion();
      expect(region).toMatch(/if \(window\.electronAPI\?\.pty\?\.promote\)/);
      expect(region).toMatch(/stillAbsent\.push\(\.\.\.absentCandidates\)/);
    });

    it('respects the abort signal inside the promote loop', () => {
      const region = reconcileRegion();
      const loopAt = region.indexOf('for (const candidate of absentCandidates)');
      expect(loopAt).toBeGreaterThanOrEqual(0);
      expect(region.slice(loopAt, loopAt + 200)).toMatch(/if \(signal\?\.aborted\) break;/);
    });
  });

  it('marks the session restored only on the saved-session path with workspaces (Deck reconcile gate)', () => {
    const region = startupRegion();
    const markAt = region.indexOf('markSessionRestored()');
    expect(markAt, 'markSessionRestored call not found').toBeGreaterThan(0);
    // After loadSession(saved), guarded on a non-empty saved workspace list…
    expect(markAt).toBeGreaterThan(region.indexOf('useStore.getState().loadSession(saved)'));
    expect(region.slice(markAt - 200, markAt)).toMatch(/saved\.workspaces\.length > 0/);
    // …and never on the null-load early return or in the catch.
    const nullBranch = region.slice(region.indexOf('if (!saved) {'), region.indexOf('return;', region.indexOf('if (!saved) {')));
    expect(nullBranch).not.toContain('markSessionRestored');
    const catchAt = region.indexOf('} catch (err) {');
    expect(region.slice(catchAt, region.indexOf('} finally {', catchAt))).not.toContain('markSessionRestored');
  });

  it('rebind/clear actions CAS-guard on the surface’s current ptyId', () => {
    const idx = source.indexOf('resolveReconcileRebind(stillAbsent');
    expect(idx, 'rebind decision call not found').toBeGreaterThanOrEqual(0);
    const applyRegion = source.slice(idx, idx + 3000);
    expect(applyRegion).toMatch(/currentPtyId !== a\.stalePtyId/);
    // Rebind targets must come from the freshest (second) snapshot when available.
    expect(applyRegion).toMatch(/secondSnapshot \?\? activePtys/);
  });
});
