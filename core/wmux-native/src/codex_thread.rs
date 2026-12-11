//! integrations/codex/bin/wmux-codex-thread.mjs, natively: who spawned a Codex
//! hook or notify run (the origin walk), what kind of thread it is about (the
//! rollout's session_meta), and the per-account thread-owner records that map
//! a shared app-server's thread back to the pane that started it.
//!
//! Rule for rule with the Node module; the owner records are byte-compatible
//! with it in both directions (same file names, same JSON), so a Node run and
//! a native run on one machine read each other's records.

use crate::js::{self, js, JsStr, Json};
use crate::paths;
use std::time::{Duration, Instant};

const SELF_BASENAMES: [&str; 2] = ["wmux-codex-notify.mjs", "wmux-codex-hooks-bridge.mjs"];
const MAX_ORIGIN_HOPS: usize = 4;
const ORIGIN_LOOKUP_BUDGET_MS: u64 = 900;
const ORIGIN_LOOKUP_BUDGET_ENV: &str = "WMUX_CODEX_ORIGIN_LOOKUP_BUDGET_MS";
pub const HANDED_ARGV_ENV: &str = "WMUX_CODEX_NOTIFIER_ARGV";
const CODEX_VALUE_OPTIONS: [&str; 18] = [
    "-c",
    "--config",
    "--enable",
    "--disable",
    "--remote",
    "--remote-auth-token-env",
    "-m",
    "--model",
    "--local-provider",
    "-p",
    "--profile",
    "-s",
    "--sandbox",
    "-C",
    "--cd",
    "--add-dir",
    "-a",
    "--ask-for-approval",
];
const SESSION_META_MAX_BYTES: u64 = 1024 * 1024;
const MAX_PARENT_HOPS: usize = 8;
const MAX_ROLLOUT_DIR_ENTRIES: usize = 20_000;
pub const WSL_HAND_OVER_ENV: [&str; 3] = ["WMUX_WSL_CODEX_HOOK", HANDED_ARGV_ENV, "WMUX_WSL_AGENT_PROC"];
const OWNER_ENV_KEYS: [&str; 6] = [
    "WMUX_PTY_ID",
    "WMUX_WORKSPACE_ID",
    "WMUX_SURFACE_ID",
    "WMUX_DATA_SUFFIX",
    "WMUX_PIPE_NAME",
    "WMUX_HOOKS_TO_MAIN",
];

/// `nonEmptyStr(process.env[name])`.
pub fn env_nonempty(name: &str) -> Option<JsStr> {
    paths::env_js(name).filter(|v| !v.is_empty())
}

fn codex_home() -> String {
    match env_nonempty("CODEX_HOME") {
        Some(home) => js::lossy(&home),
        None => paths::join(&[&paths::home_dir(), ".codex"]),
    }
}

pub fn codex_sessions_root() -> String {
    paths::join(&[&codex_home(), "sessions"])
}

// ----- Process origin --------------------------------------------------------

fn strip_quotes(s: &str) -> String {
    s.chars().filter(|c| *c != '"' && *c != '\'').collect()
}

fn is_self_token(token: &str) -> bool {
    let t = strip_quotes(token).to_lowercase();
    SELF_BASENAMES.iter().any(|name| t.contains(name))
}

/// tokenizeCommandLine: CommandLineToArgvW's rules.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn tokenize_command_line(s: &str) -> Vec<String> {
    let s: Vec<char> = s.chars().collect();
    let mut tokens = Vec::new();
    let mut cur = String::new();
    let (mut in_token, mut quoted) = (false, false);
    let mut i = 0;
    while i < s.len() {
        let ch = s[i];
        if ch == '\\' {
            let mut n = 0;
            while s.get(i) == Some(&'\\') {
                n += 1;
                i += 1;
            }
            if s.get(i) == Some(&'"') {
                cur.push_str(&"\\".repeat(n >> 1));
                if n % 2 == 1 {
                    cur.push('"');
                } else {
                    quoted = !quoted;
                }
            } else {
                cur.push_str(&"\\".repeat(n));
                i -= 1;
            }
            in_token = true;
        } else if ch == '"' {
            if quoted && s.get(i + 1) == Some(&'"') {
                cur.push('"');
                i += 1;
            } else {
                quoted = !quoted;
            }
            in_token = true;
        } else if (ch == ' ' || ch == '\t') && !quoted {
            if in_token {
                tokens.push(std::mem::take(&mut cur));
            }
            cur.clear();
            in_token = false;
        } else {
            cur.push(ch);
            in_token = true;
        }
        i += 1;
    }
    if in_token {
        tokens.push(cur);
    }
    tokens
}

