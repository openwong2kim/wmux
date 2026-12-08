//! The Codex bridges, natively:
//!   `wmux-native <…/wmux-codex-hooks-bridge.mjs>`        (stdin: the hook event)
//!   `wmux-native <…/wmux-codex-notify.mjs> <payload>`    (Codex's `notify`)
//! The argv is the Node form's with the binary in front, so the entry still
//! names the bridge: an older wmux recognises it as its own, and the origin
//! walk skips this process as a wrapper of the bridge, as it does `node`.
//!
//! Same contract, rule for rule, as integrations/codex/bin/: the same
//! envelope byte for byte, the same target walk (each bridge has its own), the
//! same resume spool and thread-owner records, the same log lines plus
//! `"runtime":"native"`, except the text of an `error` value (an OS error
//! message where Node prints its errno code and path). Never writes stdout;
//! always exits 0.
//!
//! Before stdin is touched, the run is handed to `node <bridge> …` when
//!   1. the kill switch is on: WMUX_HOOK_RUNTIME=node, or a `native-disabled`
//!      file beside the binary;
//!   2. the bridge named in argv, or the wmux-codex-thread.mjs beside it, is
//!      not the one this port was made from (codex.ported-from.sha256, CRLF
//!      read as LF): a newer wmux shipped a newer bridge, and this binary has
//!      not caught up. Logged `impl-fallback`, reason `bridge-sha-mismatch`.
//!
//! No bridge file at the named path: the run stays native. No node: logged
//! `impl-fallback`, reason `node-missing`, and the run stays native.

use crate::codex_thread::{self as thread, Origin, Thread};
use crate::hook;
use crate::js::{self, js, JsStr, Json};
use crate::paths;
use crate::rpc::{self, Target, WalkPolicy, HOOK_TIMEOUT};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const HOOKS_BRIDGE_BASENAME: &str = "wmux-codex-hooks-bridge.mjs";
pub const NOTIFY_BASENAME: &str = "wmux-codex-notify.mjs";
const THREAD_BASENAME: &str = "wmux-codex-thread.mjs";
const PORTED_FROM: &str = include_str!("../codex.ported-from.sha256");
const KILL_SWITCH_FILE: &str = "native-disabled";
const WMUX_CLIENT_NAME: &str = "wmux-hook-bridge";
const AGENT_TURN_COMPLETE: &str = "agent-turn-complete";
const ROLLOUT_RECHECK_MS: [u64; 3] = [250, 500, 750];
const WSL_AGENT_PROC_MAX: usize = 8192;

/// notify's walk: one shared deadline, and a written-but-unanswered request
/// is never re-sent (shouldTryNextTarget in wmux-codex-notify.mjs).
const NOTIFY_POLICY: WalkPolicy = WalkPolicy {
    budget: HOOK_TIMEOUT,
    slice_per_target: false,
    resend_after_write: &[],
};

/// Which bridge this run stands in for.
#[derive(Clone, Copy)]
pub enum Bridge {
    Hooks,
    Notify,
}

impl Bridge {
    fn log_file(self) -> &'static str {
        match self {
            Bridge::Hooks => "codex-hooks.log",
            Bridge::Notify => "codex-notify.log",
        }
    }
    fn version(self) -> &'static str {
        match self {
            Bridge::Hooks => "0.3.0",
            Bridge::Notify => "0.9.0",
        }
    }
    fn basename(self) -> &'static str {
        match self {
            Bridge::Hooks => HOOKS_BRIDGE_BASENAME,
            Bridge::Notify => NOTIFY_BASENAME,
        }
    }
}

// ----- Log ---------------------------------------------------------------------

pub enum V {
    Str(JsStr),
    Num(f64),
    Bool(bool),
    Json(Json),
    Strs(Vec<String>),
}

fn s(v: &str) -> Option<V> {
    Some(V::Str(js(v)))
}

