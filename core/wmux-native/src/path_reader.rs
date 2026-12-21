//! `wmux-native path-reader`: the git watcher's reader process
//! (src/main/pty/shareReader.ts), without a JavaScript runtime.
//!
//! It speaks SHARE_READER_SOURCE's protocol: one JSON object per line on
//! stdin, `{id, op, path, from?}`, answered by `{id, answer}` on stdout, and
//! it exits when stdin closes. The parent kills it when a read misses its
//! deadline. First it writes `{"ready":1}`, which carries no id, so a parent
//! can tell a copy that predates this subcommand (usage, exit 0) at once.
//!
//! Reads run on a second thread, one at a time (the parent sends one at a
//! time): the first thread stays on stdin, so a parent that dies while a read
//! is stuck still ends this process.
//!
//! The answers are Node's (`fs.promises`), including on Windows: a path is
//! opened in its `\\?\` form, a real path is given back without it, and
//! "missing" is said only for the errors libuv calls ENOENT or ENOTDIR,
//! because the watcher takes it as proof there is no repository.
//!
//! One answer differs on Windows (pinned in pathReaderNative.parity.os.test.ts):
//! a device (`\\.\NUL`) is "error" here and "other" in Node, and has no tail.

use crate::js::{self, Json};
use std::fs;
use std::io::{self, BufRead, Read, Seek, SeekFrom, Write};

/// TAIL_MAX_BYTES in shareReader.ts.
const TAIL_MAX_BYTES: u64 = 64 * 1024;
/// The longest string V8 holds: Node cannot answer a `read` past it either.
const READ_MAX_BYTES: u64 = 0x1fff_ffe8;
/// Number.MAX_SAFE_INTEGER.
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

pub fn run() -> ! {
    let (send, requests) = std::sync::mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        say("{\"ready\":1}\n");
        for line in requests {
            if let Some(reply) = reply(&line) {
                say(&reply);
            }
        }
    });
    let mut input = io::stdin().lock();
    loop {
        let mut line = Vec::new();
        match input.read_until(b'\n', &mut line) {
            Ok(n) if n > 0 && line.ends_with(b"\n") => {
                if send.send(line).is_err() {
                    break;
                }
            }
            // The end of stdin, with or without a partial line.
            _ => break,
        }
    }
    std::process::exit(0)
}

fn say(text: &str) {
    let mut out = io::stdout().lock();
    if out.write_all(text.as_bytes()).and_then(|()| out.flush()).is_err() {
        std::process::exit(0); // nobody reads the answers
    }
}

/// The reply line, or None for a line that is no request.
fn reply(line: &[u8]) -> Option<String> {
    let request = js::parse(&js::js(&String::from_utf8_lossy(line))).ok()?;
    let path = js::lossy(request.get("path")?.as_str()?);
    let op = request.get("op").and_then(Json::as_str).map(|op| js::lossy(op));
    let from = match request.get("from") {
        Some(Json::Num(n)) => Some(*n),
        _ => None,
    };
    let mut out = String::from("{");
    if let Some(id) = request.get("id") {
        out.push_str("\"id\":");
        js::stringify(id, &mut out);
        out.push(',');
    }
    out.push_str("\"answer\":");
    match answer(op.as_deref().unwrap_or(""), &path, from) {
        Some(text) => js::quote_str(&text, &mut out),
        None => out.push_str("null"),
    }
    out.push_str("}\n");
    Some(out)
}

fn answer(op: &str, path: &str, from: Option<f64>) -> Option<String> {
    let target = native_path(path);
    match op {
        "tail" => tail(&target, from).ok(),
        "read" => read(&target).map(|b| String::from_utf8_lossy(&b).into_owned()),
        "realpath" => fs::canonicalize(&target)
            .ok()
            .and_then(|p| shown_path(&p.to_string_lossy())),
        // libuv lists the current directory for "" on Windows.
        "open" if cfg!(windows) && path.is_empty() => Some("opened".into()),
        "open" => fs::read_dir(&target).ok().map(|_| "opened".into()),
        "stat" => Some(stat(&target).into()),
        // The script answers an op it does not know as a stat, or null.
        _ => Some(stat(&target))
            .filter(|s| !matches!(*s, "missing" | "error"))
            .map(Into::into),
    }
}

fn stat(path: &str) -> &'static str {
    #[cfg(windows)]
    if refused_under_drive_root(path) {
        return "error";
    }
    match fs::metadata(path) {
        Ok(m) if m.is_dir() => "dir",
        Ok(m) if m.is_file() => "file",
        Ok(_) => "other",
        Err(e) if e.raw_os_error().is_some_and(is_missing) => "missing",
        Err(_) => "error",
    }
}

