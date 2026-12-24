// The unit test files that load the Rust terminal core. Whether a built core
// loads depends on the system's glibc, so these run on ubuntu-22.04 too
// (`npm run test:linux`, ci-cross-platform-baseline.yml); every other unit file
// runs on one Linux only (validate in ci.yml). The integration lane runs there
// whole. requireRustEngine.ts fails a unit file that loads the core and is not
// here.
const FOLDERS = ['src/daemon/', 'src/main/pty/', 'src/shared/screenRules/'];
const FILES = [
  'src/main/pipe/handlers/__tests__/deliveryOrder.race.test.ts',
  'src/renderer/components/Pane/__tests__/Pane.recoveryPill.claudeOnlyRestart.test.ts',
  'src/renderer/components/Pane/__tests__/Pane.recoveryPill.screenSighting.test.ts',
  'src/renderer/hooks/__tests__/useRpcBridge.readScreen.test.ts',
  'src/renderer/terminal/__tests__/secondReplayClear.test.ts',
  'src/shared/__tests__/agyAccounts.test.ts',
];

/** The same set as globs for a vitest `include`. */
export const CORE_UNIT_TESTS = [...FOLDERS.map((folder) => `${folder}**/__tests__/**/*.test.{ts,tsx}`), ...FILES];

/** Whether ubuntu-22.04 runs this test file (repo-relative, forward slashes). */
export function runsOnOldLinux(file: string): boolean {
  return /\.(os|runtime)\.test\./.test(file) || FOLDERS.some((folder) => file.startsWith(folder)) || FILES.includes(file);
}