/// logEvent: `{ts, bridge, pid, outcome, ...extra}` plus `runtime`.
fn log_event(bridge: Bridge, outcome: &str, extra: Vec<(&str, Option<V>)>) {
    let mut line = String::from("{\"ts\":");
    js::quote_str(&hook::iso_time(hook::now_ms()), &mut line);
    line.push_str(",\"bridge\":");
    js::quote_str(bridge.version(), &mut line);
    line.push_str(&format!(",\"pid\":{},\"outcome\":", std::process::id()));
    js::quote_str(outcome, &mut line);
    line.push_str(",\"runtime\":\"native\"");
    for (key, value) in extra {
        let Some(value) = value else { continue };
        line.push(',');
        js::quote_str(key, &mut line);
        line.push(':');
        match value {
            V::Str(v) => js::quote(&v, &mut line),
            V::Num(n) => line.push_str(&js::number(n)),
            V::Bool(b) => line.push_str(if b { "true" } else { "false" }),
            V::Json(v) => js::stringify(&v, &mut line),
            V::Strs(list) => {
                line.push('[');
                for (i, s) in list.iter().enumerate() {
                    if i > 0 {
                        line.push(',');
                    }
                    js::quote_str(s, &mut line);
                }
                line.push(']');
            }
        }
    }
    line.push_str("}\n");
    let dir = paths::wmux_home_dir();
    crate::fsx::ensure_dir(&dir, 0o700);
    let _ = crate::fsx::append(&paths::join(&[&dir, bridge.log_file()]), line.as_bytes());
}

// ----- Envelope ------------------------------------------------------------------

/// What the envelope reads from the process, after attribution.
pub struct Context {
    pub pty_id: Option<JsStr>,
    pub workspace_id: Option<JsStr>,
    pub surface_id: Option<JsStr>,
    pub wsl_agent_proc: Option<JsStr>,
    /// None when the process cwd is unreadable.
    pub cwd: Option<JsStr>,
    pub now_ms: u64,
}

impl Context {
    fn current() -> Context {
        Context {
            pty_id: thread::env_nonempty("WMUX_PTY_ID"),
            workspace_id: thread::env_nonempty("WMUX_WORKSPACE_ID"),
            surface_id: thread::env_nonempty("WMUX_SURFACE_ID"),
            wsl_agent_proc: thread::env_nonempty("WMUX_WSL_AGENT_PROC"),
            cwd: std::env::current_dir().ok().map(|c| paths::os_to_js(c.as_os_str())),
            now_ms: hook::now_ms(),
        }
    }
}

pub struct Envelope {
    pub kind: &'static str,
    pub session_id: Option<JsStr>,
    pub pty_id: Option<JsStr>,
    pub cwd: JsStr,
    pub transcript_path: Option<JsStr>,
    pub ts: u64,
    pub json: String,
}

fn non_empty(v: Option<&Json>) -> Option<&JsStr> {
    v.and_then(Json::as_str).filter(|s| !s.is_empty())
}

fn hook_kind(event: &[u16]) -> Option<&'static str> {
    [
        ("SessionStart", "agent.session_start"),
        ("UserPromptSubmit", "agent.user_prompt_submit"),
        ("Stop", "agent.stop"),
        ("PermissionRequest", "agent.awaiting_input"),
    ]
    .iter()
    .find(|(e, _)| js(e) == event)
    .map(|(_, k)| *k)
}

fn field(o: &mut String, key: &str, v: &[u16]) {
    o.push(',');
    js::quote_str(key, o);
    o.push(':');
    js::quote(v, o);
}

/// `{...}` of optional string and bool entries, in order.
fn payload_obj(entries: &[(&str, Option<Json>)]) -> String {
    let mut o = String::from("{");
    let mut first = true;
    for (key, value) in entries {
        let Some(value) = value else { continue };
        if !first {
            o.push(',');
        }
        first = false;
        js::quote_str(key, &mut o);
        o.push(':');
        js::stringify(value, &mut o);
    }
    o.push('}');
    o
}

