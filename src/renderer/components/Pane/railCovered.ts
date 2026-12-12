import { createContext } from 'react';

/**
 * A rail page (Fleet, Bots, Schedules, Remote, Git, Settings, a plugin page)
 * covers the Workspaces page slot this provider wraps (see `selectRailCovered`
 * in WorkspaceViewport). Every terminal under it takes the same hidden path as
 * a background workspace's: output is held for a catch-up on return instead of
 * being parsed and drawn for a screen nobody sees. A context rather than the
 * route itself, because the Bots page mounts panes of its own on a rail page:
 * those are on screen, sit outside this provider, and read the default.
 */
export const RailCoveredContext = createContext(false);
