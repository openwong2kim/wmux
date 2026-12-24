// The unit test files of the desktop app that load the Rust terminal core.
//
// ubuntu-22.04 runs a part of the unit lane (scripts/lib/baseline-tests.mjs):
// not the files of code that runs inside Electron and nowhere else. Whether a
// built core loads depends on the system's glibc, though, so those that load it
// run there too. requireRustEngine.ts fails one that loads it and is not here.
const FOLDERS = ['src/main/pty/'];
const FILES = [
  'src/main/pipe/handlers/__tests__/deliveryOrder.race.test.ts',
  'src/renderer/components/Pane/__tests__/Pane.recoveryPill.claudeOnlyRestart.test.ts',
  'src/renderer/components/Pane/__tests__/Pane.recoveryPill.screenSighting.test.ts',
  'src/renderer/hooks/__tests__/useRpcBridge.readScreen.test.ts',
  'src/renderer/terminal/__tests__/secondReplayClear.test.ts',
];

/** Whether this test file is one of them (repo-relative, forward slashes). */
export function loadsTheCore(file: string): boolean {
  return FOLDERS.some((folder) => file.startsWith(folder)) || FILES.includes(file);
}