/// buildCodexHookEnvelope. None when the event is not mapped, the pane is not
/// named, or a sub-agent's event is not a Stop or SessionStart.
pub fn build_hook_envelope(payload: Option<&Json>, thread: &Thread, ctx: &Context) -> Option<Envelope> {
    let payload @ Json::Obj(_) = payload? else { return None };
    let event = non_empty(payload.get("hook_event_name"))?;
    let mut kind = hook_kind(event)?;
    let pty_id = ctx.pty_id.clone()?;
    let session_id = non_empty(payload.get("session_id")).cloned();
    let turn_id = non_empty(payload.get("turn_id")).cloned();
    let is = |name: &str| *event == js(name);
    if thread.subagent {
        if !is("Stop") && !is("SessionStart") {
            return None;
        }
        kind = "agent.subagent_stop";
    }
    let can_bind = is("Stop") && thread.confirmed && !thread.subagent;
    let transcript_path = if can_bind {
        non_empty(payload.get("transcript_path")).cloned()
    } else {
        None
    };
    let source = if kind == "agent.session_start" {
        non_empty(payload.get("source")).cloned()
    } else {
        None
    };
    let cwd = non_empty(payload.get("cwd"))
        .cloned()
        .or_else(|| ctx.cwd.clone())
        .expect("process.cwd() failed");
    let agent_session_id = session_id.filter(|_| can_bind);

    let mut o = String::from("{\"kind\":");
    js::quote_str(kind, &mut o);
    o.push_str(",\"agent\":\"codex\"");
    if let Some(id) = &agent_session_id {
        field(&mut o, "agentSessionId", id);
    }
    field(&mut o, "ptyId", &pty_id);
    if let Some(v) = &ctx.workspace_id {
        field(&mut o, "workspaceId", v);
    }
    if let Some(v) = &ctx.surface_id {
        field(&mut o, "surfaceId", v);
    }
    field(&mut o, "cwd", &cwd);
    o.push_str(",\"payload\":");
    o.push_str(&payload_obj(&[
        ("turn_id", turn_id.map(Json::Str)),
        ("transcript_path", transcript_path.clone().map(Json::Str)),
        ("source", source.map(Json::Str)),
    ]));
    o.push_str(&format!(",\"ts\":{}}}", ctx.now_ms));
    Some(Envelope {
        kind,
        session_id: agent_session_id,
        pty_id: Some(pty_id),
        cwd,
        transcript_path,
        ts: ctx.now_ms,
        json: o,
    })
}

/// The notify bridge's envelope (built inline in its main()).
pub struct NotifyFields {
    pub session_id: JsStr,
    pub turn_id: Option<JsStr>,
    pub cwd: JsStr,
    pub transcript_path: Option<JsStr>,
    pub subagent: bool,
    pub rollout_missing: Option<bool>,
    pub shared_server: bool,
}

pub fn build_notify_envelope(f: &NotifyFields, ctx: &Context) -> Envelope {
    let kind = if f.subagent {
        "agent.subagent_stop"
    } else {
        "agent.stop"
    };
    let transcript_path = if f.subagent { None } else { f.transcript_path.clone() };
    let wsl = if f.shared_server {
        None
    } else {
        ctx.wsl_agent_proc.clone().filter(|v| v.len() <= WSL_AGENT_PROC_MAX)
    };
    let mut o = String::from("{\"kind\":");
    js::quote_str(kind, &mut o);
    o.push_str(",\"agent\":\"codex\"");
    if !f.subagent {
        field(&mut o, "agentSessionId", &f.session_id);
    }
    if let Some(v) = &ctx.workspace_id {
        field(&mut o, "workspaceId", v);
    }
    if let Some(v) = &ctx.surface_id {
        field(&mut o, "surfaceId", v);
    }
    if let Some(v) = &ctx.pty_id {
        field(&mut o, "ptyId", v);
    }
    if let Some(v) = &wsl {
        field(&mut o, "wslAgentProcess", v);
    }
    field(&mut o, "cwd", &f.cwd);
    o.push_str(",\"payload\":");
    o.push_str(&payload_obj(&[
        ("turn-id", f.turn_id.clone().map(Json::Str)),
        ("transcript_path", transcript_path.clone().map(Json::Str)),
        ("rolloutMissing", f.rollout_missing.map(Json::Bool)),
    ]));
    o.push_str(&format!(",\"ts\":{}}}", ctx.now_ms));
    Envelope {
        kind,
        session_id: (!f.subagent).then(|| f.session_id.clone()),
        pty_id: ctx.pty_id.clone(),
        cwd: f.cwd.clone(),
        transcript_path,
        ts: ctx.now_ms,
        json: o,
    }
}

// ----- Resume spool ------------------------------------------------------------

/// `String(ptyId).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80)`.
fn spool_key(pty_id: &[u16]) -> String {
    pty_id
        .iter()
        .take(80)
        .map(|&c| {
            let ok = c < 0x80 && ((c as u8).is_ascii_alphanumeric() || c == b'_' as u16 || c == b'-' as u16);
            if ok {
                c as u8 as char
            } else {
                '_'
            }
        })
        .collect()
}

