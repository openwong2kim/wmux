// Settings-side reads and writes for computer use. The switch lives in
// ~/.wmux/computer-use.json because the MCP server process reads it too
// (src/shared/computer/config.ts) and has no other channel to main's settings
// at the time it builds its tool list.

import * as fs from 'fs';
import * as path from 'path';
import { computerUseConfigPath, isBringToFront, readComputerUseEnabled, type BringToFront } from '../../shared/computer/config';

/**
 * `elevated`: wmux runs as administrator, and the helper refuses to (Windows).
 * `damaged`: the helper's bytes do not match this build's pin (packaged Windows).
 */
export type ComputerHelperStatus = 'ready' | 'missing' | 'unsupported' | 'elevated' | 'damaged';

export interface ComputerUseSettings {
  enabled: boolean;
  helper: ComputerHelperStatus;
}

export function helperStatus(helperPath: string | null): ComputerHelperStatus {
  if (!helperPath) return 'unsupported';
  // Executable, not just present: a file without the exec bit fails to spawn.
  try {
    fs.accessSync(helperPath, fs.constants.X_OK);
    return 'ready';
  } catch {
    return 'missing';
  }
}

/** The keys Settings › Computer use writes. */
export interface ComputerUseSettingsPatch {
  enabled?: boolean;
  askPerApp?: boolean;
  overlay?: boolean;
  allowOtherWmux?: boolean;
  bringToFront?: BringToFront;
}

/**
 * Writes the given keys into ~/.wmux/computer-use.json. Main is the only
 * writer of this file, so a missing or unreadable one is simply replaced (it
 * already reads as off). Other keys in a valid file are kept.
 *
 * Atomic (temp file + rename), so a reader never sees half a file.
 */
export function writeComputerUseSettings(patch: ComputerUseSettingsPatch, configPath: string = computerUseConfigPath()): void {
  let config: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(configPath, 'utf-8'), (key, value) =>
      key === '__proto__' || key === 'constructor' || key === 'prototype' ? undefined : value,
    );
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) config = parsed as Record<string, unknown>;
  } catch {
    // missing or not JSON: start fresh
  }
  for (const key of ['enabled', 'askPerApp', 'overlay', 'allowOtherWmux'] as const) {
    if (typeof patch[key] === 'boolean') config[key] = patch[key];
  }
  if (isBringToFront(patch.bringToFront)) config.bringToFront = patch.bringToFront;
  const tmpPath = `${configPath}.tmp`;
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(tmpPath, JSON.stringify(config, null, 2), { encoding: 'utf-8', mode: 0o600 });
  fs.renameSync(tmpPath, configPath);
}

/** Sets the switch (writeComputerUseSettings) and returns what is on disk now. */
export function writeComputerUseEnabled(enabled: boolean, configPath: string = computerUseConfigPath()): boolean {
  writeComputerUseSettings({ enabled }, configPath);
  return readComputerUseEnabled(configPath);
}