/// What cannot be opened (access denied, or held by another process) is looked
/// up in its folder by std and by libuv, but libuv's lookup fails for what is
/// right under a drive's root.
#[cfg(windows)]
fn refused_under_drive_root(path: &str) -> bool {
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    const ERROR_ACCESS_DENIED: i32 = 5;
    const ERROR_SHARING_VIOLATION: i32 = 32;
    let Some(rest) = path.strip_prefix("\\\\?\\") else {
        return false;
    };
    if rest.as_bytes().get(1..3) != Some(b":\\") || rest[3..].contains('\\') {
        return false;
    }
    let opened = fs::OpenOptions::new()
        .access_mode(0)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(path);
    let code = opened.err().and_then(|e| e.raw_os_error());
    matches!(code, Some(ERROR_ACCESS_DENIED | ERROR_SHARING_VIOLATION))
}

/// ENOENT and ENOTDIR.
#[cfg(unix)]
fn is_missing(code: i32) -> bool {
    matches!(code, 2 | 20)
}

/// The Windows errors libuv reports as ENOENT. Not std's NotFound, which also
/// covers a server that does not answer (ERROR_BAD_NETPATH).
#[cfg(windows)]
fn is_missing(code: i32) -> bool {
    matches!(code, 2 | 3 | 15 | 123 | 126 | 161 | 203 | 267 | 4392)
}

/// The whole file, or None when it cannot be read or is too large. The size is
/// looked at first; the limit also holds for what reports none (a device).
fn read(path: &str) -> Option<Vec<u8>> {
    let file = fs::File::open(path).ok()?;
    let size = file.metadata().ok()?.len();
    if size > READ_MAX_BYTES {
        return None;
    }
    let mut bytes = Vec::with_capacity(size as usize);
    file.take(READ_MAX_BYTES + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() as u64 <= READ_MAX_BYTES).then_some(bytes)
}

fn tail(path: &str, from: Option<f64>) -> io::Result<String> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        // Node opens a directory too (its answer is empty).
        const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
        std::os::windows::fs::OpenOptionsExt::custom_flags(&mut options, FILE_FLAG_BACKUP_SEMANTICS);
    }
    let mut file = options.open(path)?;
    let meta = file.metadata()?;
    // libuv gives a directory no size on Windows, where it has nothing to read.
    let size = if cfg!(windows) && meta.is_dir() { 0 } else { meta.len() };
    let start = tail_start(from, size);
    let mut bytes = vec![0; (size - start).min(TAIL_MAX_BYTES) as usize];
    if !bytes.is_empty() {
        file.seek(SeekFrom::Start(start))?;
        let n = file.read(&mut bytes)?;
        bytes.truncate(n);
    }
    // As JavaScript numbers: a 64-bit inode rounds as Node's does.
    let (size, ino) = (js::number(size as f64), js::number(inode(&file)? as f64));
    Ok(format!(
        "{{\"size\":{size},\"ino\":{ino},\"bytes\":\"{}\"}}",
        base64(&bytes)
    ))
}

/// `from` clamped to the file; its end when `from` is no safe integer.
fn tail_start(from: Option<f64>, size: u64) -> u64 {
    match from {
        Some(n) if n.fract() == 0.0 && n.abs() <= MAX_SAFE_INTEGER => (n.max(0.0) as u64).min(size),
        _ => size,
    }
}

#[cfg(unix)]
fn inode(file: &fs::File) -> io::Result<u64> {
    Ok(std::os::unix::fs::MetadataExt::ino(&file.metadata()?))
}

/// The file index, as libuv fills `st_ino`.
#[cfg(windows)]
fn inode(file: &fs::File) -> io::Result<u64> {
    use std::os::windows::io::AsRawHandle;
    #[link(name = "kernel32")]
    extern "system" {
        fn GetFileInformationByHandle(file: *mut std::ffi::c_void, info: *mut [u32; 13]) -> i32;
    }
    // BY_HANDLE_FILE_INFORMATION: 13 DWORDs, the index's halves last.
    let mut info = [0u32; 13];
    // SAFETY: an open handle and a buffer of the struct's size and alignment.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(u64::from(info[11]) << 32 | u64::from(info[12]))
}

fn base64(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = chunk.iter().fold(0u32, |n, &b| n << 8 | u32::from(b)) << (8 * (3 - chunk.len()));
        for i in 0..4 {
            out.push(if i <= chunk.len() {
                ALPHABET[(n >> (18 - 6 * i) & 63) as usize] as char
            } else {
                '='
            });
        }
    }
    out
}