/// spoolResumeBinding: the daemon drains it on its next boot.
fn spool_resume_binding(
    bridge: Bridge,
    pty_id: &[u16],
    session_id: &[u16],
    cwd: &[u16],
    transcript: Option<&JsStr>,
    ts: u64,
) {
    if pty_id.is_empty() || session_id.is_empty() {
        return;
    }
    let safe = spool_key(pty_id);
    let mut record = String::from("{\"ptyId\":");
    js::quote(pty_id, &mut record);
    record.push_str(",\"agent\":\"codex\"");
    field(&mut record, "sessionId", session_id);
    field(&mut record, "cwd", cwd);
    if let Some(t) = transcript {
        field(&mut record, "transcriptPath", t);
    }
    record.push_str(&format!(",\"ts\":{ts}}}"));
    let run = || -> std::io::Result<bool> {
        let dir = paths::join(&[&paths::wmux_home_dir(), "resume-spool"]);
        crate::fsx::ensure_dir(&dir, 0o700);
        let file = paths::join(&[&dir, &format!("{safe}.json")]);
        let tmp = paths::join(&[
            &dir,
            &format!("{safe}.{}.{}.json.tmp", std::process::id(), hook::random_uuid()),
        ]);
        crate::fsx::write_file(&tmp, record.as_bytes(), 0o600)?;
        if Path::new(&file).exists() {
            let newer = std::fs::read(&file)
                .ok()
                .and_then(|b| js::parse(&js(&String::from_utf8_lossy(&b))).ok())
                .and_then(|e| match e.get("ts") {
                    Some(Json::Num(n)) => Some(*n > ts as f64),
                    _ => None,
                })
                .unwrap_or(false);
            if newer {
                let _ = std::fs::remove_file(&tmp);
                return Ok(false);
            }
        }
        std::fs::rename(&tmp, &file)?;
        Ok(true)
    };
    match run() {
        Ok(true) => log_event(
            bridge,
            "resume-spooled",
            vec![
                ("ptyId", Some(V::Str(pty_id.to_vec()))),
                ("sessionId", Some(V::Str(session_id.to_vec()))),
            ],
        ),
        Ok(false) => {}
        Err(e) => log_event(
            bridge,
            "resume-spool-error",
            vec![("error", Some(V::Str(js(&format!("Error: {e}")))))],
        ),
    }
}

// ----- RPC ---------------------------------------------------------------------

fn send(targets: &[Target], prefix: &str, envelope: &Envelope, policy: &WalkPolicy) -> (Json, Option<&'static str>) {
    let request_id = format!("{prefix}-{}", hook::random_uuid());
    let build_line = |t: &Target| {
        let mut line = String::from("{\"id\":");
        js::quote_str(&request_id, &mut line);
        line.push_str(",\"method\":");
        js::quote_str(t.method, &mut line);
        line.push_str(&format!(",\"params\":{},\"token\":", envelope.json));
        js::quote_str(&t.token, &mut line);
        line.push_str(",\"clientName\":");
        js::quote_str(WMUX_CLIENT_NAME, &mut line);
        line.push_str("}\n");
        line
    };
    let (result, target) = rpc::send_to_targets(targets, build_line, &js(&request_id), envelope.kind, policy);
    (result, target.map(|t| t.name))
}

fn reply_field(v: Option<&Json>) -> Option<V> {
    v.map(|v| {
        assert!(!v.deeper_than(1000), "RangeError: Maximum call stack size exceeded");
        V::Json(v.clone())
    })
}

fn rpc_outcome(result: &Json) -> (bool, bool) {
    let outer = result.get("ok") == Some(&Json::Bool(true));
    let inner = outer && result.get("result").and_then(|r| r.get("ok")) == Some(&Json::Bool(true));
    (outer, inner)
}

fn token_paths() -> Option<V> {
    Some(V::Strs(vec![paths::daemon_auth_token_path(), paths::auth_token_path()]))
}

// ----- Hooks bridge main ---------------------------------------------------------

fn log_lookup_timeout(bridge: Bridge, event: Option<&JsStr>, lookup: Option<&thread::Lookup>) {
    let Some(l) = lookup.filter(|l| l.stop == thread::Stop::Timeout) else {
        return;
    };
    log_event(
        bridge,
        "origin-lookup-timeout",
        vec![
            ("event", event.map(|e| V::Str(e.clone()))),
            ("elapsedMs", Some(V::Num(l.elapsed_ms as f64))),
            ("budgetMs", Some(V::Num(l.budget_ms as f64))),
        ],
    );
}