fn is_line_terminator(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

fn codex_subcommand_index(argv: &[String]) -> Option<usize> {
    let mut i = 1;
    while i < argv.len() {
        let arg = argv[i].as_str();
        if arg == "--" {
            return None;
        }
        if CODEX_VALUE_OPTIONS.contains(&arg) {
            i += 2;
            continue;
        }
        // /^-i./
        let image_short = arg.starts_with("-i") && arg[2..].chars().next().is_some_and(|c| !is_line_terminator(c));
        if arg == "-i" || arg == "--image" || arg.starts_with("--image=") || image_short {
            return None;
        }
        if arg.starts_with('-') {
            i += 1;
            continue;
        }
        return Some(i);
    }
    None
}

/// isSharedServerArgv.
pub fn is_shared_server_argv(argv: &[String]) -> bool {
    let has = |w: &str| argv.iter().any(|a| a == w);
    if has("--managed-daemon") && has("app-server") {
        return true;
    }
    let Some(sub) = codex_subcommand_index(argv) else {
        return false;
    };
    if argv[sub] != "app-server" {
        return false;
    }
    let mut i = sub + 1;
    while i < argv.len() {
        let arg = argv[i].as_str();
        if arg == "--" {
            break;
        }
        if arg == "--managed-daemon" {
            return true;
        }
        let listen = if arg == "--listen" {
            argv.get(i + 1).map(String::as_str)
        } else {
            arg.strip_prefix("--listen=")
        };
        if listen.is_some_and(|l| l != "stdio://") {
            return true;
        }
        i += 1;
    }
    false
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Origin {
    SharedServer,
    Process,
    Unknown,
    Unclaimed,
    Timeout,
}

impl Origin {
    pub fn as_str(self) -> &'static str {
        match self {
            Origin::SharedServer => "shared-server",
            Origin::Process => "process",
            Origin::Unknown => "unknown",
            Origin::Unclaimed => "unclaimed",
            Origin::Timeout => "timeout",
        }
    }
}

/// /^codex(?:[-.](?:[a-z0-9_-]+))?$/i
fn is_codex_executable(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let Some(rest) = lower.strip_prefix("codex") else {
        return false;
    };
    if rest.is_empty() {
        return true;
    }
    let mut chars = rest.chars();
    matches!(chars.next(), Some('-' | '.'))
        && !chars.as_str().is_empty()
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// classifyNotifierOrigin.
pub fn classify_notifier_origin(chain: &[Vec<String>]) -> Origin {
    for argv in chain {
        if argv.is_empty() {
            return Origin::Unknown;
        }
        if argv.iter().any(|t| is_self_token(t)) {
            continue;
        }
        if is_shared_server_argv(argv) {
            return Origin::SharedServer;
        }
        let stripped = strip_quotes(&argv[0]);
        let executable = stripped.rsplit(['/', '\\']).next().unwrap_or("");
        return if is_codex_executable(executable) {
            Origin::Process
        } else {
            Origin::Unknown
        };
    }
    Origin::Unknown
}

/// claimsPaneIdentity(process.env).
pub fn claims_pane_identity() -> bool {
    [
        "WMUX_PTY_ID",
        "WMUX_WORKSPACE_ID",
        "WMUX_SURFACE_ID",
        "WMUX_DATA_SUFFIX",
    ]
    .iter()
    .any(|k| env_nonempty(k).is_some())
}

/// parseProcEntry: `/proc/<pid>/cmdline` + `/proc/<pid>/stat`.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn parse_proc_entry(cmdline: &str, stat: &str) -> (Vec<String>, u32) {
    let mut argv: Vec<String> = cmdline.split('\0').map(String::from).collect();
    if argv.last().is_some_and(String::is_empty) {
        argv.pop();
    }
    // stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]
    let units: Vec<char> = stat.chars().collect();
    let close = units.iter().rposition(|c| *c == ')').map_or(-1, |i| i as i64);
    let from = (close + 2).max(0) as usize;
    let tail: String = units.get(from..).map(|s| s.iter().collect()).unwrap_or_default();
    let ppid = tail.split(' ').nth(1).and_then(|f| f.parse::<u32>().ok()).unwrap_or(0);
    (argv, ppid)
}

/// parsePsEntry: /^\s*(\d+)\s+(.*\S)/ on `ps -o ppid=,args=` output.
#[cfg_attr(any(windows, target_os = "linux"), allow(dead_code))]
pub fn parse_ps_entry(out: &str) -> Option<(Vec<String>, u32)> {
    let s = out.trim_start_matches(|c: char| c.len_utf16() == 1 && js::is_space(c as u16));
    let digits: String = s.chars().take_while(char::is_ascii_digit).collect();
    if digits.is_empty() {
        return None;
    }
    let rest = &s[digits.len()..];
    let after = rest.trim_start_matches(|c: char| c.len_utf16() == 1 && js::is_space(c as u16));
    if after.len() == rest.len() {
        return None;
    }
    // `(.*\S)`: up to the last non-space before the first line terminator.
    let line = after.split(is_line_terminator).next().unwrap_or("");
    let args = line.trim_end_matches(|c: char| c.len_utf16() == 1 && js::is_space(c as u16));
    if args.is_empty() {
        return None;
    }
    let tokens: Vec<String> = args
        .split(|c: char| c.len_utf16() == 1 && js::is_space(c as u16))
        .filter(|t| !t.is_empty())
        .map(String::from)
        .collect();
    Some((tokens, digits.parse::<u32>().unwrap_or(0)))
}

/// parseHandedArgv.
pub fn parse_handed_argv(value: &str) -> Vec<String> {
    let mut argv: Vec<String> = value.split('\x1f').map(String::from).collect();
    if argv.last().is_some_and(String::is_empty) {
        argv.pop();
    }
    argv
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Stop {
    Complete,
    Unreadable,
    Timeout,
}

pub struct Lookup {
    pub chain: Vec<Vec<String>>,
    pub stop: Stop,
    pub elapsed_ms: u64,
    pub budget_ms: u64,
}

fn origin_lookup_budget_ms() -> u64 {
    // Number(x): an integer > 0 only.
    let raw = paths::env(ORIGIN_LOOKUP_BUDGET_ENV).unwrap_or_default();
    let t = raw.trim();
    match t.parse::<f64>() {
        // Past a day the walk is unbounded in practice; the clamp keeps
        // `Instant + budget` from overflowing where Node takes any integer.
        Ok(n) if !t.is_empty() && n.fract() == 0.0 && n > 0.0 && n.is_finite() => n.min(86_400_000.0) as u64,
        _ => ORIGIN_LOOKUP_BUDGET_MS,
    }
}

enum RunError {
    #[allow(dead_code)]
    Timeout(Vec<u8>),
    Failed,
}

/// execFileSync with a timeout: stdout on exit 0, the bytes read so far on a
/// timeout (the child is killed), Failed otherwise.
#[cfg_attr(any(windows, target_os = "linux"), allow(dead_code))]
fn run_with_timeout(mut cmd: std::process::Command, timeout: Duration) -> Result<Vec<u8>, RunError> {
    use std::io::Read;
    use std::process::Stdio;
    use std::sync::{Arc, Mutex};
    let deadline = Instant::now() + timeout;
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd.spawn().map_err(|_| RunError::Failed)?;
    let out = Arc::new(Mutex::new(Vec::new()));
    let reader = child.stdout.take().map(|mut stdout| {
        let out = out.clone();
        std::thread::spawn(move || {
            let mut chunk = [0u8; 4096];
            while let Ok(n) = stdout.read(&mut chunk) {
                if n == 0 {
                    break;
                }
                out.lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .extend_from_slice(&chunk[..n]);
            }
        })
    });
    let take = |out: &Arc<Mutex<Vec<u8>>>| std::mem::take(&mut *out.lock().unwrap_or_else(|e| e.into_inner()));
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if let Some(r) = reader {
                    let _ = r.join();
                }
                return if status.success() {
                    Ok(take(&out))
                } else {
                    Err(RunError::Failed)
                };
            }
            Ok(None) if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                if let Some(r) = reader {
                    let _ = r.join();
                }
                return Err(RunError::Timeout(take(&out)));
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(1)),
            Err(_) => return Err(RunError::Failed),
        }
    }
}

#[cfg(target_os = "linux")]
fn proc_entry(pid: u32, _remaining: Duration) -> Result<Option<(Vec<String>, u32)>, RunError> {
    let read = |name: &str| {
        std::fs::read(format!("/proc/{pid}/{name}"))
            .map(|b| String::from_utf8_lossy(&b).into_owned())
            .map_err(|_| RunError::Failed)
    };
    Ok(Some(parse_proc_entry(&read("cmdline")?, &read("stat")?)))
}

#[cfg(all(unix, not(target_os = "linux")))]
fn proc_entry(pid: u32, remaining: Duration) -> Result<Option<(Vec<String>, u32)>, RunError> {
    let ps = if std::path::Path::new("/bin/ps").exists() {
        "/bin/ps"
    } else {
        "ps"
    };
    let mut cmd = std::process::Command::new(ps);
    cmd.args(["-ww", "-o", "ppid=,args=", "-p", &pid.to_string()]);
    let out = run_with_timeout(cmd, remaining)?;
    Ok(parse_ps_entry(&String::from_utf8_lossy(&out)))
}

