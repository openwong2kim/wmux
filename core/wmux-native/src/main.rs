//! wmux-native: standalone native helpers for wmux.
//!
//!   wmux-native hook <flavour> [<Event>]   the Claude-compatible hook bridge
//!   wmux-native <…/wmux-hooks-bridge.mjs> <flavour> [<Event>]   the same: the
//!       argv the installer writes, so older wmux builds recognise the entry
//!   wmux-native claude-hook <Event> [flags…]   the Claude hook bridge
//!       (unix only; elsewhere it is the usage below)
//!   wmux-native <…/wmux-bridge.mjs> <Event> [flags…]   the same: the argv
//!       a Claude settings entry carries, so older wmux builds recognise it
//!   wmux-native <…/wmux-codex-hooks-bridge.mjs>   the Codex hooks bridge
//!   wmux-native <…/wmux-codex-notify.mjs> <payload>   the Codex notify bridge
//!   wmux-native codex --self-test   the Codex bridges' protocol and pins
//!   wmux-native --self-test   the Claude hook's protocol and pin (unix only)
//!   wmux-native --version | --help
//!
//! Each subcommand owns its own contract; `hook` never writes stdout and
//! always exits 0. More subcommands (an MCP shim) slot in beside it.
//!
//! Any other argv also exits 0, with the usage on stderr: hook hosts read
//! exit 2 as "block this action", so a typo, a non-UTF-8 argument or a newer
//! subcommand run by an older copy must never produce it.

// The Claude hook is unix only: Windows Claude hooks stay on Node.
#[cfg(unix)]
mod claude;
#[cfg(unix)]
mod claude_hook;
#[cfg(unix)]
mod claude_rpc;
#[cfg(unix)]
mod claude_transcript;
#[cfg(unix)]
mod claude_where;
mod codex;
mod codex_thread;
// Only the unix-only Claude hook uses most of it.
#[cfg_attr(windows, allow(dead_code))]
mod fsx;
mod hook;
mod js;
mod mcp_shim;
mod os_random;
mod paths;
mod rpc;
mod sha256;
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

/// The usage text: the Claude hook's commands exist on unix only.
const fn usage(unix: bool) -> &'static str {
    if unix {
        "usage: wmux-native hook <flavour> [<Event>]\n       wmux-native claude-hook <Event> [flags…]\n       wmux-native mcp-shim [--commander] [--core] [--role=R] [--bot*] | --self-test\n       wmux-native --version | --help | --self-test\n"
    } else {
        "usage: wmux-native hook <flavour> [<Event>]\n       wmux-native mcp-shim [--commander] [--core] [--role=R] [--bot*] | --self-test\n       wmux-native --version | --help\n"
    }
}

const USAGE: &str = usage(cfg!(unix));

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
    // On unix only `/` separates: `\` is a file name character there.
    #[cfg(unix)]
    let names_claude_bridge = sub
        .as_deref()
        .map(std::path::Path::new)
        .and_then(std::path::Path::file_name)
        == Some(std::ffi::OsStr::new(claude_hook::BRIDGE_BASENAME));
    match sub.as_ref().and_then(|s| s.to_str()) {
        #[cfg(unix)]
        _ if names_claude_bridge => claude_hook::run_process(args.collect(), sub.map(std::path::PathBuf::from)),
        _ if names_codex_hooks => codex::run_hooks_process(sub.map(std::path::PathBuf::from)),
        _ if names_codex_notify => codex::run_notify_process(sub.map(std::path::PathBuf::from), args.collect()),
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
        #[cfg(unix)]
        Some("claude-hook") => claude_hook::run_process(args.collect(), None),
        Some("codex") if args.next().as_deref() == Some(std::ffi::OsStr::new("--self-test")) => {
            println!("{}", codex::self_test_line());
        }
        Some("mcp-shim") => mcp_shim::run(&args.collect::<Vec<_>>()),
        Some("--version") => {
            println!("wmux-native {} ({MARKER})", env!("CARGO_PKG_VERSION"));
        }
        #[cfg(unix)]
        Some("--self-test") => println!("{}", claude_hook::self_test_line()),
        Some("--help") => print!("{USAGE}"),
        _ => eprint!("{USAGE}"),
    }
}

#[cfg(test)]
mod tests {
    use super::usage;

    #[test]
    fn only_unix_advertises_the_claude_hook() {
        for unix in [true, false] {
            let text = usage(unix);
            assert_eq!(text.contains("claude-hook"), unix, "{text}");
            assert_eq!(text.contains("--help | --self-test"), unix, "{text}");
            // mcp-shim's own --self-test exists everywhere.
            assert!(text.contains("[--bot*] | --self-test"), "{text}");
        }
    }
}