fn run_hooks() {
    let bridge = Bridge::Hooks;
    let Ok(payload) = hook::read_stdin() else {
        log_event(bridge, "malformed-stdin", vec![]);
        return;
    };
    let payload = payload.as_ref();
    let Some(event) = non_empty(payload.and_then(|p| p.get("hook_event_name"))).cloned() else {
        return;
    };
    if hook_kind(&event).is_none() {
        return;
    }
    let claimed = non_empty(payload.and_then(|p| p.get("session_id"))).map(|s| js::lossy(s));
    let thread = match &claimed {
        Some(id) => thread::inspect_codex_thread(id, &thread::codex_sessions_root()),
        None => Thread {
            subagent: false,
            root_id: None,
            confirmed: false,
        },
    };
    let (origin, lookup) = thread::notifier_origin_lookup();
    log_lookup_timeout(bridge, Some(&event), lookup.as_ref());
    if origin == Origin::Process && event == js("SessionStart") && !thread.subagent {
        // Unguarded in Node: anything but ENOENT ends in `uncaught`.
        if let Err(e) = thread::invalidate_pane_owner() {
            panic!("Error: {e}");
        }
        if thread.confirmed {
            thread::record_thread_owner(claimed.as_deref().unwrap_or_default());
        }
    }
    if !thread::attribute_thread(origin, &thread) {
        return;
    }
    let ctx = Context::current();
    let Some(envelope) = build_hook_envelope(payload, &thread, &ctx) else {
        let shown = event[..event.len().min(64)].to_vec();
        log_event(bridge, "no-pty-id", vec![("event", Some(V::Str(shown)))]);
        return;
    };
    let spool = |e: &Envelope| {
        if let (Some(sid), Some(pty)) = (&e.session_id, &e.pty_id) {
            if e.kind == "agent.stop" {
                spool_resume_binding(bridge, pty, sid, &e.cwd, e.transcript_path.as_ref(), e.ts);
            }
        }
    };
    let targets = hook::resolve_targets();
    if targets.is_empty() {
        log_event(bridge, "no-auth-token", vec![("paths", token_paths())]);
        spool(&envelope);
        return;
    }
    let (result, target) = send(&targets, "codex-hook", &envelope, &rpc::SHARED_POLICY);
    let (outer, inner) = rpc_outcome(&result);
    let target = target.map(|t| V::Str(js(t)));
    if inner {
        log_event(bridge, "ok", vec![("kind", s(envelope.kind)), ("target", target)]);
        return;
    }
    log_event(
        bridge,
        if outer { "rpc-rejected" } else { "rpc-failed" },
        vec![
            ("kind", s(envelope.kind)),
            ("target", target),
            (
                "reason",
                reply_field(result.get("result").and_then(|r| r.get("reason"))),
            ),
            ("error", reply_field(result.get("error"))),
            ("detail", reply_field(result.get("detail"))),
        ],
    );
    spool(&envelope);
}

// ----- Notify bridge main --------------------------------------------------------