/// The origin walk's stop rules over any process table, as the PowerShell
/// walk applied them: from `start_pid`, at most MAX_ORIGIN_HOPS ancestors,
/// never pid 0, each one's command line with line breaks flattened, up to and
/// including the first whose line names neither of this program's wrappers
/// (a case-insensitive substring test, as `-notlike '*x*'`). `read` gives an
/// ancestor's parent pid and command line: None when the process is gone, a
/// None command line when it cannot be opened or read; either ends the walk
/// with the lines read so far, reported as timed out when the deadline passed
/// during that read (a decisive line read late still counts). `expired` is
/// asked before every hop; true ends the walk and reports it as timed out.
/// `emit` gets each line as soon as it is read.
#[cfg_attr(not(windows), allow(dead_code))]
fn walk_origin_chain(
    start_pid: u32,
    mut read: impl FnMut(u32) -> Option<(u32, Option<String>)>,
    mut expired: impl FnMut() -> bool,
    mut emit: impl FnMut(&str),
) -> (Vec<String>, bool) {
    let mut lines = Vec::new();
    let mut pid = start_pid;
    for _ in 0..MAX_ORIGIN_HOPS {
        if pid == 0 {
            break;
        }
        if expired() {
            return (lines, true);
        }
        let Some((ppid, Some(cmdline))) = read(pid) else {
            return (lines, expired());
        };
        let line = cmdline.replace(['\r', '\n'], " ");
        let lower = line.to_lowercase();
        let wrapper = SELF_BASENAMES.iter().any(|name| lower.contains(name));
        emit(&line);
        lines.push(line);
        if !wrapper {
            break;
        }
        pid = ppid;
    }
    (lines, false)
}

/// The Win32 calls behind the Windows origin walk: one Toolhelp32 snapshot
/// for the parent pids, and each ancestor's command line from its PEB.
#[cfg(windows)]
mod win {
    use core::ffi::c_void;
    use std::collections::HashMap;

    type Handle = *mut c_void;

    #[repr(C)]
    struct ProcessEntry32W {
        size: u32,
        usage: u32,
        pid: u32,
        heap: usize,
        module: u32,
        threads: u32,
        ppid: u32,
        base_pri: i32,
        flags: u32,
        exe: [u16; 260],
    }

    #[repr(C)]
    struct UnicodeString {
        length: u16,
        maximum_length: u16,
        buffer: *const u16,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateToolhelp32Snapshot(flags: u32, pid: u32) -> Handle;
        fn Process32FirstW(snap: Handle, entry: *mut ProcessEntry32W) -> i32;
        fn Process32NextW(snap: Handle, entry: *mut ProcessEntry32W) -> i32;
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> Handle;
        fn CloseHandle(h: Handle) -> i32;
    }

    #[link(name = "ntdll")]
    extern "system" {
        fn NtQueryInformationProcess(
            process: Handle,
            class: u32,
            info: *mut c_void,
            len: u32,
            returned: *mut u32,
        ) -> i32;
    }

    const TH32CS_SNAPPROCESS: u32 = 2;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const PROCESS_COMMAND_LINE_INFORMATION: u32 = 60;
    const STATUS_INFO_LENGTH_MISMATCH: i32 = 0xC000_0004_u32 as i32;
    const STATUS_BUFFER_TOO_SMALL: i32 = 0xC000_0023_u32 as i32;
    const STATUS_BUFFER_OVERFLOW: i32 = 0x8000_0005_u32 as i32;

    /// pid → parent pid of every process, from one snapshot; None when no
    /// snapshot could be taken.
    pub fn process_parents() -> Option<HashMap<u32, u32>> {
        // SAFETY: the entry is a valid, sized buffer; the snapshot handle is
        // closed once, below, on every path past its creation.
        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snap as isize == -1 {
                return None;
            }
            let mut parents = HashMap::new();
            let mut e: ProcessEntry32W = std::mem::zeroed();
            e.size = std::mem::size_of::<ProcessEntry32W>() as u32;
            let mut ok = Process32FirstW(snap, &mut e);
            while ok != 0 {
                parents.insert(e.pid, e.ppid);
                ok = Process32NextW(snap, &mut e);
            }
            CloseHandle(snap);
            Some(parents)
        }
    }

    /// The command line of `pid`, or None when the process cannot be opened
    /// or read.
    pub fn command_line(pid: u32) -> Option<String> {
        // SAFETY: a plain open; a non-null handle is closed once, below.
        let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if process.is_null() {
            return None;
        }
        let line = query_command_line(process);
        // SAFETY: the handle opened above, closed once.
        unsafe { CloseHandle(process) };
        line
    }

    /// NtQueryInformationProcess(ProcessCommandLineInformation): a
    /// UNICODE_STRING at the start of the buffer, its text after it. The
    /// buffer grows once or twice to the length the call asks for.
    fn query_command_line(process: Handle) -> Option<String> {
        let word = std::mem::size_of::<usize>();
        let mut want: u32 = 1024;
        for _ in 0..3 {
            // Pointer-aligned, for the UNICODE_STRING at its start.
            let mut buf = vec![0usize; (want as usize).div_ceil(word)];
            let cap = (buf.len() * word) as u32;
            let mut returned = 0u32;
            // SAFETY: `buf` holds `cap` writable bytes.
            let status = unsafe {
                NtQueryInformationProcess(
                    process,
                    PROCESS_COMMAND_LINE_INFORMATION,
                    buf.as_mut_ptr().cast(),
                    cap,
                    &mut returned,
                )
            };
            match status {
                0 => return decode(&buf),
                STATUS_INFO_LENGTH_MISMATCH | STATUS_BUFFER_TOO_SMALL | STATUS_BUFFER_OVERFLOW if returned > cap => {
                    want = returned
                }
                _ => return None,
            }
        }
        None
    }

    /// The text of the UNICODE_STRING at the start of `buf`, read only when it
    /// lies inside `buf`.
    fn decode(buf: &[usize]) -> Option<String> {
        if std::mem::size_of_val(buf) < std::mem::size_of::<UnicodeString>() {
            return None;
        }
        // SAFETY: `buf` is at least one UNICODE_STRING long and aligned for it.
        let us = unsafe { &*buf.as_ptr().cast::<UnicodeString>() };
        let bytes = us.length as usize;
        if bytes == 0 {
            return Some(String::new());
        }
        let base = buf.as_ptr() as usize;
        let end = base + std::mem::size_of_val(buf);
        let start = us.buffer as usize;
        if start < base || !start.is_multiple_of(2) || !bytes.is_multiple_of(2) || start.checked_add(bytes)? > end {
            return None;
        }
        // SAFETY: the range was checked to lie inside `buf`, u16-aligned.
        let units = unsafe { std::slice::from_raw_parts(us.buffer, bytes / 2) };
        Some(String::from_utf16_lossy(units))
    }
}

/// The Windows origin walk's raw lines (see walk_origin_chain) from
/// `start_pid`, or from this process's parent (`process.ppid`) read off the
/// same snapshot, and whether `deadline` cut it short; None when no process
/// snapshot could be taken. `emit` gets each line as soon as it is read.
#[cfg(windows)]
fn windows_origin_lines(
    start_pid: Option<u32>,
    deadline: Option<Instant>,
    emit: impl FnMut(&str),
) -> Option<(Vec<String>, bool)> {
    let parents = win::process_parents()?;
    let start_pid = start_pid.unwrap_or_else(|| parents.get(&std::process::id()).copied().unwrap_or(0));
    Some(walk_origin_chain(
        start_pid,
        |pid| parents.get(&pid).map(|&ppid| (ppid, win::command_line(pid))),
        || deadline.is_some_and(|d| Instant::now() >= d),
        emit,
    ))
}

