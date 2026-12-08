//! Claude Code's wmux statusline, natively:
//!   `wmux-native <…/wmux-statusline.mjs>`   (stdin: Claude Code's statusline JSON)
//! The argv is the Node form's with the binary in front, so the entry still
//! names the script: an older wmux recognises it as its own.
//!
//! Same contract, rule for rule, as integrations/claude/bin/wmux-statusline.mjs:
//! the same line on stdout byte for byte, the same account-name lookups, and
//! the same push decision with the same per-pane state file. The push itself
//! stays in the script: when one is due this run claims it in the state file,
//! as the script does, and hands it to a detached `node <script> --push`.
//! Claude Code waits only for this process.
//!
//! The run is handed to `node <script> …` (stdio inherited, its exit code
//! kept) when
//!   1. the kill switch is on: WMUX_HOOK_RUNTIME=node, or a `native-disabled`
//!      file beside the binary;
//!   2. the script named in argv is not the one this port was made from
//!      (statusline.ported-from.sha256, CRLF read as LF);
//!   3. this is Windows, or a WSL pane's statusline (WMUX_STATUSLINE_CONFIG_DIR
//!      set): those stay on Node;
//!   4. argv holds anything after the script (the push child's `--push`).
//!
//! No script at the named path, or no node: the run stays native.

use crate::js::{self, js, Json};
use crate::paths;
use std::ffi::OsString;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

pub const BASENAME: &str = "wmux-statusline.mjs";
const PORTED_FROM: &str = include_str!("../statusline.ported-from.sha256");
const KILL_SWITCH_FILE: &str = "native-disabled";
const PUSH_PAYLOAD_ENV: &str = "WMUX_STATUSLINE_PUSH";
const PUSH_RETRY_MS: f64 = 60_000.0;
const PUSH_RESEND_MS: f64 = 10.0 * 60_000.0;
const HOUR_MS: f64 = 3_600_000.0;

/// The pinned hash of the script, from statusline.ported-from.sha256.
fn pinned() -> Option<&'static str> {
    PORTED_FROM.lines().find_map(|l| {
        let mut parts = l.split_whitespace();
        let hash = parts.next()?;
        (parts.next()? == BASENAME).then_some(hash)
    })
}

fn ported_from(file: &Path) -> bool {
    std::fs::read(file).is_ok_and(|b| Some(crate::sha256::lf_hex(&b).as_str()) == pinned())
}

/// `wmux-native statusline --self-test`: what the installer probes for.
pub fn self_test_line() -> String {
    format!("wmux-statusline protocol 1 {}", pinned().unwrap_or("-"))
}

fn kill_switch() -> bool {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf));
    paths::env("WMUX_HOOK_RUNTIME").as_deref() == Some("node")
        || exe_dir.is_some_and(|d| d.join(KILL_SWITCH_FILE).exists())
}

fn stays_on_node(file: &Path, args: &[OsString]) -> bool {
    cfg!(windows)
        || !args.is_empty()
        || std::env::var_os("WMUX_STATUSLINE_CONFIG_DIR").is_some_and(|v| !v.is_empty())
        || kill_switch()
        || !ported_from(file)
}

/// Runs `node <script> <args>` in place of this run when it should; returns
/// only when the run stays native.
fn hand_over(named: Option<&Path>, args: &[OsString]) {
    let Some(file) = named.filter(|p| p.is_file()) else {
        return;
    };
    if !stays_on_node(file, args) {
        return;
    }
    let mut cmd = std::process::Command::new("node");
    cmd.arg(file).args(args);
    if let Ok(status) = cmd.status() {
        std::process::exit(status.code().unwrap_or(1));
    }
}

/// The statusline's process.
pub fn run_process(named: Option<PathBuf>, args: Vec<OsString>) -> ! {
    hand_over(named.as_deref(), &args);
    let mut raw = Vec::new();
    let _ = std::io::stdin().read_to_end(&mut raw);
    let line = render(&raw, now_ms());
    let mut out = std::io::stdout();
    let _ = out.write_all(line.text.as_bytes());
    let _ = out.flush();
    if let (Some(sample), Some(script)) = (line.sample, named) {
        let _ = std::panic::catch_unwind(|| push_if_due(&script, line.push_dir, sample));
    }
    std::process::exit(0);
}

