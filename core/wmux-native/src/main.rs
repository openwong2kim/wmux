//! wmux-native: standalone native helpers for wmux.
//!
//!   wmux-native hook <flavour> [<Event>]   the Claude-compatible hook bridge
//!   wmux-native <…/wmux-hooks-bridge.mjs> <flavour> [<Event>]   the same: the
//!       argv the installer writes, so older wmux builds recognise the entry
//!   wmux-native claude-hook <Event> [flags…]   the Claude hook bridge
//!   wmux-native <…/wmux-bridge.mjs> <Event> [flags…]   the same: the argv
//!       a Claude settings entry carries, so older wmux builds recognise it
//!   wmux-native <…/wmux-codex-hooks-bridge.mjs>   the Codex hooks bridge
//!   wmux-native <…/wmux-codex-notify.mjs> <payload>   the Codex notify bridge
//!   wmux-native codex --self-test   the Codex bridges' protocol and pins
//!   wmux-native codex --origin-chain <pid>   the Node Codex bridge's origin
//!       walk on Windows, in its PowerShell walk's `L<command line>` lines
//!       (exit 1, nothing printed, on other systems)
//!   wmux-native --self-test   the Claude hook's protocol and pin
//!   wmux-native pane-reaper <protocol> <daemon pid>   holds each Windows
//!       pane's job for the daemon that started it, and stops its panes as
//!       a close does if that daemon ends abruptly (pane_reaper.rs)
//!   wmux-native path-reader   answers the git watcher's reads, one JSON
//!       object per line, until stdin closes (path_reader.rs)
//!   wmux-native --version | --help
//!
//! Each subcommand owns its own contract; `hook` never writes stdout and
//! always exits 0. More subcommands (an MCP shim) slot in beside it.
//!
//! Any other argv also exits 0, with the usage on stderr: hook hosts read
//! exit 2 as "block this action", so a typo, a non-UTF-8 argument or a newer
//! subcommand run by an older copy must never produce it.

mod claude;
mod claude_hook;
#[cfg(windows)]
mod claude_pipe;
mod claude_rpc;
mod claude_transcript;
mod claude_where;
mod codex;
mod codex_thread;
mod fsx;
mod hook;
mod js;
mod mcp_shim;
mod os_random;
mod pane_reaper;
// The reaper's protocol, shared with the terminal core so the two agree.
#[rustfmt::skip]
#[path = "../../wmux-term/src/pane_reaper_protocol.rs"]
mod pane_reaper_protocol;
// The Windows pane stop (#3768) the reaper runs after a crash, shared with
// the terminal core by path: this crate has no dependencies. Its daemon-side
// parts go unused here. Formatted with the core's own settings.
#[cfg(windows)]
#[allow(dead_code)]
#[rustfmt::skip]
#[path = "../../wmux-term/src/pane_stop_plan.rs"]
mod pane_stop_plan;
#[cfg(windows)]
#[allow(dead_code, clashing_extern_declarations)] // its job class is u32, mcp_shim's i32: one ABI
#[rustfmt::skip]
#[path = "../../wmux-term/src/pane_stop_win.rs"]
mod pane_stop_win;
mod path_reader;
mod paths;
mod rpc;
mod sha1;
mod sha256;
mod statusline;
mod targets;
#[cfg(test)]
mod testenv;
#[cfg(unix)]
mod unix_sys;

/// Ownership marker: the hook installer recognises a wmux-written copy of this
/// binary by this text, as it does the bridge script by its first line.
pub const MARKER: &str = "wmux-managed: native-hooks";

/// The Node bridge's file name (SHARED_HOOKS_BRIDGE_BASENAME in hookFlavours.ts).
const BRIDGE_BASENAME: &str = "wmux-hooks-bridge.mjs";