#[cfg(windows)]
type Chain = Vec<Vec<String>>;

/// The Windows origin walk, tokenized: Ok with what was read (an ancestor
/// that is gone or cannot be read ends it, as the PowerShell walk's
/// `catch { break }` did), Timeout with the partial chain past `deadline`,
/// Failed when no process snapshot could be taken.
#[cfg(windows)]
fn ancestor_chain_windows(start_pid: Option<u32>, deadline: Instant) -> Result<Chain, (RunError, Chain)> {
    let tokenize = |lines: Vec<String>| -> Chain { lines.iter().map(|l| tokenize_command_line(l)).collect() };
    match windows_origin_lines(start_pid, Some(deadline), |_| {}) {
        Some((lines, false)) => Ok(tokenize(lines)),
        Some((lines, true)) => Err((RunError::Timeout(Vec::new()), tokenize(lines))),
        None => Err((RunError::Failed, Vec::new())),
    }
}

/// `wmux-native codex --origin-chain <pid>`: the Windows origin walk from
/// `<pid>` for the Node bridge (ancestorChainWindows), in the lines its
/// PowerShell walk printed: one `L<command line>` line per ancestor, nearest
/// first, line breaks flattened, UTF-8; exit 0. Each line is written and
/// flushed as soon as its ancestor is read, so a caller that times out keeps
/// the complete lines printed so far, as with PowerShell. The caller's
/// timeout bounds it, as it bounded PowerShell. Exit 1 when the pid is not a
/// number, a line cannot be written, or no process snapshot could be taken,
/// and always on other systems (prints nothing there), so the caller falls
/// back to its own walk.
pub fn run_origin_chain(pid: Option<&std::ffi::OsStr>) -> i32 {
    let Some(pid) = pid.and_then(|p| p.to_str()).and_then(|p| p.parse::<u32>().ok()) else {
        return 1;
    };
    #[cfg(windows)]
    {
        use std::io::Write;
        let mut out = std::io::stdout().lock();
        let mut write_failed = false;
        let emit = |line: &str| {
            if !write_failed && (writeln!(out, "L{line}").is_err() || out.flush().is_err()) {
                write_failed = true;
            }
        };
        match windows_origin_lines(Some(pid), None, emit) {
            Some(_) if !write_failed => 0,
            _ => 1,
        }
    }
    #[cfg(not(windows))]
    {
        let _ = pid;
        1
    }
}

/// `process.ppid`.
#[cfg(unix)]
fn parent_pid() -> u32 {
    std::os::unix::process::parent_id()
}

/// readAncestorLookup(process.ppid).
pub fn read_ancestor_lookup() -> Lookup {
    let budget_ms = origin_lookup_budget_ms();
    let started = Instant::now();
    if let Some(handed) = paths::env(HANDED_ARGV_ENV).filter(|h| !h.is_empty()) {
        return Lookup {
            chain: vec![parse_handed_argv(&handed)],
            stop: Stop::Complete,
            elapsed_ms: 0,
            budget_ms,
        };
    }
    let deadline = started + Duration::from_millis(budget_ms);
    let mut chain = Vec::new();
    let mut stop = Stop::Complete;
    #[cfg(windows)]
    match ancestor_chain_windows(None, deadline) {
        Ok(c) => chain = c,
        Err((RunError::Timeout(_), c)) => {
            stop = Stop::Timeout;
            chain = c;
        }
        Err(_) => stop = Stop::Unreadable,
    }
    #[cfg(unix)]
    {
        let mut pid = parent_pid();
        let mut hop = 0;
        while hop < MAX_ORIGIN_HOPS && pid > 1 {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                stop = Stop::Timeout;
                break;
            }
            match proc_entry(pid, remaining) {
                Ok(Some((argv, ppid))) => {
                    let wrapper = argv.iter().any(|t| is_self_token(t));
                    chain.push(argv);
                    if !wrapper {
                        break;
                    }
                    pid = ppid;
                }
                Ok(None) => {
                    stop = Stop::Unreadable;
                    break;
                }
                Err(RunError::Timeout(_)) => {
                    stop = Stop::Timeout;
                    break;
                }
                Err(RunError::Failed) => {
                    stop = Stop::Unreadable;
                    break;
                }
            }
            hop += 1;
        }
    }
    let _ = deadline;
    Lookup {
        chain,
        stop,
        elapsed_ms: started.elapsed().as_millis() as u64,
        budget_ms,
    }
}

/// notifierOriginLookup(process.env).
pub fn notifier_origin_lookup() -> (Origin, Option<Lookup>) {
    if !claims_pane_identity() {
        return (Origin::Unclaimed, None);
    }
    let lookup = read_ancestor_lookup();
    let origin = classify_notifier_origin(&lookup.chain);
    let origin = if origin == Origin::Unknown && lookup.stop == Stop::Timeout {
        Origin::Timeout
    } else {
        origin
    };
    (origin, Some(lookup))
}

// ----- Sub-agent threads -----------------------------------------------------

/// THREAD_ID_RE: /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
pub fn is_thread_id(id: &str) -> bool {
    let b = id.as_bytes();
    b.len() == 36
        && b.iter().enumerate().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => *c == b'-',
            _ => c.is_ascii_hexdigit(),
        })
}

/// uuidV7Millis.
pub fn uuid_v7_millis(id: &str) -> Option<i64> {
    if !is_thread_id(id) || id.as_bytes()[14] != b'7' {
        return None;
    }
    i64::from_str_radix(&format!("{}{}", &id[0..8], &id[9..13]), 16).ok()
}

/// days since 1970-01-01 → (y, m, d).
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}

fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = if m > 2 { m - 3 } else { m + 9 } as i64;
    let doy = (153 * mp + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// The local calendar date of `ms` (`new Date(ms).getFullYear()` and so on).
#[cfg(unix)]
pub fn local_date(ms: i64) -> (i64, u32, u32) {
    #[repr(C)]
    struct Tm {
        sec: i32,
        min: i32,
        hour: i32,
        mday: i32,
        mon: i32,
        year: i32,
        wday: i32,
        yday: i32,
        isdst: i32,
        gmtoff: i64,
        zone: *const u8,
    }
    extern "C" {
        fn localtime_r(t: *const i64, out: *mut Tm) -> *mut Tm;
    }
    let secs = ms.div_euclid(1000);
    // SAFETY: tm is a valid out buffer at least as large as struct tm here.
    let mut tm: Tm = unsafe { std::mem::zeroed() };
    let ok = unsafe { !localtime_r(&secs, &mut tm).is_null() };
    if !ok {
        return civil_from_days(secs.div_euclid(86_400));
    }
    (tm.year as i64 + 1900, tm.mon as u32 + 1, tm.mday as u32)
}

#[cfg(windows)]
pub fn local_date(ms: i64) -> (i64, u32, u32) {
    #[repr(C)]
    #[derive(Default)]
    struct SystemTime {
        year: u16,
        month: u16,
        dow: u16,
        day: u16,
        hour: u16,
        minute: u16,
        second: u16,
        millis: u16,
    }
    extern "system" {
        fn SystemTimeToTzSpecificLocalTime(tz: *const u8, utc: *const SystemTime, local: *mut SystemTime) -> i32;
    }
    let days = ms.div_euclid(86_400_000);
    let rem = ms.rem_euclid(86_400_000);
    let (y, m, d) = civil_from_days(days);
    let utc = SystemTime {
        year: y as u16,
        month: m as u16,
        dow: 0,
        day: d as u16,
        hour: (rem / 3_600_000) as u16,
        minute: (rem / 60_000 % 60) as u16,
        second: (rem / 1000 % 60) as u16,
        millis: (rem % 1000) as u16,
    };
    let mut local = SystemTime::default();
    // SAFETY: both are valid SYSTEMTIME buffers; a null zone is the current one.
    let ok = unsafe { SystemTimeToTzSpecificLocalTime(std::ptr::null(), &utc, &mut local) } != 0;
    if !ok {
        return (y, m, d);
    }
    (local.year as i64, local.month as u32, local.day as u32)
}

struct RolloutLookup {
    file: Option<String>,
    complete: bool,
}

fn lookup_rollout_file(id: &str, sessions_root: &str, any_revision: bool) -> RolloutLookup {
    let Some(created) = uuid_v7_millis(id) else {
        return RolloutLookup {
            file: None,
            complete: false,
        };
    };
    let suffix = format!("-{id}.jsonl");
    let revision = format!("-{id}_");
    let mut complete = true;
    let (y, m, d) = local_date(created);
    let base = days_from_civil(y, m, d);
    for offset in [0i64, -1, 1] {
        let (y, m, d) = civil_from_days(base + offset);
        let dir = paths::join(&[sessions_root, &y.to_string(), &format!("{m:02}"), &format!("{d:02}")]);
        let entries = match std::fs::read_dir(&dir) {
            Ok(e) => e,
            Err(e) => {
                if e.kind() != std::io::ErrorKind::NotFound {
                    complete = false;
                }
                continue;
            }
        };
        for (examined, entry) in entries.enumerate() {
            if examined >= MAX_ROLLOUT_DIR_ENTRIES {
                complete = false;
                break;
            }
            // An entry that cannot be read could be the rollout: the listing
            // is incomplete, as Node's readdirSync would have thrown.
            let Ok(entry) = entry else {
                complete = false;
                continue;
            };
            if !entry.file_type().is_ok_and(|t| t.is_file()) {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if !name.starts_with("rollout-") {
                continue;
            }
            if name.ends_with(&suffix) || (any_revision && name.contains(&revision) && name.ends_with(".jsonl")) {
                return RolloutLookup {
                    file: Some(paths::join(&[&dir, &name])),
                    complete: true,
                };
            }
        }
    }
    RolloutLookup { file: None, complete }
}

/// findRolloutFile.
pub fn find_rollout_file(id: &str, sessions_root: &str) -> Option<String> {
    lookup_rollout_file(id, sessions_root, false).file
}

/// codexRolloutMissing(id, env): `env` is read through `get`.
pub fn codex_rollout_missing(id: &str, get: &dyn Fn(&str) -> Option<JsStr>, sessions_root: &str) -> Option<bool> {
    if WSL_HAND_OVER_ENV.iter().any(|k| get(k).is_some_and(|v| !v.is_empty())) {
        return None;
    }
    let found = lookup_rollout_file(id, sessions_root, true);
    if found.file.is_some() {
        return Some(false);
    }
    found.complete.then_some(true)
}

fn read_first_line(file: &str) -> std::io::Result<Option<String>> {
    use std::io::{Read, Seek, SeekFrom};
    let mut f = std::fs::File::open(file)?;
    if !f.metadata()?.is_file() {
        return Ok(None);
    }
    let mut chunk = vec![0u8; 64 * 1024];
    let mut parts: Vec<u8> = Vec::new();
    let mut total: u64 = 0;
    while total < SESSION_META_MAX_BYTES {
        f.seek(SeekFrom::Start(total))?;
        let n = f.read(&mut chunk)?;
        if n == 0 {
            break;
        }
        if let Some(nl) = chunk[..n].iter().position(|b| *b == b'\n') {
            parts.extend_from_slice(&chunk[..nl]);
            return Ok(Some(String::from_utf8_lossy(&parts).into_owned()));
        }
        parts.extend_from_slice(&chunk[..n]);
        total += n as u64;
    }
    Ok((total < SESSION_META_MAX_BYTES).then(|| String::from_utf8_lossy(&parts).into_owned()))
}

#[derive(Debug, PartialEq)]
pub struct MetaClass {
    pub subagent: bool,
    pub root_id: Option<String>,
    pub parent_id: Option<String>,
}

fn valid_id(v: Option<&Json>) -> Option<String> {
    let s = js::lossy(v?.as_str()?);
    is_thread_id(&s).then_some(s)
}

fn is_object(v: Option<&Json>) -> bool {
    matches!(v, Some(Json::Obj(_) | Json::Arr(_)))
}

fn classify_meta_payload(meta: &Json) -> MetaClass {
    let source = meta.get("source");
    let raw = if is_object(source) {
        source.and_then(|s| s.get("subagent"))
    } else {
        None
    };
    if !js::truthy(raw) {
        return MetaClass {
            subagent: false,
            root_id: None,
            parent_id: None,
        };
    }
    let own = valid_id(meta.get("id"));
    let session = valid_id(meta.get("session_id"));
    let spawn = if is_object(raw) {
        raw.and_then(|r| r.get("thread_spawn"))
    } else {
        None
    };
    MetaClass {
        subagent: true,
        root_id: session.filter(|s| Some(s) != own.as_ref()),
        parent_id: if js::truthy(spawn) && is_object(spawn) {
            valid_id(spawn.and_then(|s| s.get("parent_thread_id")))
        } else {
            None
        },
    }
}

/// parseSessionMetaRecord: the record's own id and its classification.
pub fn parse_session_meta_record(line: &str) -> Option<(Option<String>, MetaClass)> {
    let record = js::parse(&js(line)).ok()?;
    if record.get("type").and_then(Json::as_str) != Some(&js("session_meta")) {
        return None;
    }
    let payload = record.get("payload");
    if !js::truthy(payload) || !is_object(payload) {
        return None;
    }
    let payload = payload?;
    let id = payload.get("id").and_then(Json::as_str).map(|s| js::lossy(s));
    Some((id, classify_meta_payload(payload)))
}

#[derive(Debug, Clone, PartialEq)]
pub struct Thread {
    pub subagent: bool,
    pub root_id: Option<String>,
    pub confirmed: bool,
}

/// inspectCodexThread.
pub fn inspect_codex_thread(id: &str, sessions_root: &str) -> Thread {
    let mut visited: Vec<String> = Vec::new();
    let mut current = id.to_string();
    let mut subagent = false;
    for _ in 0..MAX_PARENT_HOPS {
        if visited.contains(&current) {
            break;
        }
        visited.push(current.clone());
        let Some(file) = find_rollout_file(&current, sessions_root) else {
            break;
        };
        let record = match read_first_line(&file) {
            Ok(Some(line)) => parse_session_meta_record(&line),
            _ => None,
        };
        let Some((record_id, meta)) = record else { break };
        if record_id.as_deref() != Some(current.as_str()) {
            break;
        }
        if !meta.subagent {
            return Thread {
                subagent,
                root_id: Some(current),
                confirmed: true,
            };
        }
        subagent = true;
        if let Some(root) = meta.root_id {
            return Thread {
                subagent,
                root_id: Some(root),
                confirmed: true,
            };
        }
        let Some(parent) = meta.parent_id else {
            return Thread {
                subagent,
                root_id: None,
                confirmed: true,
            };
        };
        current = parent;
    }
    Thread {
        subagent,
        root_id: if subagent { None } else { Some(id.to_string()) },
        confirmed: subagent,
    }
}

// ----- TUI ownership ---------------------------------------------------------

fn digest(value: &str) -> String {
    crate::sha256::hex(value.as_bytes())
}

fn owner_dir() -> String {
    paths::join(&[&codex_home(), "wmux-thread-owners"])
}

/// paneKey: sha256 of JSON.stringify([suffix || '', ptyId]).
fn pane_key(suffix: Option<&[u16]>, pty_id: Option<&[u16]>) -> String {
    let mut s = String::from("[");
    js::quote(suffix.unwrap_or_default(), &mut s);
    s.push(',');
    match pty_id {
        Some(p) => js::quote(p, &mut s),
        None => s.push_str("null"),
    }
    s.push(']');
    digest(&s)
}

fn write_atomic(file: &str, body: &str) -> std::io::Result<()> {
    let tmp = format!("{file}.{}.{}.tmp", std::process::id(), crate::hook::random_uuid());
    let result = crate::fsx::write_file(&tmp, body.as_bytes(), 0o600).and_then(|_| std::fs::rename(&tmp, file));
    let _ = std::fs::remove_file(&tmp);
    result
}

/// invalidatePaneOwner(process.env): Err for anything but a missing file.
pub fn invalidate_pane_owner() -> std::io::Result<()> {
    let Some(pty) = env_nonempty("WMUX_PTY_ID") else {
        return Ok(());
    };
    let suffix = paths::env_js("WMUX_DATA_SUFFIX");
    let key = pane_key(suffix.as_deref().filter(|s| !s.is_empty()), Some(&pty));
    match std::fs::remove_file(paths::join(&[&owner_dir(), &format!("pane-{key}.json")])) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

/// recordThreadOwner(id, process.env).
pub fn record_thread_owner(id: &str) -> bool {
    if id.is_empty() || env_nonempty("WMUX_PTY_ID").is_none() {
        return false;
    }
    let run = || -> std::io::Result<()> {
        invalidate_pane_owner()?;
        let dir = owner_dir();
        let mut builder = std::fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.create(&dir)?;
        let identity: Vec<(&str, JsStr)> = OWNER_ENV_KEYS
            .iter()
            .map(|k| (*k, paths::env_js(k).unwrap_or_default()))
            .collect();
        let nonce = crate::hook::random_uuid();
        let mut owner = String::from("{\"version\":1,\"id\":");
        js::quote_str(id, &mut owner);
        owner.push_str(",\"env\":{");
        for (i, (k, v)) in identity.iter().enumerate() {
            if i > 0 {
                owner.push(',');
            }
            js::quote_str(k, &mut owner);
            owner.push(':');
            js::quote(v, &mut owner);
        }
        owner.push_str("},\"nonce\":");
        js::quote_str(&nonce, &mut owner);
        owner.push('}');
        write_atomic(&paths::join(&[&dir, &format!("thread-{}.json", digest(id))]), &owner)?;
        let get = |k: &str| {
            identity
                .iter()
                .find(|(n, _)| *n == k)
                .map(|(_, v)| v.clone())
                .unwrap_or_default()
        };
        let suffix = get("WMUX_DATA_SUFFIX");
        let key = pane_key(Some(&suffix), Some(&get("WMUX_PTY_ID")));
        let mut pane = String::from("{\"id\":");
        js::quote_str(id, &mut pane);
        pane.push_str(",\"nonce\":");
        js::quote_str(&nonce, &mut pane);
        pane.push('}');
        write_atomic(&paths::join(&[&dir, &format!("pane-{key}.json")]), &pane)
    };
    run().is_ok()
}

/// A recorded owner: its env, key by key.
pub struct Owner {
    pub env: Vec<(&'static str, JsStr)>,
}

fn read_json(file: &str) -> Option<Json> {
    let bytes = std::fs::read(file).ok()?;
    js::parse(&js(&String::from_utf8_lossy(&bytes))).ok()
}

/// readThreadOwner(id, process.env).
pub fn read_thread_owner(id: &str) -> Option<Owner> {
    if id.is_empty() {
        return None;
    }
    let dir = owner_dir();
    let owner = read_json(&paths::join(&[&dir, &format!("thread-{}.json", digest(id))]))?;
    let str_is = |v: Option<&Json>, want: &str| v.and_then(Json::as_str) == Some(&js(want));
    let non_empty = |v: Option<&Json>| v.and_then(Json::as_str).is_some_and(|s| !s.is_empty());
    if owner.get("version") != Some(&Json::Num(1.0)) || !str_is(owner.get("id"), id) || !non_empty(owner.get("nonce")) {
        return None;
    }
    let env = owner.get("env");
    if !js::truthy(env) || !non_empty(env.and_then(|e| e.get("WMUX_PTY_ID"))) {
        return None;
    }
    let mut values = Vec::new();
    for key in OWNER_ENV_KEYS {
        let v = env.and_then(|e| e.get(key)).and_then(Json::as_str)?;
        values.push((key, v.clone()));
    }
    let get = |k: &str| {
        values
            .iter()
            .find(|(n, _)| *n == k)
            .map(|(_, v)| v.clone())
            .unwrap_or_default()
    };
    let suffix = get("WMUX_DATA_SUFFIX");
    let key = pane_key(Some(&suffix), Some(&get("WMUX_PTY_ID")));
    let current = read_json(&paths::join(&[&dir, &format!("pane-{key}.json")]))?;
    let nonce = owner.get("nonce");
    if !str_is(current.get("id"), id) || current.get("nonce") != nonce {
        return None;
    }
    Some(Owner { env: values })
}

fn set_env(key: &str, value: &[u16]) {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStringExt;
        std::env::set_var(key, std::ffi::OsString::from_wide(value));
    }
    #[cfg(not(windows))]
    std::env::set_var(key, js::lossy(value));
}

/// applyThreadOwner(owner, process.env).
pub fn apply_thread_owner(owner: &Owner) {
    for (key, value) in &owner.env {
        std::env::remove_var(key);
        if !value.is_empty() {
            set_env(key, value);
        }
    }
    std::env::remove_var("WMUX_WSL_AGENT_PROC");
}

/// resolveThreadOwner: one bounded retry, 75 ms later.
pub fn resolve_thread_owner(id: Option<&str>) -> Option<Owner> {
    let id = id.unwrap_or_default();
    if let Some(owner) = read_thread_owner(id) {
        return Some(owner);
    }
    if id.is_empty() {
        return None;
    }
    std::thread::sleep(Duration::from_millis(75));
    read_thread_owner(id)
}

/// attributeThread(origin, thread, process.env).
pub fn attribute_thread(origin: Origin, thread: &Thread) -> bool {
    let root = thread.root_id.as_deref();
    if origin == Origin::Timeout {
        let Some(owner) = resolve_thread_owner(root) else {
            return env_nonempty("WMUX_PTY_ID").is_some();
        };
        apply_thread_owner(&owner);
        return true;
    }
    if origin != Origin::SharedServer && env_nonempty("WMUX_PTY_ID").is_some() {
        return true;
    }
    if matches!(origin, Origin::Process | Origin::Unknown) {
        return false;
    }
    let Some(owner) = resolve_thread_owner(root) else {
        return false;
    };
    if origin == Origin::Unclaimed && classify_notifier_origin(&read_ancestor_lookup().chain) != Origin::SharedServer {
        return false;
    }
    apply_thread_owner(&owner);
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn argv(s: &[&str]) -> Vec<String> {
        s.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn tokenizes_like_command_line_to_argv() {
        assert_eq!(
            tokenize_command_line(r#""C:\Program Files\codex.exe" app-server --listen ws://x"#),
            argv(&[r"C:\Program Files\codex.exe", "app-server", "--listen", "ws://x"])
        );
        assert_eq!(
            tokenize_command_line(r#"a\\\"b "c""d" e\\"#),
            argv(&[r#"a\"b"#, r#"c"d"#, r"e\\"])
        );
        assert_eq!(tokenize_command_line("  "), Vec::<String>::new());
        assert_eq!(tokenize_command_line(r#""""#), argv(&[""]));
    }

    #[test]
    fn classifies_origins() {
        let node = argv(&["node", "/h/.wmux/hooks/wmux-codex-hooks-bridge.mjs"]);
        let native = argv(&[
            "/h/.wmux/hooks/wmux-native",
            "/h/.wmux/hooks/WMUX-CODEX-NOTIFY.mjs",
            "{}",
        ]);
        let codex = argv(&["/usr/local/bin/codex-x86_64-apple-darwin"]);
        let server = argv(&["codex", "-c", "x=1", "app-server", "--listen", "ws://127.0.0.1:1"]);
        let stdio = argv(&["codex", "app-server", "--listen", "stdio://"]);
        assert_eq!(
            classify_notifier_origin(&[node.clone(), codex.clone()]),
            Origin::Process
        );
        assert_eq!(classify_notifier_origin(&[native, server]), Origin::SharedServer);
        assert_eq!(classify_notifier_origin(&[node.clone(), stdio]), Origin::Process);
        assert_eq!(
            classify_notifier_origin(&[node.clone(), argv(&["bash"])]),
            Origin::Unknown
        );
        assert_eq!(classify_notifier_origin(std::slice::from_ref(&node)), Origin::Unknown);
        assert_eq!(classify_notifier_origin(&[vec![]]), Origin::Unknown);
        assert_eq!(
            classify_notifier_origin(&[argv(&["codex", "--managed-daemon", "x", "app-server"])]),
            Origin::SharedServer
        );
        assert_eq!(
            classify_notifier_origin(&[argv(&["codex", "app-server", "--listen"])]),
            Origin::Process
        );
        assert_eq!(
            classify_notifier_origin(&[argv(&["codex", "-i", "a.png", "app-server", "--managed-daemonx"])]),
            Origin::Process
        );
        assert!(is_codex_executable("Codex.EXE"));
        assert!(!is_codex_executable("codex-"));
        assert!(!is_codex_executable("codexx"));
    }

    #[test]
    fn parses_process_entries() {
        assert_eq!(
            parse_proc_entry("node\0/a b/x.mjs\0", "12 (node (x) y) S 34 1 1"),
            (argv(&["node", "/a b/x.mjs"]), 34)
        );
        assert_eq!(
            parse_ps_entry("  501 /usr/bin/node  /a b/x.mjs \n"),
            Some((argv(&["/usr/bin/node", "/a", "b/x.mjs"]), 501))
        );
        assert_eq!(parse_ps_entry("x 1"), None);
        assert_eq!(parse_handed_argv("codex\x1fexec\x1f"), argv(&["codex", "exec"]));
    }

    /// walk_origin_chain over a fixed table: pid → (ppid, command line);
    /// `expire_after` deadline checks pass before the deadline counts as gone.
    /// Every line is emitted, in order, as soon as it is read: before the
    /// next ancestor is read.
    fn walk(
        table: &[(u32, u32, Option<&str>)],
        start: u32,
        expire_after: Option<usize>,
    ) -> (Vec<String>, bool, Vec<u32>) {
        // Reads as Ok(pid), emits as Err(line), in the order they happened.
        let events = std::cell::RefCell::new(Vec::<Result<u32, String>>::new());
        let mut asked = 0;
        let (lines, timed_out) = walk_origin_chain(
            start,
            |pid| {
                events.borrow_mut().push(Ok(pid));
                table
                    .iter()
                    .find(|(p, _, _)| *p == pid)
                    .map(|(_, ppid, line)| (*ppid, line.map(String::from)))
            },
            || {
                asked += 1;
                expire_after.is_some_and(|n| asked > n)
            },
            |line| events.borrow_mut().push(Err(line.to_string())),
        );
        let events = events.into_inner();
        let mut reads = Vec::new();
        let mut emitted = Vec::new();
        for (i, event) in events.iter().enumerate() {
            match event {
                Ok(pid) => reads.push(*pid),
                Err(line) => {
                    assert!(matches!(events.get(i.wrapping_sub(1)), Some(Ok(_))), "{events:?}");
                    emitted.push(line.clone());
                }
            }
        }
        assert_eq!(emitted, lines);
        (lines, timed_out, reads)
    }

    #[test]
    fn origin_walk_ended_by_a_read_that_outlasts_the_deadline_is_timed_out() {
        // Two deadline checks pass (before each hop); the one after the second
        // read finds the deadline gone.
        let unreadable = [
            (10, 20, Some("node wmux-codex-notify.mjs")),
            (20, 30, None),
            (30, 0, Some("codex")),
        ];
        assert_eq!(
            walk(&unreadable, 10, Some(2)),
            (argv(&["node wmux-codex-notify.mjs"]), true, vec![10, 20])
        );
        // A process gone by then ends it the same way.
        let gone = [(10, 20, Some("node wmux-codex-notify.mjs"))];
        assert_eq!(
            walk(&gone, 10, Some(2)),
            (argv(&["node wmux-codex-notify.mjs"]), true, vec![10, 20])
        );
        // A decisive line read late still counts, and the walk is complete.
        let decisive = [(10, 20, Some("node wmux-codex-notify.mjs")), (20, 0, Some("codex"))];
        assert_eq!(
            walk(&decisive, 10, Some(2)),
            (argv(&["node wmux-codex-notify.mjs", "codex"]), false, vec![10, 20])
        );
    }

    #[test]
    fn origin_walk_stops_at_the_first_ancestor_that_is_not_a_wrapper() {
        let table = [
            (100, 90, Some(r#"node "C:\h\wmux-codex-notify.mjs" {}"#)),
            (90, 80, Some(r#""C:\codex.exe" app-server"#)),
            (80, 70, Some("explorer.exe")),
        ];
        let (lines, timed_out, reads) = walk(&table, 100, None);
        assert_eq!(
            lines,
            [
                r#"node "C:\h\wmux-codex-notify.mjs" {}"#,
                r#""C:\codex.exe" app-server"#
            ]
        );
        assert!(!timed_out);
        assert_eq!(reads, [100, 90]);
        // The first ancestor alone when it is no wrapper.
        assert_eq!(walk(&table, 90, None).0, [r#""C:\codex.exe" app-server"#]);
    }

    #[test]
    fn origin_walk_continues_through_wrappers_case_insensitively() {
        let table = [
            (100, 90, Some("node C:\\h\\WMUX-CODEX-HOOKS-BRIDGE.MJS")),
            (
                90,
                80,
                Some("volta-shim node C:\\h\\wmux-codex-hooks-bridge.mjs\r\nSessionStart"),
            ),
            (80, 70, Some("codex")),
        ];
        let (lines, _, _) = walk(&table, 100, None);
        assert_eq!(
            lines,
            [
                "node C:\\h\\WMUX-CODEX-HOOKS-BRIDGE.MJS",
                "volta-shim node C:\\h\\wmux-codex-hooks-bridge.mjs  SessionStart",
                "codex"
            ]
        );
    }

    #[test]
    fn origin_walk_bounds() {
        // At most MAX_ORIGIN_HOPS ancestors, all wrappers.
        let table: Vec<(u32, u32, Option<&str>)> = (1..=10)
            .map(|p| (p * 10, p * 10 + 10, Some("node wmux-codex-notify.mjs")))
            .collect();
        let (lines, timed_out, reads) = walk(&table, 10, None);
        assert_eq!(lines.len(), MAX_ORIGIN_HOPS);
        assert_eq!(reads, [10, 20, 30, 40]);
        assert!(!timed_out);
        // Pid 0 is never read, as a start or as a parent.
        assert_eq!(walk(&table, 0, None), (vec![], false, vec![]));
        let to_zero = [(10, 0, Some("node wmux-codex-notify.mjs"))];
        assert_eq!(walk(&to_zero, 10, None).2, [10]);
        // A process that is gone ends the walk with what was read.
        let gone = [(10, 20, Some("node wmux-codex-notify.mjs"))];
        assert_eq!(
            walk(&gone, 10, None),
            (argv(&["node wmux-codex-notify.mjs"]), false, vec![10, 20])
        );
        assert_eq!(walk(&gone, 99, None), (vec![], false, vec![99]));
        // One that cannot be opened or read ends it the same way.
        let unreadable = [
            (10, 20, Some("node wmux-codex-notify.mjs")),
            (20, 30, None),
            (30, 0, Some("codex")),
        ];
        assert_eq!(
            walk(&unreadable, 10, None),
            (argv(&["node wmux-codex-notify.mjs"]), false, vec![10, 20])
        );
        // The deadline is checked before every hop.
        assert_eq!(walk(&table, 10, Some(0)), (vec![], true, vec![]));
        let (lines, timed_out, reads) = walk(&table, 10, Some(2));
        assert_eq!((lines.len(), timed_out, reads), (2, true, vec![10, 20]));
    }

    #[cfg(windows)]
    #[test]
    fn native_origin_walk_reads_this_process() {
        #[link(name = "kernel32")]
        extern "system" {
            fn GetCommandLineW() -> *const u16;
        }
        // SAFETY: GetCommandLineW returns this process's NUL-terminated command line.
        let own = unsafe {
            let p = GetCommandLineW();
            let mut n = 0;
            while *p.add(n) != 0 {
                n += 1;
            }
            String::from_utf16_lossy(std::slice::from_raw_parts(p, n))
        };
        let deadline = Instant::now() + Duration::from_secs(30);
        let Ok(chain) = ancestor_chain_windows(Some(std::process::id()), deadline) else {
            panic!("the native walk failed");
        };
        assert!(!chain.is_empty());
        assert_eq!(chain[0], tokenize_command_line(&own.replace(['\r', '\n'], " ")));
    }

    #[cfg(windows)]
    #[test]
    fn native_origin_walk_of_a_missing_pid_is_empty() {
        // Windows pids are multiples of 4, so this one never exists.
        let deadline = Instant::now() + Duration::from_secs(30);
        let Ok(chain) = ancestor_chain_windows(Some(0xFFFF_FFF1), deadline) else {
            panic!("the native walk failed");
        };
        assert!(chain.is_empty());
    }

    #[test]
    fn v7_ids_and_dates() {
        assert_eq!(
            uuid_v7_millis("0190b1c2-3d4e-7f00-8000-000000000000"),
            Some(0x0190_b1c2_3d4e)
        );
        assert_eq!(uuid_v7_millis("0190b1c2-3d4e-4f00-8000-000000000000"), None);
        assert_eq!(uuid_v7_millis("nope"), None);
        for days in [-1i64, 0, 59, 11_016, 20_000] {
            let (y, m, d) = civil_from_days(days);
            assert_eq!(days_from_civil(y, m, d), days);
        }
    }

    #[test]
    fn session_meta_records() {
        let top = r#"{"type":"session_meta","payload":{"id":"0190b1c2-3d4e-7f00-8000-000000000000","source":"cli"}}"#;
        let (id, meta) = parse_session_meta_record(top).unwrap();
        assert_eq!(id.as_deref(), Some("0190b1c2-3d4e-7f00-8000-000000000000"));
        assert!(!meta.subagent);
        let sub = r#"{"type":"session_meta","payload":{"id":"0190b1c2-3d4e-7f00-8000-000000000001","session_id":"0190b1c2-3d4e-7f00-8000-000000000000","source":{"subagent":{"thread_spawn":{"parent_thread_id":"0190b1c2-3d4e-7f00-8000-000000000002"}}}}}"#;
        let (_, meta) = parse_session_meta_record(sub).unwrap();
        assert_eq!(
            meta,
            MetaClass {
                subagent: true,
                root_id: Some("0190b1c2-3d4e-7f00-8000-000000000000".into()),
                parent_id: Some("0190b1c2-3d4e-7f00-8000-000000000002".into()),
            }
        );
        let falsy = r#"{"type":"session_meta","payload":{"source":{"subagent":false}}}"#;
        assert!(!parse_session_meta_record(falsy).unwrap().1.subagent);
        assert!(parse_session_meta_record(r#"{"type":"other","payload":{}}"#).is_none());
        assert!(parse_session_meta_record("not json").is_none());
    }
}