fn now_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0.0, |d| d.as_millis() as f64)
}

// ----- the line --------------------------------------------------------------

/// `readFileSync(0, 'utf8')` then `JSON.parse`, `{}` on any failure. Not
/// trimmed: a BOM fails JSON.parse there and must here.
fn parse_input(raw: &[u8]) -> Json {
    js::parse(&js(&String::from_utf8_lossy(raw))).unwrap_or(Json::Obj(Vec::new()))
}

fn num(v: Option<&Json>) -> Option<f64> {
    match v {
        Some(Json::Num(n)) => Some(*n),
        _ => None,
    }
}

fn text(v: Option<&Json>) -> Option<String> {
    match v {
        Some(Json::Str(s)) if !s.is_empty() => Some(js::lossy(s)),
        _ => None,
    }
}

/// `Math.round`: half rounds up (towards +∞), and -0 stays -0.
fn js_round(x: f64) -> f64 {
    let floor = x.floor();
    let r = if x - floor >= 0.5 { floor + 1.0 } else { floor };
    if r == 0.0 && x.is_sign_negative() {
        -0.0
    } else {
        r
    }
}

/// `path.resolve(p)` on POSIX: absolute, normalized, no trailing slash.
fn resolve(p: &str) -> String {
    let joined = if p.starts_with('/') {
        p.to_string()
    } else {
        let cwd = std::env::current_dir()
            .map(|d| d.to_string_lossy().into_owned())
            .unwrap_or_default();
        format!("{cwd}/{p}")
    };
    let n = paths::normalize_posix(&joined);
    if n.len() > 1 {
        n.trim_end_matches('/').to_string()
    } else {
        n
    }
}

/// `path.basename(p)` on POSIX.
fn basename(p: &str) -> String {
    p.trim_end_matches('/').rsplit('/').next().unwrap_or("").to_string()
}

fn read_json_file(path: &str) -> Option<Json> {
    let bytes = std::fs::read(path).ok()?;
    js::parse(&js(&String::from_utf8_lossy(&bytes))).ok()
}

/// Registered account name for this config dir, from wmux accounts.json.
fn lookup_account_name(home: &str, want: &str) -> Option<String> {
    let parsed = read_json_file(&paths::join(&[home, ".wmux", "accounts.json"]))?;
    let Some(Json::Arr(accounts)) = parsed.get("accounts") else {
        return None;
    };
    let hit = accounts.iter().find(|a| {
        matches!(a, Json::Obj(_))
            && a.get("vendor").and_then(Json::as_str) == Some(&js("claude"))
            && matches!(a.get("configDir"), Some(Json::Str(d)) if resolve(&js::lossy(d)) == want)
    })?;
    text(hit.get("name"))
}

/// The logged-in identity's email local part, from `.claude.json`.
fn lookup_login_email(home: &str, config_dir: &str, is_default: bool) -> Option<String> {
    let mut candidates = Vec::new();
    if is_default {
        candidates.push(paths::join(&[home, ".claude.json"]));
    }
    candidates.push(paths::join(&[config_dir, ".claude.json"]));
    for c in candidates {
        let Some(parsed) = read_json_file(&c) else {
            continue;
        };
        if let Some(email) = text(parsed.get("oauthAccount").and_then(|o| o.get("emailAddress"))) {
            return Some(match email.find('@') {
                Some(at) if at > 0 => email[..at].to_string(),
                _ => email,
            });
        }
    }
    None
}

struct Line {
    text: String,
    sample: Option<Json>,
    /// The config dir the push names: resolved CLAUDE_CONFIG_DIR, or null.
    push_dir: Option<String>,
}

