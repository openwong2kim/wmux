// One workspace's stored autonomy, read without touching the disk each time.
import { loadDeckAutonomy, type WorkspaceAutonomy } from '../deck/deckAutonomyStore';

type AutonomyMap = Record<string, Partial<WorkspaceAutonomy>>;

// `loadDeckAutonomy` reads and parses a JSON file synchronously.
let autonomyCache: AutonomyMap | null = null;

/**
 * One workspace's stored autonomy entry, cached until the next autonomy write.
 * Undefined when the workspace has no entry or the store cannot be read.
 */
export function readWorkspaceAutonomyEntry(
  workspaceId: string,
): Partial<WorkspaceAutonomy> | undefined {
  try {
    if (!autonomyCache) autonomyCache = loadDeckAutonomy() as AutonomyMap;
    return autonomyCache[workspaceId];
  } catch {
    return undefined;
  }
}

/** Drop the cached autonomy map (call from `onAutonomyWritten`). */
export function invalidateAutonomyCache(): void {
  autonomyCache = null;
}
