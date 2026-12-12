//! The protocol the terminal core and `wmux-native pane-reaper` speak (#3776),
//! in one file both crates include (wmux-native by `#[path]`), so the two
//! cannot disagree on it.

/// Passed as the reaper's first argument. A reaper that speaks another one
/// exits at once, and the daemon runs without it.
pub(crate) const PROTOCOL: &str = "2";