fn render(raw: &[u8], now: f64) -> Line {
    let input = parse_input(raw);
    let home = paths::home_dir();
    let raw_config_dir = paths::env("CLAUDE_CONFIG_DIR").filter(|v| !v.is_empty());
    let config_dir = raw_config_dir
        .clone()
        .unwrap_or_else(|| paths::join(&[&home, ".claude"]));
    let want = resolve(&config_dir);
    let is_default = want == resolve(&paths::join(&[&home, ".claude"]));

    let mut parts: Vec<String> = Vec::new();
    if let Some(model) = text(input.get("model").and_then(|m| m.get("display_name"))) {
        let name = model.strip_suffix(" (1M context)").unwrap_or(&model).to_string();
        parts.push(match text(input.get("effort").and_then(|e| e.get("level"))) {
            Some(effort) => format!("{name} ({effort})"),
            None => name,
        });
    }
    parts.push(
        lookup_account_name(&home, &want)
            .or_else(|| lookup_login_email(&home, &config_dir, is_default))
            .unwrap_or_else(|| {
                if is_default {
                    "default".into()
                } else {
                    basename(&config_dir)
                }
            }),
    );
    if let Some(ctx) = num(input.get("context_window").and_then(|c| c.get("used_percentage"))) {
        parts.push(format!("ctx {}%", js::number(js_round(ctx))));
    }
    let rl = input.get("rate_limits");
    let window = |key: &str| rl.and_then(|r| r.get(key));
    let five = num(window("five_hour").and_then(|w| w.get("used_percentage")));
    let seven = num(window("seven_day").and_then(|w| w.get("used_percentage")));
    if let Some(pct) = five {
        let mut reset = String::new();
        if let Some(at) = num(window("five_hour").and_then(|w| w.get("resets_at"))) {
            if at * 1000.0 > now {
                let secs = (at * 1000.0).trunc().div_euclid(1000.0) as i64;
                if let Some((h, m)) = local_hour_minute(secs) {
                    reset = format!(" ↺ {h:02}:{m:02}");
                }
            }
        }
        parts.push(format!("5h {}%{reset}", js::number(js_round(pct))));
    }
    if let Some(pct) = seven {
        let mut reset = String::new();
        if let Some(at) = num(window("seven_day").and_then(|w| w.get("resets_at"))) {
            if at * 1000.0 > now {
                let left = at * 1000.0 - now;
                reset = if left >= 48.0 * HOUR_MS {
                    let hours = js_round(left / HOUR_MS);
                    let d = (hours / 24.0).floor();
                    let h = hours % 24.0;
                    if h > 0.0 {
                        format!(" ↺ {}d{}h", js::number(d), js::number(h))
                    } else {
                        format!(" ↺ {}d", js::number(d))
                    }
                } else {
                    format!(" ↺ {}h", js::number((left / HOUR_MS).ceil()))
                };
            }
        }
        parts.push(format!("7d {}%{reset}", js::number(js_round(pct))));
    }
    if five.is_none() && seven.is_none() {
        parts.push("usage —".into());
    }

    let mut sample = Vec::new();
    for key in ["five_hour", "seven_day"] {
        let w = window(key);
        if let (Some(pct), Some(at)) = (
            num(w.and_then(|w| w.get("used_percentage"))),
            num(w.and_then(|w| w.get("resets_at"))),
        ) {
            sample.push((
                js(key),
                Json::Obj(vec![(js("pct"), Json::Num(pct)), (js("resets_at"), Json::Num(at))]),
            ));
        }
    }
    Line {
        text: parts.join(" · "),
        sample: (!sample.is_empty()).then_some(Json::Obj(sample)),
        push_dir: raw_config_dir.map(|d| resolve(&d)),
    }
}

#[cfg(unix)]
fn local_hour_minute(secs: i64) -> Option<(i32, i32)> {
    crate::unix_sys::local_hour_minute(secs)
}

#[cfg(windows)]
fn local_hour_minute(_secs: i64) -> Option<(i32, i32)> {
    // Windows hands every run to Node before it gets here (stays_on_node).
    None
}

// ----- the push decision -----------------------------------------------------

/// mainPipePaths()[0]: WMUX_SOCKET_PATH when set and not the derived name.
fn first_pipe() -> String {
    let derived = paths::main_pipe_name();
    match paths::env("WMUX_SOCKET_PATH") {
        Some(env) if !env.is_empty() && env != derived => env,
        _ => derived,
    }
}

