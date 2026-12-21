import * as fs from 'fs';
import * as path from 'path';
import { app } from 'electron';
import { nativeHooksBasename } from '../../shared/hooks/hookFlavours';
import { NATIVE_SELF_TEST_LINE, approvedInstalledNative } from '../../shared/mcpLauncher';
import { externalRegistrationSkipReason } from '../../shared/mcpTargets';
import { recordedVerdictOf } from '../../shared/probedNative';

export interface BrokerReachInputs {
  packaged: boolean;
  /** Where this build ships the native launcher, whether or not it is there. */
  shippedNative: string;
  /** The stable MCP directory (~/.wmux/mcp). */
  stableDir: string;
  /** An instance that leaves the agent configs to the installed app. */
  isolated: boolean;
}

function inputsHere(): BrokerReachInputs {
  if (!app.isPackaged) return { packaged: false, shippedNative: '', stableDir: '', isolated: false };
  return {
    packaged: true,
    shippedNative: path.join(process.resourcesPath, 'native-hooks', nativeHooksBasename()),
    stableDir: path.join(app.getPath('home'), '.wmux', 'mcp'),
    isolated: externalRegistrationSkipReason() !== null,
  };
}

let bootNative: boolean | null = null;

/**
 * What the first registration of this run settled on, told by McpRegistrar in
 * a packaged build with the broker on. It outranks the files below (a launcher
 * that could not be started, say, leaves no record) and holds for the run: the
 * broker is started or left off once, so a later re-registration must not make
 * Settings disagree with it.
 */
export function noteBootLauncher(native: boolean): void {
  bootNative ??= native;
}

/** Tests only: a new app start. */
export function resetBootLauncherForTests(): void {
  bootNative = null;
}

/**
 * Whether an agent can be registered on a launcher that connects to the shared
 * broker (shared/mcpLauncher.ts chooseLauncher). A dev build has the node
 * shim. A packaged build has only the native launcher, so false when it ships
 * none, or when the one it ships is recorded as failing its self-test and no
 * earlier copy that passed is installed. Reads files and runs nothing: until
 * the registration has run, a launcher with no recorded verdict counts as
 * usable.
 *
 * An isolated instance registers nothing: its agents run whatever the
 * installed app registered, so an approved copy of that app counts too.
 */
export function brokerReachable(inputs: BrokerReachInputs = inputsHere()): boolean {
  const { packaged, shippedNative, stableDir, isolated } = inputs;
  if (!packaged) return true;
  if (bootNative !== null) return bootNative;
  if (!fs.existsSync(shippedNative)) return isolated && approvedInstalledNative(stableDir) !== null;
  return isolated
    || recordedVerdictOf(shippedNative, stableDir, NATIVE_SELF_TEST_LINE) !== 'fail'
    || approvedInstalledNative(stableDir) !== null;
}