fn native_path(path: &str) -> String {
    if !cfg!(windows) {
        return path.into();
    }
    // Node resolves a relative path first, so `NUL` is a file name in it.
    let relative = !path.is_empty() && !path.starts_with(['\\', '/']) && path.as_bytes().get(1) != Some(&b':');
    match std::env::current_dir() {
        Ok(cwd) if relative => namespaced(&format!("{}\\{path}", cwd.to_string_lossy())),
        _ => namespaced(path),
    }
}

fn shown_path(path: &str) -> Option<String> {
    if cfg!(windows) {
        without_namespace(path)
    } else {
        Some(path.into())
    }
}

/// Node's `path.toNamespacedPath` for an absolute Windows path: `\\?\C:\…`
/// or `\\?\UNC\server\share\…`, normalised here because the system does not
/// normalise that form. Any other path (relative, `\\?\`, `\\.\`) as given.
fn namespaced(path: &str) -> String {
    let p = path.replace('/', "\\");
    let b = p.as_bytes();
    let (prefix, rest, fixed) = if b.len() >= 3 && b[0].is_ascii_alphabetic() && &b[1..3] == b":\\" {
        ("\\\\?\\", &p[..], 1)
    } else if p.starts_with("\\\\") && !matches!(b.get(2), None | Some(b'?' | b'.' | b'\\')) {
        ("\\\\?\\UNC\\", &p[2..], 2)
    } else {
        return path.into();
    };
    let mut parts: Vec<&str> = Vec::new();
    for part in rest.split('\\') {
        match part {
            "" | "." => {}
            ".." => {
                if parts.len() > fixed {
                    parts.pop();
                }
            }
            part => parts.push(part),
        }
    }
    // A drive or share root keeps its trailing separator.
    let root = if parts.len() <= fixed { "\\" } else { "" };
    format!("{prefix}{}{root}", parts.join("\\"))
}

/// A canonical path as libuv's realpath spells it.
fn without_namespace(path: &str) -> Option<String> {
    match path.strip_prefix("\\\\?\\UNC\\") {
        Some(rest) => Some(format!("\\\\{rest}")),
        None => path.strip_prefix("\\\\?\\").map(Into::into),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spells_windows_paths_as_node_does() {
        for (given, opened) in [
            ("C:\\repo\\.git", "\\\\?\\C:\\repo\\.git"),
            ("c:/repo/./a/../.git/", "\\\\?\\c:\\repo\\.git"),
            ("C:\\", "\\\\?\\C:\\"),
            ("C:\\..\\x", "\\\\?\\C:\\x"),
            (
                "\\\\wsl.localhost\\Ubuntu\\home\\u",
                "\\\\?\\UNC\\wsl.localhost\\Ubuntu\\home\\u",
            ),
            ("\\\\server\\share\\..\\..\\x", "\\\\?\\UNC\\server\\share\\x"),
            ("\\\\server\\share", "\\\\?\\UNC\\server\\share\\"),
            ("\\\\?\\C:\\x", "\\\\?\\C:\\x"),
            ("\\\\.\\pipe\\x", "\\\\.\\pipe\\x"),
            ("rel\\x", "rel\\x"),
            ("", ""),
        ] {
            assert_eq!(namespaced(given), opened, "{given}");
        }
        assert_eq!(without_namespace("\\\\?\\C:\\a").as_deref(), Some("C:\\a"));
        assert_eq!(without_namespace("\\\\?\\UNC\\s\\h\\a").as_deref(), Some("\\\\s\\h\\a"));
        assert_eq!(without_namespace("C:\\a"), None);
    }

    #[test]
    fn a_tail_starts_inside_the_file() {
        assert_eq!(tail_start(None, 10), 10);
        assert_eq!(tail_start(Some(3.0), 10), 3);
        assert_eq!(tail_start(Some(-3.0), 10), 0);
        assert_eq!(tail_start(Some(MAX_SAFE_INTEGER), 10), 10);
        assert_eq!(tail_start(Some(1.5), 10), 10);
    }

    #[test]
    fn encodes_base64() {
        for (bytes, text) in [
            ("", ""),
            ("f", "Zg=="),
            ("fo", "Zm8="),
            ("foo", "Zm9v"),
            ("foob", "Zm9vYg=="),
        ] {
            assert_eq!(base64(bytes.as_bytes()), text);
        }
    }

    #[test]
    fn answers_only_requests() {
        assert_eq!(reply(b"nonsense\n"), None);
        assert_eq!(reply(b"null\n"), None);
        assert_eq!(reply(b"{\"id\":1,\"op\":\"stat\"}\n"), None);
        assert_eq!(
            reply(b"{\"id\":1,\"op\":\"read\",\"path\":\"\"}\n").as_deref(),
            Some("{\"id\":1,\"answer\":null}\n")
        );
    }
}