const USAGE: &str = "usage: wmux-native hook <flavour> [<Event>]\n       wmux-native claude-hook <Event> [flags…]\n       wmux-native mcp-shim [--commander] [--core] [--role=R] [--bot*] | --self-test\n       wmux-native --version | --help | --self-test\n";

fn main() {
    // A panic must not print: hook output is read by the agent.
    std::panic::set_hook(Box::new(|_| {}));
    let mut args = std::env::args_os().skip(1);
    let sub = args.next();
    let sub_text = sub.as_ref().map(|s| s.to_string_lossy());
    // The basename of a `/` or `\` path, as the installer's ownership check reads it.
    let basename = sub_text.as_deref().and_then(|s| s.rsplit(['/', '\\']).next());
    let names_bridge = basename == Some(BRIDGE_BASENAME);
    let names_codex_hooks = basename == Some(codex::HOOKS_BRIDGE_BASENAME);
    let names_codex_notify = basename == Some(codex::NOTIFY_BASENAME);
    let names_statusline = basename == Some(statusline::BASENAME);
    // On unix only `/` separates: `\` is a file name character there.
    #[cfg(unix)]
    let names_claude_bridge = sub
        .as_deref()
        .map(std::path::Path::new)
        .and_then(std::path::Path::file_name)
        == Some(std::ffi::OsStr::new(claude_hook::BRIDGE_BASENAME));
    #[cfg(windows)]
    let names_claude_bridge = basename == Some(claude_hook::BRIDGE_BASENAME);
    match sub.as_ref().and_then(|s| s.to_str()) {
        _ if names_claude_bridge => claude_hook::run_process(args.collect(), sub.map(std::path::PathBuf::from)),
        _ if names_codex_hooks => codex::run_hooks_process(sub.map(std::path::PathBuf::from)),
        _ if names_codex_notify => codex::run_notify_process(sub.map(std::path::PathBuf::from), args.collect()),
        _ if names_statusline => statusline::run_process(sub.map(std::path::PathBuf::from), args.collect()),
        _ if names_bridge => {
            let flavour = args.next().map(|a| paths::os_to_js(&a));
            let event = args.next().map(|a| paths::os_to_js(&a));
            hook::run_hook_process(flavour, event);
        }
        Some("hook") => {
            let flavour = args.next().map(|a| paths::os_to_js(&a));
            let event = args.next().map(|a| paths::os_to_js(&a));
            hook::run_hook_process(flavour, event);
        }
        Some("claude-hook") => claude_hook::run_process(args.collect(), None),
        Some("codex") => match args.next().as_deref().and_then(|a| a.to_str()) {
            Some("--self-test") => println!("{}", codex::self_test_line()),
            Some("--origin-chain") => std::process::exit(codex_thread::run_origin_chain(args.next().as_deref())),
            _ => eprint!("{USAGE}"),
        },
        Some("statusline") if args.next().as_deref() == Some(std::ffi::OsStr::new("--self-test")) => {
            println!("{}", statusline::self_test_line());
        }
        Some("mcp-shim") => mcp_shim::run(&args.collect::<Vec<_>>()),
        Some("pane-reaper") => std::process::exit(pane_reaper::run(&args.collect::<Vec<_>>())),
        Some("path-reader") => path_reader::run(),
        Some("--version") => {
            println!("wmux-native {} ({MARKER})", env!("CARGO_PKG_VERSION"));
        }
        Some("--self-test") => println!("{}", claude_hook::self_test_line()),
        Some("--help") => print!("{USAGE}"),
        _ => eprint!("{USAGE}"),
    }
}

#[cfg(test)]
mod tests {
    use super::USAGE;

    #[test]
    fn every_platform_advertises_the_claude_hook() {
        assert!(USAGE.contains("claude-hook <Event>"), "{USAGE}");
        assert!(USAGE.contains("--help | --self-test"), "{USAGE}");
        // mcp-shim's own --self-test.
        assert!(USAGE.contains("[--bot*] | --self-test"), "{USAGE}");
    }
}