fn run_notify(args: &[OsString]) {
    let bridge = Bridge::Notify;
    // Node's argv is [node, <bridge>, ...args]: the payload is the last one.
    let argc = args.len() + 2;
    let raw = args.last().map(|a| paths::os_to_js(a)).filter(|r| !r.is_empty());
    let Some(raw) = raw else {
        log_event(bridge, "no-payload", vec![("argc", Some(V::Num(argc as f64)))]);
        return;
    };
    let Ok(payload) = js::parse(&raw) else {
        log_event(bridge, "malformed-payload", vec![]);
        return;
    };
    if !matches!(payload, Json::Obj(_)) {
        log_event(bridge, "non-object-payload", vec![]);
        return;
    }
    let official = payload.get("type").is_some();
    if official && payload.get("type") != Some(&Json::Str(js(AGENT_TURN_COMPLETE))) {
        log_event(bridge, "ignored-event-type", vec![("format", s("official"))]);
        return;
    }
    let Some(session_id) = non_empty(payload.get("thread-id"))
        .or_else(|| non_empty(payload.get("session_id")))
        .cloned()
    else {
        log_event(
            bridge,
            "no-session-id",
            vec![("format", s(if official { "official" } else { "legacy" }))],
        );
        return;
    };
    let session = js::lossy(&session_id);
    let turn_id = non_empty(payload.get("turn-id")).cloned();
    let cwd = non_empty(payload.get("cwd"))
        .cloned()
        .or_else(|| std::env::current_dir().ok().map(|c| paths::os_to_js(c.as_os_str())))
        .expect("process.cwd() failed");
    let transcript_claimed = non_empty(payload.get("transcript_path")).cloned();

    let (origin, lookup) = thread::notifier_origin_lookup();
    if let Some(l) = lookup.as_ref().filter(|l| l.stop == thread::Stop::Timeout) {
        log_event(
            bridge,
            "origin-lookup-timeout",
            vec![
                ("elapsedMs", Some(V::Num(l.elapsed_ms as f64))),
                ("budgetMs", Some(V::Num(l.budget_ms as f64))),
            ],
        );
    }
    let sessions_root = thread::codex_sessions_root();
    let classify = || thread::inspect_codex_thread(&session, &sessions_root);
    let mut th = classify();
    // The verdict reads the env Codex spawned this with; attribution may
    // replace the routing env (and drops the WSL launcher's marker).
    let spawn_env: Vec<(&str, Option<JsStr>)> = thread::WSL_HAND_OVER_ENV
        .iter()
        .map(|k| (*k, paths::env_js(k)))
        .collect();
    let spawn_get = |k: &str| spawn_env.iter().find(|(n, _)| *n == k).and_then(|(_, v)| v.clone());
    if !thread::attribute_thread(origin, &th) {
        return;
    }
    let mut rollout_missing = None;
    if !th.subagent && transcript_claimed.is_none() {
        rollout_missing = if th.confirmed {
            Some(false)
        } else {
            thread::codex_rollout_missing(&session, &spawn_get, &sessions_root)
        };
        for wait in ROLLOUT_RECHECK_MS {
            if rollout_missing != Some(true) {
                break;
            }
            std::thread::sleep(Duration::from_millis(wait));
            rollout_missing = thread::codex_rollout_missing(&session, &spawn_get, &sessions_root);
        }
        if rollout_missing == Some(false) && !th.confirmed {
            th = classify();
            if th.subagent {
                rollout_missing = None;
            }
            // Attribution ran before the root was known: on a timed-out origin
            // lookup it fell back to the pane, which a sub-agent's root owner
            // overrides, as attribute_thread would have.
            if origin == Origin::Timeout && th.subagent {
                if let Some(owner) = th
                    .root_id
                    .as_deref()
                    .and_then(|r| thread::resolve_thread_owner(Some(r)))
                {
                    thread::apply_thread_owner(&owner);
                }
            }
        }
    }
    let ctx = Context::current();
    let fields = NotifyFields {
        session_id: session_id.clone(),
        turn_id,
        cwd: cwd.clone(),
        transcript_path: transcript_claimed,
        subagent: th.subagent,
        rollout_missing,
        shared_server: origin == Origin::SharedServer,
    };
    let thread_log = |mut v: Vec<(&'static str, Option<V>)>| {
        if th.subagent {
            v.push(("subagent", Some(V::Bool(true))));
            if let Some(root) = &th.root_id {
                v.push(("rootSessionId", s(root)));
            }
        }
        v
    };
    let spool = |ts: u64| {
        if let Some(pty) = &ctx.pty_id {
            if !th.subagent && rollout_missing != Some(true) {
                let transcript = if th.subagent {
                    None
                } else {
                    fields.transcript_path.as_ref()
                };
                spool_resume_binding(bridge, pty, &session_id, &cwd, transcript, ts);
            }
        }
    };
    let targets = hook::resolve_targets();
    if targets.is_empty() {
        let mut extra = thread_log(vec![("origin", s(origin.as_str()))]);
        extra.push(("paths", token_paths()));
        log_event(bridge, "no-auth-token", extra);
        spool(hook::now_ms());
        return;
    }
    let envelope = build_notify_envelope(&fields, &ctx);
    let (result, target) = send(&targets, "codex-notify", &envelope, &NOTIFY_POLICY);
    let (outer, inner) = rpc_outcome(&result);
    let target = target.map(|t| V::Str(js(t)));
    if inner {
        let mut extra = thread_log(vec![("sessionId", Some(V::Str(session_id.clone())))]);
        extra.push(("target", target));
        extra.push(("origin", s(origin.as_str())));
        log_event(bridge, "ok", extra);
        return;
    }
    let mut extra = thread_log(vec![("origin", s(origin.as_str()))]);
    extra.push(("target", target));
    extra.push((
        "reason",
        reply_field(result.get("result").and_then(|r| r.get("reason"))),
    ));
    extra.push(("error", reply_field(result.get("error"))));
    extra.push(("detail", reply_field(result.get("detail"))));
    log_event(bridge, if outer { "rpc-rejected" } else { "rpc-failed" }, extra);
    spool(envelope.ts);
}