fn state_path(config_dir: Option<&str>) -> String {
    let pty = paths::env("WMUX_PTY_ID").unwrap_or_default();
    let key = crate::sha1::hex(format!("{}\0{}\0{}", first_pipe(), config_dir.unwrap_or(""), pty).as_bytes());
    paths::join(&[
        &paths::wmux_home_dir(),
        "statusline-push",
        &format!("{}.json", &key[..16]),
    ])
}

fn stringify(v: &Json) -> String {
    let mut out = String::new();
    js::stringify(v, &mut out);
    out
}

fn dir_json(config_dir: &Option<String>) -> Json {
    config_dir.as_ref().map_or(Json::Null, |d| Json::Str(js(d)))
}

/// The script's spawnPush: no token file, or the same sample still fresh in
/// the state file, means no push. Otherwise the send is claimed in the state
/// file and handed to a detached `node <script> --push`.
fn push_if_due(script: &Path, config_dir: Option<String>, sample: Json) {
    if !Path::new(&paths::auth_token_path()).exists() {
        return;
    }
    let sig = stringify(&Json::Obj(vec![
        (js("configDir"), dir_json(&config_dir)),
        (js("rateLimits"), sample.clone()),
    ]));
    let path = state_path(config_dir.as_deref());
    let now = now_ms();
    if let Some(prev) = read_json_file(&path) {
        if let Some(Json::Str(prev_sig)) = prev.get("sig") {
            let at = num(prev.get("at")).unwrap_or(0.0);
            let fresh = if js::truthy(prev.get("ok")) {
                PUSH_RESEND_MS
            } else {
                PUSH_RETRY_MS
            };
            if *prev_sig == js(&sig) && now - at < fresh {
                return;
            }
        }
    }
    write_state(
        &path,
        &stringify(&Json::Obj(vec![
            (js("sig"), Json::Str(js(&sig))),
            (js("ok"), Json::Bool(false)),
            (js("at"), Json::Num(now)),
        ])),
    );
    let payload = stringify(&Json::Obj(vec![
        (js("configDir"), dir_json(&config_dir)),
        (js("rateLimits"), sample),
        (js("sig"), Json::Str(js(&sig))),
    ]));
    let mut cmd = std::process::Command::new("node");
    cmd.arg(script)
        .arg("--push")
        .env(PUSH_PAYLOAD_ENV, payload)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    // A spawn failure is retried on a later render, as in the script.
    let _ = cmd.spawn();
}

fn write_state(path: &str, json: &str) {
    let dir = paths::join(&[&paths::wmux_home_dir(), "statusline-push"]);
    crate::fsx::ensure_dir(&dir, 0o700);
    let tmp = format!("{path}.{}.tmp", std::process::id());
    if crate::fsx::write_file(&tmp, json.as_bytes(), 0o600).is_ok() {
        let _ = std::fs::rename(&tmp, path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_pin_is_the_script_this_port_was_made_from() {
        let script = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../integrations/claude/bin")
            .join(BASENAME);
        assert!(
            ported_from(&script),
            "{BASENAME} changed: port the change to statusline.rs, then update statusline.ported-from.sha256"
        );
    }

    #[test]
    fn math_round_rules() {
        assert_eq!(js_round(2.5), 3.0);
        assert_eq!(js_round(-2.5), -2.0);
        assert_eq!(js_round(0.49999999999999994), 0.0);
        assert!(js_round(-0.2).is_sign_negative());
        assert_eq!(js::number(js_round(-0.2)), "0");
    }

    #[test]
    fn path_rules() {
        assert_eq!(resolve("/a/b/../c/"), "/a/c");
        assert_eq!(resolve("/"), "/");
        assert_eq!(basename("/x/acct/"), "acct");
    }

    #[test]
    fn a_bom_or_non_object_input_is_empty() {
        assert_eq!(parse_input(b"\xEF\xBB\xBF{}"), Json::Obj(Vec::new()));
        assert_eq!(parse_input(b""), Json::Obj(Vec::new()));
        assert!(matches!(parse_input(b"[1]"), Json::Arr(_)));
    }
}
