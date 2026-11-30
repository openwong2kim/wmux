// Per-workspace leaf cap. xterm.js + node-pty memory scales linearly with
// pane count, and the project memory budget targets ~200 MB for 10 panes
// (TODOS.md "Pane split max depth/count guard"). 20 leaves keeps a runaway
// shortcut spam (Ctrl+D held, scripted splits, etc.) from exhausting RAM
// while still being far more than any sane manual layout needs.
//
// Lives in its own module (re-exported from paneSlice) so pure rule modules
// such as moveSurfaceRefusal can read it without importing the slice.
export const MAX_PANES_PER_WORKSPACE = 20;