// ----- Hand-over to Node --------------------------------------------------------

/// The pinned hash of a bridge file, from codex.ported-from.sha256.
fn pinned(basename: &str) -> Option<&'static str> {
    PORTED_FROM.lines().find_map(|l| {
        let mut parts = l.split_whitespace();
        let hash = parts.next()?;
        (parts.next()? == basename).then_some(hash)
    })
}

fn ported_from(file: &Path, basename: &str) -> bool {
    std::fs::read(file).is_ok_and(|b| Some(crate::sha256::lf_hex(&b).as_str()) == pinned(basename))
}

/// `wmux-native codex --self-test`: what the installer probes for.
pub fn self_test_line() -> String {
    let pin = |b: &str| pinned(b).unwrap_or("-");
    format!(
        "wmux-codex protocol 1 hooks {} notify {} thread {}",
        pin(HOOKS_BRIDGE_BASENAME),
        pin(NOTIFY_BASENAME),
        pin(THREAD_BASENAME)
    )
}

fn kill_switch() -> bool {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf));
    paths::env("WMUX_HOOK_RUNTIME").as_deref() == Some("node")
        || exe_dir.is_some_and(|d| d.join(KILL_SWITCH_FILE).exists())
}

/// Runs `node <bridge> <args>` in place of this run when it should; returns
/// only when the run stays native.
fn hand_over(bridge: Bridge, named: Option<&Path>, args: &[OsString]) {
    let Some(file) = named.filter(|p| p.is_file()) else {
        return;
    };
    if !kill_switch() {
        let beside = file.with_file_name(THREAD_BASENAME);
        if ported_from(file, bridge.basename()) && ported_from(&beside, THREAD_BASENAME) {
            return;
        }
        log_event(bridge, "impl-fallback", vec![("reason", s("bridge-sha-mismatch"))]);
    }
    let mut cmd = std::process::Command::new("node");
    cmd.arg(file).args(args);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        let _ = cmd.exec();
        crate::unix_sys::ignore_sigpipe();
    }
    #[cfg(windows)]
    {
        // `node` finds node.exe only; a shell line also found a node.cmd shim
        // (a version manager's). Rust escapes a .cmd's arguments for cmd.exe
        // and refuses one it cannot escape safely (InvalidInput), so a
        // payload never reaches cmd.exe as syntax.
        let mut shim = std::process::Command::new("node.cmd");
        shim.arg(file).args(args);
        for mut candidate in [cmd, shim] {
            if let Ok(mut child) = candidate.spawn() {
                let _ = child.wait();
                std::process::exit(0);
            }
        }
    }
    log_event(bridge, "impl-fallback", vec![("reason", s("node-missing"))]);
}

fn panic_message(panic: Box<dyn std::any::Any + Send>) -> String {
    panic
        .downcast_ref::<&str>()
        .map(|s| s.to_string())
        .or_else(|| panic.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "panic".into())
}

/// The hooks bridge's process: hard stop at twice the send budget, exit 0.
pub fn run_hooks_process(named: Option<PathBuf>) -> ! {
    hand_over(Bridge::Hooks, named.as_deref(), &[]);
    std::thread::spawn(|| {
        std::thread::sleep(HOOK_TIMEOUT * 2);
        log_event(Bridge::Hooks, "watchdog-exit", vec![]);
        std::process::exit(0);
    });
    if let Err(panic) = std::panic::catch_unwind(run_hooks) {
        log_event(Bridge::Hooks, "uncaught", vec![("error", s(&panic_message(panic)))]);
    }
    std::process::exit(0);
}

