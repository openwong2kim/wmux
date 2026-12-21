// The packaged `wmux-native` (core/wmux-native), as the app and its daemon run
// it in place. Hooks and the MCP launcher run installed copies instead
// (shared/probedNative.ts).
import fs from 'node:fs';
import path from 'node:path';

/**
 * Where a packaged app keeps it, in order: resources/native-hooks/ by
 * `process.resourcesPath` where it is set, else beside the caller's bundle
 * (resources/daemon-bundle/, the daemon's own directory).
 */
export function nativeHelperCandidates(
  dirname: string,
  resources: string | undefined,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const exe = platform === 'win32' ? 'wmux-native.exe' : 'wmux-native';
  return [
    ...(resources ? [path.join(resources, 'native-hooks', exe)] : []),
    path.join(dirname, '..', 'native-hooks', exe),
  ];
}

/** The packaged helper, or null in a build that ships none. */
export function packagedNativeHelper(
  dirname: string = __dirname,
  resources: string | undefined = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
): string | null {
  return nativeHelperCandidates(dirname, resources).find((exe) => fs.existsSync(exe)) ?? null;
}
