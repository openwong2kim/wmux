//! `wmux-native claude-hook` on Windows, where there is no exec: a run it
//! hands to the Node bridge starts node as a child with the same standard
//! handles and exits with node's exit code. Each case runs a copy of the
//! binary in its own directory, with a sandbox HOME. The node is the real one
//! on PATH (the CI job installs it before the tests).
#![cfg(windows)]

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};

/// A directory holding a copy of the binary, beside `bridge` as its bridge.
fn stage(tag: &str, bridge: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("wch-win-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::copy(env!("CARGO_BIN_EXE_wmux-native"), dir.join("wmux-native.exe")).unwrap();
    std::fs::write(dir.join("wmux-bridge.mjs"), bridge).unwrap();
    dir
}

/// `claude-hook <args>` with `stdin`, HOME and USERPROFILE in `dir`, and `path` as PATH.
fn run(dir: &Path, args: &[&str], stdin: &str, path: &str) -> Output {
    let mut child = Command::new(dir.join("wmux-native.exe"))
        .arg("claude-hook")
        .args(args)
        .env_clear()
        .env("PATH", path)
        .env("SystemRoot", std::env::var_os("SystemRoot").unwrap_or_default())
        .env("HOME", dir)
        .env("USERPROFILE", dir)
        .env("WMUX_DATA_SUFFIX", "-wchtest")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(stdin.as_bytes()).unwrap();
    child.wait_with_output().unwrap()
}

fn bridge_log(dir: &Path) -> String {
    std::fs::read_to_string(dir.join(".wmux-wchtest").join("bridge.log")).unwrap_or_default()
}

/// A bridge that is not the one this build pins: the run goes to node with
/// it, and node's stdin, stdout, stderr and exit code are the run's.
#[test]
fn a_run_handed_to_node_keeps_its_stdio_and_exit_code() {
    let dir = stage(
        "handover",
        "let s='';process.stdin.on('data',(d)=>{s+=d}).on('end',()=>{process.stdout.write('out:'+s);process.stderr.write('args:'+process.argv.slice(2).join(' '));process.exit(2)});",
    );
    let out = run(&dir, &["Stop", "--gate"], "payload", &std::env::var("PATH").unwrap());
    assert_eq!(out.status.code(), Some(2), "{out:?}");
    assert_eq!(String::from_utf8_lossy(&out.stdout), "out:payload");
    assert_eq!(String::from_utf8_lossy(&out.stderr), "args:Stop --gate");
    assert!(bridge_log(&dir).contains("bridge-sha-mismatch"), "{}", bridge_log(&dir));
    let _ = std::fs::remove_dir_all(dir);
}

/// No node to hand to: the run goes on natively and says why.
#[test]
fn without_node_the_run_stays_native() {
    let dir = stage("no-node", "process.exit(2);");
    let system = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
    let out = run(&dir, &["Stop", "--gate"], "{}", &format!(r"{system}\System32"));
    // Nothing to reach: a Stop gate with no endpoint allows.
    assert_eq!(out.status.code(), Some(0), "{out:?}");
    let log = bridge_log(&dir);
    assert!(log.contains("node-missing"), "{log}");
    let _ = std::fs::remove_dir_all(dir);
}