/// The notify bridge's process: no watchdog (as in Node), exit 0.
pub fn run_notify_process(named: Option<PathBuf>, args: Vec<OsString>) -> ! {
    hand_over(Bridge::Notify, named.as_deref(), &args);
    if let Err(panic) = std::panic::catch_unwind(|| run_notify(&args)) {
        log_event(Bridge::Notify, "uncaught", vec![("error", s(&panic_message(panic)))]);
    }
    std::process::exit(0);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ctx() -> Context {
        Context {
            pty_id: Some(js("pty-1")),
            workspace_id: Some(js("ws-1")),
            surface_id: None,
            wsl_agent_proc: Some(js("boot:1")),
            cwd: Some(js("/proc/cwd")),
            now_ms: 42,
        }
    }

    fn top() -> Thread {
        Thread {
            subagent: false,
            root_id: Some("r".into()),
            confirmed: true,
        }
    }

    fn hook_env(payload: &str, thread: &Thread) -> Option<String> {
        let p = js::parse(&js(payload)).ok();
        build_hook_envelope(p.as_ref(), thread, &ctx()).map(|e| e.json)
    }

    #[test]
    fn the_pin_is_the_bridges_this_port_was_made_from() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../integrations/codex/bin");
        for b in [HOOKS_BRIDGE_BASENAME, NOTIFY_BASENAME, THREAD_BASENAME] {
            assert!(
                ported_from(&dir.join(b), b),
                "{b} changed: port the change to codex.rs / codex_thread.rs, then update codex.ported-from.sha256"
            );
        }
    }

    #[test]
    fn hook_envelopes() {
        assert_eq!(
            hook_env(
                r#"{"hook_event_name":"Stop","session_id":"s-1","turn_id":"t-1","transcript_path":"/t.jsonl","cwd":"/w","prompt":"secret"}"#,
                &top()
            )
            .unwrap(),
            r#"{"kind":"agent.stop","agent":"codex","agentSessionId":"s-1","ptyId":"pty-1","workspaceId":"ws-1","cwd":"/w","payload":{"turn_id":"t-1","transcript_path":"/t.jsonl"},"ts":42}"#
        );
        // An unconfirmed thread binds nothing; source rides only on session_start.
        let unconfirmed = Thread {
            subagent: false,
            root_id: None,
            confirmed: false,
        };
        assert_eq!(
            hook_env(
                r#"{"hook_event_name":"SessionStart","session_id":"s-1","source":"resume"}"#,
                &unconfirmed
            )
            .unwrap(),
            r#"{"kind":"agent.session_start","agent":"codex","ptyId":"pty-1","workspaceId":"ws-1","cwd":"/proc/cwd","payload":{"source":"resume"},"ts":42}"#
        );
        let sub = Thread {
            subagent: true,
            root_id: None,
            confirmed: true,
        };
        assert_eq!(
            hook_env(
                r#"{"hook_event_name":"Stop","session_id":"s-1","transcript_path":"/t"}"#,
                &sub
            )
            .unwrap(),
            r#"{"kind":"agent.subagent_stop","agent":"codex","ptyId":"pty-1","workspaceId":"ws-1","cwd":"/proc/cwd","payload":{},"ts":42}"#
        );
        assert_eq!(hook_env(r#"{"hook_event_name":"UserPromptSubmit"}"#, &sub), None);
        assert_eq!(hook_env(r#"{"hook_event_name":"PreToolUse"}"#, &top()), None);
        assert_eq!(hook_env(r#"{"hook_event_name":"constructor"}"#, &top()), None);
        assert_eq!(hook_env(r#"[1]"#, &top()), None);
        assert_eq!(hook_env(r#"{"hook_event_name":""}"#, &top()), None);
    }

    #[test]
    fn notify_envelopes() {
        let mut f = NotifyFields {
            session_id: js("th-1"),
            turn_id: Some(js("tu-1")),
            cwd: js("/w"),
            transcript_path: None,
            subagent: false,
            rollout_missing: Some(true),
            shared_server: false,
        };
        assert_eq!(
            build_notify_envelope(&f, &ctx()).json,
            r#"{"kind":"agent.stop","agent":"codex","agentSessionId":"th-1","workspaceId":"ws-1","ptyId":"pty-1","wslAgentProcess":"boot:1","cwd":"/w","payload":{"turn-id":"tu-1","rolloutMissing":true},"ts":42}"#
        );
        f.subagent = true;
        f.shared_server = true;
        f.rollout_missing = None;
        f.transcript_path = Some(js("/t"));
        assert_eq!(
            build_notify_envelope(&f, &ctx()).json,
            r#"{"kind":"agent.subagent_stop","agent":"codex","workspaceId":"ws-1","ptyId":"pty-1","cwd":"/w","payload":{"turn-id":"tu-1"},"ts":42}"#
        );
    }

    #[test]
    fn spool_keys() {
        assert_eq!(spool_key(&js("daemon-1/x é")), "daemon-1_x__");
        assert_eq!(spool_key(&js(&"a".repeat(100))).len(), 80);
    }
}
