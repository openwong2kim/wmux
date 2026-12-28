import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { SQUIRREL_INSTALLER_EVENTS } from '../squirrel';
import { readSourceText } from '../../test-utils/sourceText';

// Source-level WIRING invariants for the Squirrel firstrun zombie fix.
//
// The original zombie was a *wiring* bug in index.ts, not a logic bug in the
// predicate: a bare `startsWith('--squirrel-')` guard set isSquirrelEvent=true
// for '--squirrel-firstrun', matched none of the install/updated/uninstall/
// obsolete handlers (so never quit), and then `if (!isSquirrelEvent) appInit()`
// skipped init — an invisible, never-quitting main process that lazily spawned
// its own gpu-process + network utility (duplicate GPU -> UI stutter).
//
// squirrel.test.ts proves the PREDICATE is correct, but a green predicate test
// would NOT catch a regression where index.ts stops calling it, reverts to
// startsWith, or moves the single-instance lock below subprocess construction.
// These invariants pin the wiring. index.ts can't be imported (it runs appInit()
// at module load), so we assert over its source text — the repo's established
// source-invariant pattern (see beforeQuitDisconnectRace.test.ts).

describe('Squirrel firstrun fix — index.ts wiring invariants', () => {
  const indexPath = path.join(__dirname, '..', 'index.ts');
  const indexSrc = readSourceText(indexPath);

  it('classifies the Squirrel arg via isSquirrelInstallerEvent, not a bare startsWith', () => {
    // The predicate must be the gate that sets isSquirrelEvent.
    expect(indexSrc).toMatch(/if\s*\(\s*isSquirrelInstallerEvent\(\s*squirrelCmd\s*\)\s*\)\s*\{/);
    // Regression lock: the exact original shape — a startsWith('--squirrel-')
    // guard that swallows firstrun by setting the flag — must not come back.
    const startsWithSwallowsFirstrun =
      /startsWith\(\s*['"]--squirrel-['"]\s*\)\s*\)\s*\{\s*isSquirrelEvent\s*=\s*true/;
    expect(indexSrc).not.toMatch(startsWithSwallowsFirstrun);
  });

  it('gates appInit() on !isSquirrelEvent so firstrun (predicate=false) falls through', () => {
    expect(indexSrc).toMatch(/if\s*\(\s*!isSquirrelEvent\s*\)\s*\{\s*appInit\(\)/);
  });

  it('takes the single-instance lock BEFORE registering the ready handler (the real GPU gate)', () => {
    // The duplicate gpu-process + network.mojom utility (the actual reported
    // symptom) spawn from Chromium's runtime gated on app.on('ready') / window
    // creation — NOT from PTYManager/PipeServer. So the invariant that actually
    // prevents the zombie's subprocesses is: the lock loser returns before the
    // ready handler is even registered. Pin that ordering directly.
    const lockPos = indexSrc.indexOf('app.requestSingleInstanceLock()');
    const readyPos = indexSrc.indexOf("app.on('ready'");
    expect(lockPos).toBeGreaterThan(0);
    expect(readyPos).toBeGreaterThan(lockPos);
  });

  it('takes the single-instance lock BEFORE constructing any subprocess/IPC owner', () => {
    // Secondary: PTYManager / PipeServer (pipe + pty-host children) must also
    // come after the lock so the loser leaks none of them either.
    const lockPos = indexSrc.indexOf('app.requestSingleInstanceLock()');
    const ptyPos = indexSrc.indexOf('new PTYManager(');
    const pipePos = indexSrc.indexOf('new PipeServer(');
    expect(ptyPos).toBeGreaterThan(lockPos);
    expect(pipePos).toBeGreaterThan(lockPos);
  });

  it('calls appInit() exactly once (no unconditional or duplicate init)', () => {
    // The !isSquirrelEvent gate is worthless if a second, ungated appInit() call
    // exists. Pin the call-site count (the `function appInit()` declaration is
    // `appInit(): void` and does not match the `appInit();` call form).
    const callSites = indexSrc.match(/appInit\(\);/g) || [];
    expect(callSites.length).toBe(1);
  });

  it('the lock loser quits and returns before any heavy init', () => {
    // !gotLock -> app.quit(); return — the early-out that prevents the zombie.
    const start = indexSrc.indexOf('const gotLock');
    expect(start).toBeGreaterThan(0);
    const guard = indexSrc.slice(start, start + 400);
    expect(guard).toMatch(/if\s*\(\s*!gotLock\s*\)\s*\{[\s\S]*app\.quit\(\)[\s\S]*return/);
  });

  it('does not list --squirrel-firstrun as an installer event', () => {
    expect([...SQUIRREL_INSTALLER_EVENTS]).not.toContain('--squirrel-firstrun');
  });

  // #502 — installer-time takeover of a running instance. Same rationale as
  // the invariants above: the behavior lives in index.ts's module-load-time
  // squirrel branch, which cannot be imported in tests, so pin the wiring at
  // source level. The kill semantics themselves are unit-tested in
  // squirrelTeardown.os.test.ts.
  it('#502: terminates running app instances inside the squirrel branch, before any Update.exe work', () => {
    const gatePos = indexSrc.indexOf('if (isSquirrelInstallerEvent(squirrelCmd))');
    const killPos = indexSrc.indexOf('terminateRunningAppInstances()');
    const shortcutPos = indexSrc.indexOf("'--createShortcut'");
    expect(gatePos).toBeGreaterThan(0);
    // The kill runs inside the installer-event branch (after the gate)…
    expect(killPos).toBeGreaterThan(gatePos);
    // …and BEFORE the first Update.exe shortcut spawn, so old-version locks
    // are released before Squirrel's remaining install work touches them.
    expect(shortcutPos).toBeGreaterThan(killPos);
  });

  it('#502: --squirrel-obsolete never runs the takeover (the newer version\'s hook owns it)', () => {
    // The kill is gated on `squirrelCmd !== '--squirrel-obsolete'` — obsolete
    // fires on the version being superseded mid-update, and killing from
    // there would race the newer version's own hook.
    expect(indexSrc).toMatch(/if\s*\(\s*squirrelCmd\s*!==\s*'--squirrel-obsolete'\s*\)\s*\{[\s\S]{0,600}?terminateRunningAppInstances\(\)/);
  });

  it('#502: the --squirrel-updated branch relaunches the app after its shortcut work', () => {
    const updatedPos = indexSrc.indexOf("squirrelCmd === '--squirrel-updated'");
    const uninstallPos = indexSrc.indexOf("squirrelCmd === '--squirrel-uninstall'");
    expect(updatedPos).toBeGreaterThan(0);
    expect(uninstallPos).toBeGreaterThan(updatedPos);
    const updatedBranch = indexSrc.slice(updatedPos, uninstallPos);
    // Same relaunch the --squirrel-install branch uses (through the shell,
    // #3280); the single-instance lock dedupes any double-launch.
    expect(updatedBranch).toContain("relaunchThenExit('updated')");
  });

  // Every in-app update is a Squirrel full install, so --squirrel-install runs
  // on updates too. It used to turn autostart on and create the Desktop
  // shortcut unconditionally; the decision now comes from installProfile.
  it('the --squirrel-install branch decides autostart and shortcuts from the profile, not unconditionally', () => {
    const installPos = indexSrc.indexOf("squirrelCmd === '--squirrel-install'");
    const updatedPos = indexSrc.indexOf("squirrelCmd === '--squirrel-updated'");
    expect(installPos).toBeGreaterThan(0);
    const installBranch = indexSrc.slice(installPos, updatedPos);
    expect(installBranch).toMatch(/planInstallHook\(existingProfile\)/);
    expect(installBranch).toMatch(/isExistingProfile\(hookUserData\)/);
    expect(installBranch).toMatch(/if \(hookPlan\.autostart === 'enable'\) autostart\.enableAutostart\(process\.execPath\);\s*else autostart\.refreshAutostartEntry\(process\.execPath\);/);
    expect(installBranch).toMatch(/'--shortcut-locations', hookPlan\.shortcutLocations/);
    expect(installBranch).not.toMatch(/'Desktop,StartMenu'/);
  });

  // #2971: Electron's toast setup owns the top-level Start Menu entry, so a
  // Start Menu link from Update.exe (in Programs\<publisher>\) is a second one.
  it('#2971: no installer hook asks Update.exe for a Start Menu link', () => {
    const gatePos = indexSrc.indexOf('if (isSquirrelInstallerEvent(squirrelCmd))');
    const obsoletePos = indexSrc.indexOf("squirrelCmd === '--squirrel-obsolete'");
    expect(gatePos).toBeGreaterThan(0);
    expect(obsoletePos).toBeGreaterThan(gatePos);
    expect(indexSrc.slice(gatePos, obsoletePos)).not.toMatch(/StartMenu/);
  });

  it('#2971: the --squirrel-updated branch runs no --createShortcut, only the repair pass', () => {
    const updatedPos = indexSrc.indexOf("squirrelCmd === '--squirrel-updated'");
    const uninstallPos = indexSrc.indexOf("squirrelCmd === '--squirrel-uninstall'");
    const updatedBranch = indexSrc.slice(updatedPos, uninstallPos);
    expect(updatedBranch).not.toMatch(/'--createShortcut'/);
    expect(updatedBranch).toMatch(/shortcutHygiene\.repairInstalledShortcuts\(process\.execPath\)/);
  });

  // The hook is cancelled at ~15 s, so the extra cleanup must not delay
  // Update.exe --removeShortcut: it runs once that is spawned.
  it('#2971: the uninstall hook removes the toast entries after spawning Update.exe --removeShortcut', () => {
    const uninstallPos = indexSrc.indexOf("squirrelCmd === '--squirrel-uninstall'");
    const obsoletePos = indexSrc.indexOf("squirrelCmd === '--squirrel-obsolete'");
    const branch = indexSrc.slice(uninstallPos, obsoletePos);
    const spawnPos = branch.indexOf("'--removeShortcut'");
    expect(spawnPos).toBeGreaterThan(0);
    expect(branch.indexOf('shortcutHygiene.removeToastEntries(process.execPath, undefined, Math.max(1_000, hookTimeLeft()))')).toBeGreaterThan(spawnPos);
  });

  it('#2971: the app keeps its one Start Menu entry at startup, behind the installed-app gate', () => {
    expect(indexSrc).toMatch(
      /if \(shouldWriteStartMenuEntry\(probe\)\) keepOneStartMenuEntry\(process\.execPath, app\.getAppPath\(\)\);/,
    );
    expect(indexSrc).toMatch(/squirrelRoot: squirrelInstallRootFor\(process\.execPath\)/);
    expect(indexSrc).toMatch(/dataSuffix: dataSuffix\(\)/);
  });

  it('the uninstall hook marks the profile, and a normal boot marks it active after reading it', () => {
    const uninstallPos = indexSrc.indexOf("squirrelCmd === '--squirrel-uninstall'");
    const obsoletePos = indexSrc.indexOf("squirrelCmd === '--squirrel-obsolete'");
    expect(indexSrc.slice(uninstallPos, obsoletePos)).toMatch(/markProfileUninstalled\(hookUserData\)/);
    const readPos = indexSrc.indexOf("const freshInstall = !isExistingProfile(app.getPath('userData'));");
    const markPos = indexSrc.indexOf("markProfileActive(app.getPath('userData'));");
    expect(readPos).toBeGreaterThan(obsoletePos);
    expect(markPos).toBeGreaterThan(readPos);
  });

  it('the uninstall hook stops the staged daemon and starts --removeShortcut before the PATH edit, whose broadcast is detached', () => {
    // Squirrel cancels the uninstall hook at 10 s, and the PATH edit's
    // WM_SETTINGCHANGE broadcast alone took that long on a CI runner, so nothing
    // after it ran: the daemon kept running and the app folder stayed.
    const start = indexSrc.indexOf("squirrelCmd === '--squirrel-uninstall'");
    const branch = indexSrc.slice(start, indexSrc.indexOf("squirrelCmd === '--squirrel-obsolete'", start));
    const pathEdit = branch.indexOf('uninstallCliShim(');
    expect(pathEdit).toBeGreaterThan(branch.indexOf('terminateStagedDaemons('));
    expect(pathEdit).toBeGreaterThan(branch.indexOf("'--removeShortcut'"));
    expect(pathEdit).toBeGreaterThan(branch.indexOf('removeToastEntries('));
    expect(branch).toContain('uninstallCliShim(process.execPath, { detachBroadcast: true, timeoutMs: Math.max(1_000, hookTimeLeft()) })');
    // The staged daemon's listing and kills get a bound from the budget too.
    expect(branch).toMatch(/terminateStagedDaemons\(stageRoot, \{ liveness: checkProcessLiveness \}, \(\) => Math\.max\(1_000, hookTimeLeft\(\)/);
    // The daemon's exit wait is cut to what the budget leaves, and the delete of
    // its copies, the one step without a limit, comes after all the others.
    expect(branch).toMatch(/removeDaemonRuntimeStagesAfterExit\([^)]*waitMs/);
    const remove = branch.indexOf('removeDaemonRuntimeStagesAfterExit(');
    expect(remove).toBeGreaterThan(pathEdit);
    expect(branch.slice(pathEdit, remove)).toContain('} else if (hookTimeLeft() <= 0) {');
    expect(branch).toContain('hookTimeLeft()');
    // In whole ms: with a fractional timeout Node starts none of these steps.
    expect(branch).toContain('const hookTimeLeft = (): number => hookTimeLeftMs(UNINSTALL_HOOK_BUDGET_MS, process.uptime());');
    // The hook ends itself once its steps are done: it never waits on a
    // child's 'close' event, which left it running until Squirrel's cancel.
    expect(branch).not.toMatch(/\.on\(\s*'close'/);
    // process.exit() and app.exit() never return in this hook process.
    expect(branch).toMatch(/process\.kill\(process\.pid, 'SIGKILL'\);\s*\}\s*else if \($/);
  });

  it('the install and updated hooks detach the PATH broadcast (#3017)', () => {
    // The hook's main thread owns top-level windows it cannot pump while it
    // waits for the PATH edit, so a broadcast it waited for waited 5 s on each
    // of them, and Squirrel cancelled the install hook at ~16 s.
    const installStart = indexSrc.indexOf("squirrelCmd === '--squirrel-install'");
    const updatedStart = indexSrc.indexOf("squirrelCmd === '--squirrel-updated'");
    const uninstallStart = indexSrc.indexOf("squirrelCmd === '--squirrel-uninstall'");
    expect(installStart).toBeGreaterThan(0);
    expect(updatedStart).toBeGreaterThan(installStart);
    expect(uninstallStart).toBeGreaterThan(updatedStart);
    const installBranch = indexSrc.slice(installStart, updatedStart);
    const updatedBranch = indexSrc.slice(updatedStart, uninstallStart);
    for (const branch of [installBranch, updatedBranch]) {
      expect(branch).toContain('cliShim.installCliShim(process.execPath, { detachBroadcast: true })');
      expect(branch).not.toMatch(/installCliShim\(process\.execPath\)/);
    }
  });

  it('the first-install hook waits for nothing, and the app repairs pins per version (#3263)', () => {
    // The hook used to repair pins and launch the app on Update.exe's
    // 'close', but app.quit() ended it first, so neither ever ran.
    const installStart = indexSrc.indexOf("squirrelCmd === '--squirrel-install'");
    const updatedStart = indexSrc.indexOf("squirrelCmd === '--squirrel-updated'");
    const installBranch = indexSrc.slice(installStart, updatedStart);
    expect(installBranch).not.toContain("on('close'");
    expect(installBranch).not.toContain('finishInstall');
    const createAt = installBranch.indexOf("'--createShortcut'");
    const quitAt = installBranch.indexOf('app.quit()', createAt);
    expect(createAt).toBeGreaterThan(0);
    expect(quitAt).toBeGreaterThan(createAt);
    // The existing-profile path still repairs, then relaunches.
    const elseAt = installBranch.indexOf('} else {', quitAt);
    const repairAt = installBranch.indexOf('shortcutHygiene.repairInstalledShortcuts(process.execPath)', elseAt);
    const launchAt = installBranch.indexOf("relaunchThenExit('install')", repairAt);
    expect(elseAt).toBeGreaterThan(quitAt);
    expect(repairAt).toBeGreaterThan(elseAt);
    expect(launchAt).toBeGreaterThan(repairAt);
    // The app's reconcile gets what it needs for the once-per-version repair.
    const callAt = indexSrc.indexOf('runPostInstallReconcile({');
    expect(callAt).toBeGreaterThan(0);
    const call = indexSrc.slice(callAt, indexSrc.indexOf('})', callAt));
    expect(call).toMatch(/userData:\s*app\.getPath\('userData'\)/);
    expect(call).toMatch(/version:\s*app\.getVersion\(\)/);
  });

  it('no hook relaunches the app as its own child, and the install hook defers to firstrun (#3280)', () => {
    // A child of the hook inherits Squirrel's output pipe and keeps Setup.exe
    // waiting until the app exits; the relaunch goes through ShellExecute.
    const gateAt = indexSrc.indexOf('if (isSquirrelInstallerEvent(squirrelCmd))');
    const branchEnd = indexSrc.indexOf('// Skip all app initialization during Squirrel installer events.');
    expect(gateAt).toBeGreaterThan(0);
    expect(branchEnd).toBeGreaterThan(gateAt);
    const hooks = indexSrc.slice(gateAt, branchEnd);
    expect(hooks).not.toMatch(/spawn\(process\.execPath/);
    const installStart = indexSrc.indexOf("squirrelCmd === '--squirrel-install'");
    const updatedStart = indexSrc.indexOf("squirrelCmd === '--squirrel-updated'");
    const uninstallStart = indexSrc.indexOf("squirrelCmd === '--squirrel-uninstall'");
    const installBranch = indexSrc.slice(installStart, updatedStart);
    // The hook exits only once the shell has answered, so a failed relaunch is
    // logged first; when firstrun relaunches, it exits at once.
    const helperAt = indexSrc.indexOf('function relaunchThenExit(hook: string): void {');
    expect(helperAt).toBeGreaterThan(0);
    const helper = indexSrc.slice(helperAt, indexSrc.indexOf('\n}', helperAt));
    expect(helper).toContain('hookShouldRelaunch(process.env)');
    expect(helper).toMatch(/if \(!relaunch\) process\.exit\(0\);/);
    expect(helper).toMatch(/relaunchWithoutInheritance\(process\.execPath, \((\w+)\) => shell\.openPath\(\1\),[^;]*\.finally\(\(\) => process\.exit\(0\)\)/);
    expect(installBranch).toContain("relaunchThenExit('install')");
    expect(indexSrc.slice(updatedStart, uninstallStart)).toContain("relaunchThenExit('updated')");
    // The waiter's note to the hook stays out of the app's own environment.
    const initAt = indexSrc.indexOf('function appInit(): void {');
    const scrubAt = indexSrc.indexOf('delete process.env[FIRSTRUN_RELAUNCH_ENV]', initAt);
    expect(initAt).toBeGreaterThan(0);
    expect(scrubAt).toBeGreaterThan(initAt);
    expect(scrubAt).toBeLessThan(indexSrc.indexOf("process.env.WMUX_DATA_SUFFIX = '-dev'", initAt));
  });

  it('the predicate classifies by exact membership, never a startsWith prefix', () => {
    // The most realistic regression is moving the logic into squirrel.ts and
    // using `startsWith('--squirrel-')` there — which would re-swallow firstrun.
    // The index.ts source lock can't see that (wrong file), so pin squirrel.ts
    // directly: exact-match membership, no prefix matching. (squirrel.test.ts
    // already catches this behaviourally; this is the cheap source-level twin.)
    const squirrelSrc = readSourceText(path.join(__dirname, '..', 'squirrel.ts'));
    expect(squirrelSrc).toMatch(/\.includes\(\s*argv1\s*\)/);
    expect(squirrelSrc).not.toMatch(/startsWith/);
  });
});
