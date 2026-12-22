//! The process contract of `wmux-native mcp-shim` (src/mcp/shim.ts is the
//! source of truth): a stub broker bound at the real endpoint checks the
//! handshake bytes, the raw byte pump and every exit path; then the shim runs
//! against the real broker, dist/mcp-bundle/broker.js, when it is built.
//!
//! Isolation: a throwaway home (short, under /tmp on Unix, for sun_path), a
//! random WMUX_DATA_SUFFIX and a cleared environment, so nothing here can
//! reach a live wmux.

use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Child, Command, ExitStatus, Output, Stdio};
use std::sync::mpsc::{channel, Receiver};
use std::sync::{PoisonError, RwLock, RwLockWriteGuard};
use std::time::{Duration, Instant};

const BIN: &str = env!("CARGO_BIN_EXE_wmux-native");

/// Parallel tests write executables and spawn processes. A fork inherits any
/// write descriptor another test still has open until the child execs, and
/// exec of a file open for writing fails with ETXTBSY ("Text file busy"). So
/// creating, writing or copying an executable holds the write lock, and every
/// spawn holds the read lock until the child has exec'd (`Command::spawn`
/// returns only after that). Each test file is its own process, so this lock
/// is per file, like the one in tests/claude_hook.rs.
static EXECUTABLES: RwLock<()> = RwLock::new(());

fn writing_executables() -> RwLockWriteGuard<'static, ()> {
    EXECUTABLES.write().unwrap_or_else(PoisonError::into_inner)
}

fn spawn(command: &mut Command) -> std::io::Result<Child> {
    let _no_executable_being_written = EXECUTABLES.read().unwrap_or_else(PoisonError::into_inner);
    command.spawn()
}

/// `Command::output` through `spawn`, with its stdio: stdin null, stdout and
/// stderr captured. The lock is released before the wait.
fn output(command: &mut Command) -> std::io::Result<Output> {
    spawn(
        command
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped()),
    )?
    .wait_with_output()
}
const WAIT: Duration = Duration::from_secs(15);

fn unique() -> String {
    use std::sync::atomic::{AtomicU32, Ordering};
    static N: AtomicU32 = AtomicU32::new(0);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.subsec_nanos());
    format!(
        "{:x}{:x}{:x}",
        std::process::id() & 0xffff,
        nanos & 0xfffff,
        N.fetch_add(1, Ordering::SeqCst)
    )
}

struct Sandbox {
    home: PathBuf,
    suffix: String,
    /// Data dirs a broker-off marker was written into, removed on drop.
    marker_dirs: std::cell::RefCell<Vec<PathBuf>>,
}

impl Sandbox {
    fn new() -> Self {
        let tag = unique();
        Self::at(&tag, format!("-t{tag}"))
    }

    /// A sandbox whose shim runs with `suffix` (an empty one included).
    #[cfg(unix)]
    fn with_suffix(suffix: String) -> Self {
        Self::at(&unique(), suffix)
    }

    fn at(tag: &str, suffix: String) -> Self {
        let base = if cfg!(windows) {
            std::env::temp_dir()
        } else {
            PathBuf::from("/tmp")
        };
        let home = base.join(format!("wmsh-{tag}"));
        std::fs::create_dir(&home).expect("create sandbox home");
        Sandbox {
            home,
            suffix,
            marker_dirs: Default::default(),
        }
    }

    fn token_path(&self) -> PathBuf {
        self.home.join(format!(".wmux{}-auth-token", self.suffix))
    }

    fn write_token(&self, content: &str) {
        std::fs::write(self.token_path(), content).expect("write token");
        // Private to the user, as wmux writes it: the broker refuses any other mode.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(self.token_path(), std::fs::Permissions::from_mode(0o600)).expect("token mode");
        }
    }

    fn pipe(&self) -> String {
        if cfg!(windows) {
            format!(r"\\.\pipe\wmux-mcpb{}-{}", self.suffix, stub::username())
        } else {
            format!("{}/.wmux-mcpb{}.sock", self.home.display(), self.suffix)
        }
    }

    /// A cleared environment pointing at this sandbox only.
    fn env(&self, c: &mut Command) {
        c.env_clear()
            .env("HOME", &self.home)
            .env("USERPROFILE", &self.home)
            .env("WMUX_DATA_SUFFIX", &self.suffix);
        for keep in ["PATH", "SystemRoot", "SYSTEMROOT", "TMPDIR", "TEMP", "TMP"] {
            if let Some(v) = std::env::var_os(keep) {
                c.env(keep, v);
            }
        }
    }

    fn shim(&self, args: &[&str]) -> Command {
        let mut c = Command::new(BIN);
        c.arg("mcp-shim").args(args);
        self.env(&mut c);
        c.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        c
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        // Removed here rather than in the tests, so a failed assert leaves none.
        for dir in self.marker_dirs.borrow().iter() {
            let _ = std::fs::remove_file(dir.join("mcp-broker-off"));
            let _ = std::fs::remove_dir(dir);
        }
        let _ = std::fs::remove_file(self.token_path());
        if cfg!(unix) {
            let _ = std::fs::remove_file(self.pipe());
        }
        let _ = std::fs::remove_dir(&self.home);
    }
}

#[cfg(unix)]
mod stub {
    use std::os::unix::net::{UnixListener, UnixStream};
    use std::time::{Duration, Instant};

    pub type Conn = UnixStream;
    pub struct Listener(UnixListener);

    impl Listener {
        /// True when a client has connected and not been accepted yet.
        pub fn has_pending(&self) -> bool {
            self.0.set_nonblocking(true).expect("nonblocking");
            self.0.accept().is_ok()
        }
    }

    pub fn bind(pipe: &str) -> Listener {
        Listener(UnixListener::bind(pipe).expect("bind stub broker"))
    }

    impl Listener {
        pub fn accept(self, within: Duration) -> Conn {
            let deadline = Instant::now() + within;
            loop {
                if let Some(conn) = self.try_accept() {
                    return conn;
                }
                assert!(Instant::now() < deadline, "no shim connected");
                std::thread::sleep(Duration::from_millis(10));
            }
        }

        /// The connection waiting to be accepted, or None.
        pub fn try_accept(&self) -> Option<Conn> {
            self.0.set_nonblocking(true).expect("nonblocking");
            match self.0.accept() {
                Ok((s, _)) => {
                    s.set_nonblocking(false).expect("blocking");
                    s.set_read_timeout(Some(super::WAIT)).expect("timeout");
                    Some(s)
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => None,
                Err(e) => panic!("no shim connected: {e}"),
            }
        }
    }

    pub fn username() -> String {
        unreachable!("only a Windows pipe name carries the user")
    }
}

#[cfg(windows)]
mod stub {
    use core::ffi::c_void;
    use std::fs::File;
    use std::os::windows::io::FromRawHandle;
    use std::time::Duration;

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateNamedPipeW(
            name: *const u16,
            open_mode: u32,
            pipe_mode: u32,
            max_instances: u32,
            out_size: u32,
            in_size: u32,
            timeout: u32,
            security: *mut c_void,
        ) -> *mut c_void;
        fn ConnectNamedPipe(pipe: *mut c_void, overlapped: *mut c_void) -> i32;
        fn WriteFile(file: *mut c_void, buf: *const u8, len: u32, written: *mut u32, overlapped: *mut c_void) -> i32;
        fn GetCurrentProcess() -> *mut c_void;
        fn CloseHandle(handle: *mut c_void) -> i32;
        fn LocalFree(memory: *mut c_void) -> *mut c_void;
    }
    #[link(name = "advapi32")]
    extern "system" {
        fn GetUserNameW(buffer: *mut u16, size: *mut u32) -> i32;
        fn OpenProcessToken(process: *mut c_void, access: u32, token: *mut *mut c_void) -> i32;
        fn GetTokenInformation(token: *mut c_void, class: u32, info: *mut c_void, len: u32, returned: *mut u32) -> i32;
        fn ConvertSidToStringSidW(sid: *mut c_void, text: *mut *mut u16) -> i32;
        fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl: *const u16,
            revision: u32,
            descriptor: *mut *mut c_void,
            size: *mut u32,
        ) -> i32;
    }

    #[repr(C)]
    struct SecurityAttributes {
        length: u32,
        descriptor: *mut c_void,
        inherit_handle: i32,
    }

    const PIPE_ACCESS_DUPLEX: u32 = 3;
    const ERROR_PIPE_CONNECTED: i32 = 535;
    const TOKEN_QUERY: u32 = 8;
    const TOKEN_USER: u32 = 1;

    /// A synchronous server end: the test drives it from one thread.
    pub type Conn = File;
    pub struct Listener(usize);

    /// This process's TokenUser SID in string form.
    pub fn user_sid() -> String {
        // SAFETY: token calls on handles owned and closed here; the info
        // buffer is aligned for its leading SID pointer.
        unsafe {
            let mut token = std::ptr::null_mut();
            assert_ne!(OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token), 0);
            let mut len = 0u32;
            GetTokenInformation(token, TOKEN_USER, std::ptr::null_mut(), 0, &mut len);
            let mut info = vec![0usize; (len as usize).div_ceil(std::mem::size_of::<usize>())];
            assert_ne!(
                GetTokenInformation(token, TOKEN_USER, info.as_mut_ptr().cast(), len, &mut len),
                0
            );
            CloseHandle(token);
            let mut text: *mut u16 = std::ptr::null_mut();
            assert_ne!(ConvertSidToStringSidW(info[0] as *mut c_void, &mut text), 0);
            let n = (0..).take_while(|&i| *text.add(i) != 0).count();
            let sid = String::from_utf16_lossy(std::slice::from_raw_parts(text, n));
            LocalFree(text.cast());
            sid
        }
    }

    /// A stub broker pipe owned by this process's user, as the broker's own
    /// listener sets it. Default security would make the owner the default
    /// owner instead (the Administrators group when elevated), which the shim
    /// refuses.
    pub fn bind(pipe: &str) -> Listener {
        bind_owned_by(pipe, &user_sid()).unwrap_or_else(|e| panic!("bind stub broker: {e}"))
    }

    /// A stub broker pipe owned by `owner` (an SDDL SID), with full access
    /// for this user and SYSTEM. An owner other than the user needs an
    /// owner-capable group (elevated); otherwise the create fails with
    /// ERROR_INVALID_OWNER.
    pub fn bind_owned_by(pipe: &str, owner: &str) -> std::io::Result<Listener> {
        let user = user_sid();
        let sddl: Vec<u16> = format!("O:{owner}D:P(A;;GA;;;{user})(A;;GA;;;SY)")
            .encode_utf16()
            .chain(Some(0))
            .collect();
        let mut descriptor = std::ptr::null_mut();
        // SAFETY: a NUL-terminated SDDL string; the descriptor is freed below.
        let ok = unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                1,
                &mut descriptor,
                std::ptr::null_mut(),
            )
        };
        assert_ne!(ok, 0, "SDDL: {}", std::io::Error::last_os_error());
        let mut attributes = SecurityAttributes {
            length: std::mem::size_of::<SecurityAttributes>() as u32,
            descriptor,
            inherit_handle: 0,
        };
        let wide: Vec<u16> = pipe.encode_utf16().chain(Some(0)).collect();
        // SAFETY: `wide` is NUL-terminated; the attributes outlive the call;
        // the handle is checked.
        let h = unsafe {
            CreateNamedPipeW(
                wide.as_ptr(),
                PIPE_ACCESS_DUPLEX,
                0,
                255,
                65536,
                65536,
                0,
                (&mut attributes as *mut SecurityAttributes).cast(),
            )
        };
        let error = std::io::Error::last_os_error();
        // SAFETY: allocated above, freed once.
        unsafe { LocalFree(descriptor) };
        if h as isize == -1 {
            return Err(error);
        }
        Ok(Listener(h as usize))
    }

    impl Listener {
        pub fn accept(self, within: Duration) -> Conn {
            let h = self.0;
            let (tx, rx) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                // SAFETY: the handle is a live pipe instance owned by this test.
                let ok = unsafe { ConnectNamedPipe(h as *mut c_void, std::ptr::null_mut()) } != 0;
                let connected = ok || std::io::Error::last_os_error().raw_os_error() == Some(ERROR_PIPE_CONNECTED);
                let _ = tx.send(connected);
            });
            assert_eq!(rx.recv_timeout(within).ok(), Some(true), "no shim connected");
            // SAFETY: the handle is owned from here on by the File.
            unsafe { File::from_raw_handle(h as *mut c_void) }
        }
    }

    /// A zero-length message on the byte-mode pipe (File::write might skip it).
    pub fn write_zero(conn: &Conn) {
        use std::os::windows::io::AsRawHandle;
        let mut n = 0u32;
        // SAFETY: a zero-length write on a live, synchronous pipe handle.
        let ok = unsafe { WriteFile(conn.as_raw_handle(), [0u8; 1].as_ptr(), 0, &mut n, std::ptr::null_mut()) };
        assert!(ok != 0, "zero-length write: {}", std::io::Error::last_os_error());
    }

    pub fn username() -> String {
        let mut buf = [0u16; 257];
        let mut len = buf.len() as u32;
        // SAFETY: buf is valid for `len` units.
        let ok = unsafe { GetUserNameW(buf.as_mut_ptr(), &mut len) } != 0;
        let name = if ok && len > 0 {
            String::from_utf16_lossy(&buf[..len as usize - 1])
        } else {
            String::new()
        };
        if name.is_empty() {
            "default".into()
        } else {
            name
        }
    }
}

fn read_line(r: &mut impl Read) -> String {
    let mut line = Vec::new();
    let mut byte = [0u8; 1];
    while line.last() != Some(&b'\n') {
        match r.read(&mut byte) {
            Ok(1) => line.push(byte[0]),
            other => panic!("handshake cut short after {line:?}: {other:?}"),
        }
    }
    String::from_utf8(line).expect("utf-8 handshake")
}

fn read_exact(r: &mut impl Read, n: usize) -> Vec<u8> {
    let mut buf = vec![0u8; n];
    r.read_exact(&mut buf).expect("bytes from the shim");
    buf
}

/// A pipe drained on its own thread, so a misbehaving shim fails a test
/// instead of hanging it.
fn spawn_reader(mut r: impl Read + Send + 'static) -> Receiver<Vec<u8>> {
    let (tx, rx) = channel();
    std::thread::spawn(move || {
        let mut buf = [0u8; 4096];
        while let Ok(n) = r.read(&mut buf) {
            if n == 0 || tx.send(buf[..n].to_vec()).is_err() {
                break;
            }
        }
    });
    rx
}

fn recv_exact(rx: &Receiver<Vec<u8>>, n: usize) -> Vec<u8> {
    let deadline = Instant::now() + WAIT;
    let mut got = Vec::new();
    while got.len() < n {
        let left = deadline.saturating_duration_since(Instant::now());
        got.extend(rx.recv_timeout(left).expect("stdout from the shim"));
    }
    got
}

fn collect(r: impl Read + Send + 'static) -> std::thread::JoinHandle<String> {
    std::thread::spawn(move || {
        let mut s = String::new();
        let _ = BufReader::new(r).read_to_string(&mut s);
        s
    })
}

fn wait_within(child: &mut Child, within: Duration) -> ExitStatus {
    let deadline = Instant::now() + within;
    loop {
        if let Some(status) = child.try_wait().expect("try_wait") {
            return status;
        }
        if Instant::now() > deadline {
            let _ = child.kill();
            panic!("the shim did not exit within {within:?}");
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// The broker's answer once it has hosted the session.
const ACK: &[u8] = b"{\"wmuxBroker\":1,\"ok\":true}\n";

fn ack(conn: &mut stub::Conn) {
    conn.write_all(ACK).expect("write the ack");
}

fn expected_handshake(child: &Child, middle: &str) -> String {
    format!(
        "{{\"wmuxShim\":1,{},\"callerPid\":{},\"callerPpid\":{},{},\"ack\":1}}\n",
        middle.split_once('|').unwrap().0,
        child.id(),
        std::process::id(),
        middle.split_once('|').unwrap().1
    )
}

#[test]
fn the_handshake_then_lines_both_ways_and_stdin_eof_exits_0() {
    let sb = Sandbox::new();
    // JS trim: the BOM and the line end go, the inner text stays.
    sb.write_token(" \u{feff}tok-π\r\n");
    let listener = stub::bind(&sb.pipe());
    let mut child = spawn(
        sb.shim(&["--core", "--role=a", "--port", "1", "--role=b"])
            .env("WMUX_WORKSPACE_ID", "ws-1")
            .env("WMUX_PTY_ID", "")
            .env("WMUX_AUTH_TOKEN", "not-this-one"),
    )
    .expect("spawn shim");
    let err = collect(child.stderr.take().unwrap());
    let out = spawn_reader(child.stdout.take().unwrap());
    let mut conn = listener.accept(WAIT);
    assert_eq!(
        read_line(&mut conn),
        expected_handshake(
            &child,
            "\"authToken\":\"tok-π\"|\"envWorkspaceHint\":\"ws-1\",\"envPtyHint\":\"\",\
             \"commanderMode\":false,\"coreMode\":true,\"roleSurface\":\"b\""
        )
    );
    ack(&mut conn);

    // Lines, non-UTF-8 bytes included, pass through untouched; a partial
    // line waits for its newline.
    let mut stdin = child.stdin.take().unwrap();
    stdin.write_all(b"{\"jsonrpc\":\"2.0\"\x00\xff partial").unwrap();
    stdin.flush().unwrap();
    std::thread::sleep(Duration::from_millis(100));
    stdin.write_all(b" end\n").unwrap();
    stdin.flush().unwrap();
    let up = b"{\"jsonrpc\":\"2.0\"\x00\xff partial end\n";
    assert_eq!(read_exact(&mut conn, up.len()), up);
    conn.write_all(b"\xfe\x00down\n no newline yet").unwrap();
    assert_eq!(recv_exact(&out, 7), b"\xfe\x00down\n");
    conn.write_all(b"\n").unwrap();
    assert_eq!(recv_exact(&out, 16), b" no newline yet\n");

    drop(stdin);
    assert_eq!(wait_within(&mut child, WAIT).code(), Some(0));
    // The half-close reached the broker as an end of stream.
    let mut rest = Vec::new();
    conn.read_to_end(&mut rest).expect("end of stream");
    assert!(rest.is_empty());
    assert_eq!(err.join().unwrap(), "");
}

#[test]
fn a_set_commander_token_is_sent_even_empty_and_the_env_token_backs_a_blank_file() {
    let sb = Sandbox::new();
    sb.write_token(" \n\t");
    let listener = stub::bind(&sb.pipe());
    let lone = Install::new(&sb, Layout::Lone).expect("a lone binary");
    let mut child = spawn(
        lone.shim(&sb, &["--commander", "--role="])
            .env("WMUX_AUTH_TOKEN", " env\"tok\u{1} ")
            .env("WMUX_COMMANDER_TOKEN", "")
            .env("WMUX_PTY_ID", "pty-9"),
    )
    .expect("spawn shim");
    let err = collect(child.stderr.take().unwrap());
    let mut conn = listener.accept(WAIT);
    assert_eq!(
        read_line(&mut conn),
        expected_handshake(
            &child,
            "\"authToken\":\" env\\\"tok\\u0001 \"|\"envWorkspaceHint\":\"\",\"envPtyHint\":\"pty-9\",\
             \"commanderToken\":\"\",\"commanderMode\":true,\"coreMode\":false,\"roleSurface\":\"\""
        )
    );
    // The broker drops the session after hosting it, with nothing in flight
    // and no bundle to hand it to: the shim exits 1, stdout untouched.
    ack(&mut conn);
    drop(conn);
    assert_eq!(wait_within(&mut child, WAIT).code(), Some(1));
    assert_eq!(
        err.join().unwrap(),
        format!("[wmux-mcp-shim] broker connection closed\n{}", lone.no_bundle_line())
    );
    let mut stdout = Vec::new();
    child.stdout.take().unwrap().read_to_end(&mut stdout).unwrap();
    assert!(stdout.is_empty());
}

/// A token file that is there but gives no token keeps the refusal: only a
/// missing file falls back to the bundle.
#[test]
fn a_token_file_with_no_token_exits_1_without_dialling() {
    let sb = Sandbox::new();
    sb.write_token(" \n\t");
    let listener = stub::bind(&sb.pipe());
    let started = Instant::now();
    let out = output(sb.shim(&[]).stdin(Stdio::null())).expect("run shim");
    assert_eq!(out.status.code(), Some(1));
    assert!(out.stdout.is_empty());
    assert_eq!(
        String::from_utf8_lossy(&out.stderr),
        "[wmux-mcp-shim] auth token not found. Is wmux running?\n"
    );
    assert!(started.elapsed() < Duration::from_secs(2), "{:?}", started.elapsed());
    #[cfg(unix)]
    assert!(!listener.has_pending(), "the shim dialled with no token");
    #[cfg(windows)]
    let _ = &listener;
}

/// No token file at all (wmux never ran under this home): the session goes
/// to the bundle at once, as the bundle entry would serve it, without
/// dialling, and stderr names only that the file is missing.
#[test]
fn no_token_file_hands_the_session_to_the_bundle_without_dialling() {
    let sb = Sandbox::new();
    let listener = stub::bind(&sb.pipe());
    let lone = Install::new(&sb, Layout::Lone).expect("a lone binary");
    let out = output(lone.shim(&sb, &[]).stdin(Stdio::null())).expect("run shim");
    assert_eq!(out.status.code(), Some(1));
    assert_eq!(
        String::from_utf8_lossy(&out.stderr),
        format!("[wmux-mcp-shim] no auth token file\n{}", lone.no_bundle_line())
    );
    #[cfg(unix)]
    assert!(!listener.has_pending(), "the shim dialled with no token file");
    #[cfg(windows)]
    let _ = &listener;
}

/// Anything at the token path that gives no token refuses, as a blank file
/// does: an unreadable file, or a link to nothing.
#[cfg(unix)]
#[test]
fn an_unreadable_token_file_or_a_dangling_link_exits_1_without_dialling() {
    use std::os::unix::fs::PermissionsExt;
    let unreadable = Sandbox::new();
    unreadable.write_token("tok");
    std::fs::set_permissions(unreadable.token_path(), std::fs::Permissions::from_mode(0o000)).expect("chmod 000");
    let dangling = Sandbox::new();
    std::os::unix::fs::symlink(dangling.home.join("nowhere"), dangling.token_path()).expect("dangling link");
    // Root reads a 000 file anyway: only the link case holds there.
    let cases: Vec<&Sandbox> = if std::fs::read(unreadable.token_path()).is_ok() {
        vec![&dangling]
    } else {
        vec![&unreadable, &dangling]
    };
    for sb in cases {
        let listener = stub::bind(&sb.pipe());
        let out = output(sb.shim(&[]).stdin(Stdio::null())).expect("run shim");
        assert_eq!(out.status.code(), Some(1));
        assert_eq!(
            String::from_utf8_lossy(&out.stderr),
            "[wmux-mcp-shim] auth token not found. Is wmux running?\n"
        );
        assert!(!listener.has_pending(), "the shim dialled with no token");
    }
    std::fs::set_permissions(unreadable.token_path(), std::fs::Permissions::from_mode(0o600)).expect("chmod back");
}

/// No token file but a WMUX_AUTH_TOKEN: the launcher dials the broker with it,
/// as before; the missing file alone does not send it to the bundle.
#[test]
fn no_token_file_with_an_env_token_still_dials_the_broker() {
    let sb = Sandbox::new();
    let listener = stub::bind(&sb.pipe());
    let lone = Install::new(&sb, Layout::Lone).expect("a lone binary");
    let mut child = spawn(lone.shim(&sb, &[]).env("WMUX_AUTH_TOKEN", "env-tok")).expect("spawn shim");
    let mut conn = listener.accept(WAIT);
    assert!(read_line(&mut conn).contains("\"authToken\":\"env-tok\""));
    drop(conn);
    let _ = wait_within(&mut child, WAIT);
}

#[test]
fn with_no_token_file_the_full_bundle_serves_the_session() {
    let sb = Sandbox::new();
    let Some(install) = Install::new(&sb, Layout::Marked) else {
        return;
    };
    let mut child = spawn(&mut install.shim(&sb, &[])).expect("spawn shim");
    let err = lines(child.stderr.take().unwrap());
    let out = lines(child.stdout.take().unwrap());
    let mut stdin = child.stdin.take().unwrap();
    serves(&mut stdin, &out, true);
    assert_eq!(
        recv_line_with(&err, "[wmux-mcp-shim]"),
        "[wmux-mcp-shim] no auth token file"
    );
    child.kill().expect("kill the shim's pid");
    ends(&out);
    let _ = child.wait();
}

#[test]
fn a_missing_broker_endpoint_falls_back_at_once() {
    let sb = Sandbox::new();
    sb.write_token("tok");
    let lone = Install::new(&sb, Layout::Lone).expect("a lone binary").started_before();
    let started = Instant::now();
    let out = output(lone.shim(&sb, &[]).stdin(Stdio::null())).expect("run shim");
    let elapsed = started.elapsed();
    assert_eq!(out.status.code(), Some(1));
    assert!(out.stdout.is_empty());
    // The fallback's reason, then why there is no fallback (no bundle
    // anywhere the binary looks).
    assert_eq!(
        String::from_utf8_lossy(&out.stderr),
        format!("[wmux-mcp-shim] no broker\n{}", lone.no_bundle_line())
    );
    // No endpoint at all: nothing is listening or about to be, so no retries
    // (ten used to take 3 s; the bound leaves room for a loaded machine).
    assert!(elapsed < Duration::from_millis(1500), "{elapsed:?}");
}

/// A socket file nobody listens on: what a broker that is restarting leaves.
#[cfg(unix)]
fn stale_socket(sb: &Sandbox) {
    drop(std::os::unix::net::UnixListener::bind(sb.pipe()).expect("bind"));
}

#[cfg(unix)]
#[test]
fn a_refused_connection_is_tried_three_times_then_falls_back() {
    let sb = Sandbox::new();
    sb.write_token("tok");
    stale_socket(&sb);
    let lone = Install::new(&sb, Layout::Lone).expect("a lone binary").started_before();
    let started = Instant::now();
    let out = output(lone.shim(&sb, &[]).stdin(Stdio::null())).expect("run shim");
    let elapsed = started.elapsed();
    assert_eq!(out.status.code(), Some(1));
    assert_eq!(
        String::from_utf8_lossy(&out.stderr),
        format!("[wmux-mcp-shim] no broker\n{}", lone.no_bundle_line())
    );
    // Three tries, 300 ms apart.
    assert!(elapsed >= Duration::from_millis(550), "{elapsed:?}");
    assert!(elapsed < Duration::from_millis(2000), "{elapsed:?}");
}

/// The shim retries for about 600 ms, and a loaded machine can take longer than
/// that to get to what a test does meanwhile. The shim has then given up, as it
/// should, and the test missed its moment: it runs the scenario again, this many
/// times at most. With no bundle beside it (Layout::Lone) giving up is an exit
/// with 1, so the test can tell.
#[cfg(unix)]
const RETRY_WINDOW_ATTEMPTS: u32 = 5;

#[cfg(unix)]
#[test]
fn a_broker_that_comes_up_during_the_retries_is_reached() {
    for _ in 0..RETRY_WINDOW_ATTEMPTS {
        let sb = Sandbox::new();
        sb.write_token("tok");
        stale_socket(&sb);
        // Bound beside it now and renamed over it later: only the rename has to
        // fall inside the retries, and the endpoint never goes missing, as it
        // does not for a broker that comes back.
        let fresh = format!("{}.new", sb.pipe());
        let listener = stub::bind(&fresh);
        let lone = Install::new(&sb, Layout::Lone).expect("a lone binary").started_before();
        let mut child = spawn(&mut lone.shim(&sb, &[])).expect("spawn shim");
        std::thread::sleep(Duration::from_millis(100));
        std::fs::rename(&fresh, sb.pipe()).expect("replace the stale socket");
        let deadline = Instant::now() + WAIT;
        let conn = loop {
            // Looked at before the queue: what an exited shim left there is final.
            let exited = child.try_wait().expect("try_wait");
            if let Some(conn) = listener.try_accept() {
                break Some(conn);
            }
            if let Some(status) = exited {
                assert_eq!(status.code(), Some(1), "the shim gave up");
                break None;
            }
            assert!(Instant::now() < deadline, "the shim neither connected nor gave up");
            std::thread::sleep(Duration::from_millis(10));
        };
        let Some(mut conn) = conn else { continue };
        assert!(read_line(&mut conn).starts_with("{\"wmuxShim\":1,\"authToken\":\"tok\","));
        ack(&mut conn);
        drop(child.stdin.take());
        assert_eq!(wait_within(&mut child, WAIT).code(), Some(0));
        return;
    }
    panic!("no shim connected in {RETRY_WINDOW_ATTEMPTS} attempts");
}

impl Sandbox {
    /// `<home>/.wmux<suffix>/mcp-broker-off`, the marker main writes when the
    /// broker is off; `suffix` None means this sandbox's own.
    fn broker_off(&self, suffix: Option<&str>) {
        let dir = self.home.join(format!(".wmux{}", suffix.unwrap_or(&self.suffix)));
        std::fs::create_dir_all(&dir).expect("data dir");
        std::fs::write(dir.join("mcp-broker-off"), "").expect("write the marker");
        self.marker_dirs.borrow_mut().push(dir);
    }
}

#[test]
fn a_broker_off_marker_hands_the_session_to_the_bundle_without_dialling() {
    let sb = Sandbox::new();
    sb.write_token("tok");
    sb.broker_off(None);
    let listener = stub::bind(&sb.pipe());
    let lone = Install::new(&sb, Layout::Lone).expect("a lone binary").started_before();
    let started = Instant::now();
    let out = output(lone.shim(&sb, &[]).stdin(Stdio::null())).expect("run shim");
    assert_eq!(out.status.code(), Some(1));
    assert_eq!(
        String::from_utf8_lossy(&out.stderr),
        format!("[wmux-mcp-shim] broker off\n{}", lone.no_bundle_line())
    );
    assert!(
        started.elapsed() < Duration::from_millis(1500),
        "{:?}",
        started.elapsed()
    );
    #[cfg(unix)]
    assert!(!listener.has_pending(), "the shim dialled a broker that is off");
    #[cfg(windows)]
    let _ = &listener;
}

#[test]
fn an_unsuffixed_marker_does_not_stop_a_suffixed_shim() {
    let sb = Sandbox::new();
    sb.write_token("tok");
    sb.broker_off(Some(""));
    let listener = stub::bind(&sb.pipe());
    let mut child = spawn(&mut sb.shim(&[])).expect("spawn shim");
    let mut conn = listener.accept(WAIT);
    assert!(read_line(&mut conn).starts_with("{\"wmuxShim\":1,"));
    ack(&mut conn);
    drop(child.stdin.take());
    assert_eq!(wait_within(&mut child, WAIT).code(), Some(0));
}

/// Unix only: an unsuffixed shim on Windows dials the unsuffixed broker pipe,
/// which is the live instance's name, while on Unix the socket sits in the
/// sandbox home.
#[cfg(unix)]
#[test]
fn a_suffixed_marker_does_not_stop_the_unsuffixed_shim() {
    let sb = Sandbox::with_suffix(String::new());
    sb.write_token("tok");
    sb.broker_off(Some("-other"));
    let listener = stub::bind(&sb.pipe());
    let mut child = spawn(&mut sb.shim(&[])).expect("spawn shim");
    let mut conn = listener.accept(WAIT);
    assert!(read_line(&mut conn).starts_with("{\"wmuxShim\":1,"));
    ack(&mut conn);
    drop(child.stdin.take());
    assert_eq!(wait_within(&mut child, WAIT).code(), Some(0));
}

#[test]
fn a_host_that_stops_reading_stdout_ends_the_session_with_0() {
    let sb = Sandbox::new();
    sb.write_token("tok");
    let listener = stub::bind(&sb.pipe());
    let mut child = spawn(&mut sb.shim(&[])).expect("spawn shim");
    let err = collect(child.stderr.take().unwrap());
    drop(child.stdout.take());
    let mut conn = listener.accept(WAIT);
    read_line(&mut conn);
    ack(&mut conn);
    // stdin stays open, so only the stdout failure can end the session.
    let deadline = Instant::now() + WAIT;
    while child.try_wait().unwrap().is_none() && Instant::now() < deadline {
        if conn.write_all(b"{\"jsonrpc\":\"2.0\"}\n").is_err() {
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(wait_within(&mut child, WAIT).code(), Some(0));
    assert_eq!(err.join().unwrap(), "");
}

#[cfg(unix)]
#[test]
fn sigterm_and_sigint_exit_0() {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    for sig in [15, 2] {
        let sb = Sandbox::new();
        sb.write_token("tok");
        let listener = stub::bind(&sb.pipe());
        let mut child = spawn(&mut sb.shim(&[])).expect("spawn shim");
        let mut conn = listener.accept(WAIT);
        read_line(&mut conn);
        ack(&mut conn);
        // A line through the pump proves the session (and its handlers) is up.
        conn.write_all(b"x\n").unwrap();
        assert_eq!(read_exact(child.stdout.as_mut().unwrap(), 2), b"x\n");
        // SAFETY: signals a child this test spawned and still owns.
        assert_eq!(unsafe { kill(child.id() as i32, sig) }, 0);
        assert_eq!(wait_within(&mut child, WAIT).code(), Some(0), "signal {sig}");
    }
}

/// The handlers are in before the handshake goes out, so a signal while the
/// ack is awaited ends the shim with 0, never by the default disposition.
#[cfg(unix)]
#[test]
fn a_signal_while_the_ack_is_awaited_exits_0() {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    for sig in [15, 2] {
        let sb = Sandbox::new();
        sb.write_token("tok");
        let listener = stub::bind(&sb.pipe());
        let mut child = spawn(&mut sb.shim(&[])).expect("spawn shim");
        let mut conn = listener.accept(WAIT);
        read_line(&mut conn);
        // SAFETY: signals a child this test spawned and still owns.
        assert_eq!(unsafe { kill(child.id() as i32, sig) }, 0);
        assert_eq!(wait_within(&mut child, WAIT).code(), Some(0), "signal {sig}");
    }
}

#[test]
fn a_broken_stderr_still_ends_a_dropped_session_with_1() {
    let sb = Sandbox::new();
    sb.write_token("tok");
    let listener = stub::bind(&sb.pipe());
    // No bundle to hand the session to, so the drop ends it.
    let lone = Install::new(&sb, Layout::Lone).expect("a lone binary");
    let mut child = spawn(&mut lone.shim(&sb, &[])).expect("spawn shim");
    // The diagnostic write fails with EPIPE; the exit must not depend on it.
    drop(child.stderr.take());
    let mut conn = listener.accept(WAIT);
    read_line(&mut conn);
    ack(&mut conn);
    drop(conn);
    assert_eq!(wait_within(&mut child, WAIT).code(), Some(1));
}

/// Until the broker connection is up the shim keeps the default disposition,
/// so a signal kills it, as it does the Node shim (its handlers come later).
#[cfg(unix)]
#[test]
fn a_signal_during_the_connect_retries_kills_by_the_signal() {
    use std::os::unix::process::ExitStatusExt;
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    for _ in 0..RETRY_WINDOW_ATTEMPTS {
        let sb = Sandbox::new();
        sb.write_token("tok");
        stale_socket(&sb);
        let lone = Install::new(&sb, Layout::Lone).expect("a lone binary").started_before();
        let mut child = spawn(&mut lone.shim(&sb, &[])).expect("spawn shim");
        // Well inside the three tries' 600 ms, on a machine that keeps up.
        std::thread::sleep(Duration::from_millis(100));
        // SAFETY: signals a child this test spawned and still owns.
        assert_eq!(unsafe { kill(child.id() as i32, 15) }, 0);
        let status = wait_within(&mut child, WAIT);
        if status.code() == Some(1) {
            continue; // it had given up before the signal
        }
        assert_eq!((status.code(), status.signal()), (None, Some(15)));
        return;
    }
    panic!("the shim gave up before the signal in {RETRY_WINDOW_ATTEMPTS} attempts");
}

/// A host may hand over non-blocking pipes. EAGAIN on either one is a wait,
/// not the end of the session.
#[cfg(unix)]
#[test]
fn a_non_blocking_stdin_and_stdout_are_waited_on() {
    use std::os::fd::OwnedFd;
    use std::os::unix::net::UnixStream;
    let sb = Sandbox::new();
    sb.write_token("tok");
    let listener = stub::bind(&sb.pipe());
    let (mut host_in, shim_in) = UnixStream::pair().unwrap();
    let (mut host_out, shim_out) = UnixStream::pair().unwrap();
    shim_in.set_nonblocking(true).unwrap();
    shim_out.set_nonblocking(true).unwrap();
    let mut child = spawn(
        sb.shim(&[])
            .stdin(Stdio::from(OwnedFd::from(shim_in)))
            .stdout(Stdio::from(OwnedFd::from(shim_out))),
    )
    .expect("spawn shim");
    let mut conn = listener.accept(WAIT);
    read_line(&mut conn);
    ack(&mut conn);
    // Nothing to read yet: the shim's stdin read sees EAGAIN.
    std::thread::sleep(Duration::from_millis(300));
    assert!(child.try_wait().unwrap().is_none(), "EAGAIN on stdin ended the session");
    host_in.write_all(b"up\n").unwrap();
    assert_eq!(read_exact(&mut conn, 3), b"up\n");

    // Far more than the socket buffers hold while the host is not reading:
    // the shim's stdout write sees EAGAIN.
    // It ends with a newline: the shim passes whole lines.
    let mut big: Vec<u8> = (0..1u32 << 20).map(|i| (i % 251) as u8).collect();
    big.push(b'\n');
    let mut writer = conn.try_clone().unwrap();
    let sent = big.clone();
    let feeder = std::thread::spawn(move || writer.write_all(&sent));
    std::thread::sleep(Duration::from_millis(300));
    assert!(
        child.try_wait().unwrap().is_none(),
        "EAGAIN on stdout ended the session"
    );
    host_out.set_read_timeout(Some(WAIT)).unwrap();
    assert_eq!(read_exact(&mut host_out, big.len()), big);
    feeder.join().unwrap().unwrap();

    drop(host_in);
    assert_eq!(wait_within(&mut child, WAIT).code(), Some(0));
}

/// On Windows a read that succeeds with 0 bytes is a zero-length message, not
/// the end of the stream (only ERROR_BROKEN_PIPE is).
#[cfg(windows)]
#[test]
fn a_zero_length_message_from_the_broker_is_not_the_end_of_the_stream() {
    let sb = Sandbox::new();
    sb.write_token("tok");
    let listener = stub::bind(&sb.pipe());
    let mut child = spawn(&mut sb.shim(&[])).expect("spawn shim");
    let out = spawn_reader(child.stdout.take().unwrap());
    let mut conn = listener.accept(WAIT);
    read_line(&mut conn);
    ack(&mut conn);
    stub::write_zero(&conn);
    std::thread::sleep(Duration::from_millis(300));
    assert!(
        child.try_wait().unwrap().is_none(),
        "a zero-length read ended the session"
    );
    conn.write_all(b"after\n").unwrap();
    assert_eq!(recv_exact(&out, 6), b"after\n");
    drop(child.stdin.take());
    assert_eq!(wait_within(&mut child, WAIT).code(), Some(0));
}

/// Reap `pid` (polling, bounded by WAIT) and return its exit code and the
/// context switches it made (voluntary plus involuntary: macOS counts a sleep
/// as the latter, Linux as the former). A process that waits by sleeping in a
/// loop switches hundreds of times a second; one that waits in poll(2) does not.
#[cfg(unix)]
fn reap_counting_wakeups(pid: u32) -> (Option<i32>, i64) {
    #[repr(C)]
    struct Rusage {
        utime: [i64; 2],
        stime: [i64; 2],
        // ru_maxrss .. ru_nivcsw; ru_nvcsw and ru_nivcsw are the last two.
        longs: [i64; 14],
    }
    extern "C" {
        fn wait4(pid: i32, status: *mut i32, options: i32, usage: *mut Rusage) -> i32;
    }
    const WNOHANG: i32 = 1;
    let deadline = Instant::now() + WAIT;
    loop {
        let mut status = 0;
        let mut usage = Rusage {
            utime: [0; 2],
            stime: [0; 2],
            longs: [0; 14],
        };
        // SAFETY: reaps a child this test spawned and has not reaped.
        let got = unsafe { wait4(pid as i32, &mut status, WNOHANG, &mut usage) };
        if got == pid as i32 {
            let code = (status & 0x7f == 0).then_some((status >> 8) & 0xff);
            return (code, usage.longs[12] + usage.longs[13]);
        }
        assert!(got == 0 && Instant::now() < deadline, "wait4: {got}");
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// Waiting on a non-blocking stdin (nothing to read) and stdout (the host
/// not reading) must block in poll(2), not spin.
#[cfg(unix)]
#[test]
fn a_waiting_non_blocking_stdio_does_not_spin() {
    use std::os::fd::OwnedFd;
    use std::os::unix::net::UnixStream;
    let sb = Sandbox::new();
    sb.write_token("tok");
    let listener = stub::bind(&sb.pipe());
    let (host_in, shim_in) = UnixStream::pair().unwrap();
    let (mut host_out, shim_out) = UnixStream::pair().unwrap();
    shim_in.set_nonblocking(true).unwrap();
    shim_out.set_nonblocking(true).unwrap();
    // Reaped by wait4 in reap_counting_wakeups, which also reads its usage.
    #[allow(clippy::zombie_processes)]
    let child = spawn(
        sb.shim(&[])
            .stdin(Stdio::from(OwnedFd::from(shim_in)))
            .stdout(Stdio::from(OwnedFd::from(shim_out))),
    )
    .expect("spawn shim");
    let mut conn = listener.accept(WAIT);
    read_line(&mut conn);
    ack(&mut conn);
    // One second with nothing on stdin.
    std::thread::sleep(Duration::from_millis(1000));
    // One second with stdout full and the host not reading.
    // A whole line: the shim passes whole lines.
    let mut big = vec![b'x'; 512 * 1024];
    big.push(b'\n');
    let mut writer = conn.try_clone().unwrap();
    let sent = big.clone();
    let feeder = std::thread::spawn(move || writer.write_all(&sent));
    std::thread::sleep(Duration::from_millis(1000));
    host_out.set_read_timeout(Some(WAIT)).unwrap();
    assert_eq!(read_exact(&mut host_out, big.len()), big);
    feeder.join().unwrap().unwrap();
    drop(host_in);
    let (code, wakeups) = reap_counting_wakeups(child.id());
    assert_eq!(code, Some(0));
    // A 2 ms sleep loop makes about 1000 over the two idle seconds.
    assert!(wakeups < 400, "{wakeups} context switches while waiting");
}

#[test]
fn self_test_prints_the_protocol_version_without_a_network() {
    let sb = Sandbox::new();
    let out = output(sb.shim(&["--self-test"]).stdin(Stdio::null())).expect("run shim");
    assert_eq!(out.status.code(), Some(0));
    assert_eq!(String::from_utf8_lossy(&out.stdout), "wmux-mcp-shim protocol 1\n");
    assert!(out.stderr.is_empty());
}

// ----- the real broker -------------------------------------------------------

/// Kills the broker on every exit path of the test.
struct Owned(Child);

impl Drop for Owned {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn lines(r: impl Read + Send + 'static) -> Receiver<String> {
    let (tx, rx) = channel();
    std::thread::spawn(move || {
        for line in BufReader::new(r).lines() {
            let Ok(line) = line else { break };
            if tx.send(line).is_err() {
                break;
            }
        }
    });
    rx
}

fn recv_line_with(rx: &Receiver<String>, needle: &str) -> String {
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        match rx.recv_timeout(left) {
            Ok(line) if line.contains(needle) => return line,
            Ok(_) => {}
            Err(e) => panic!("no line with {needle:?}: {e}"),
        }
    }
}

/// The built broker bundle, or why the end-to-end test cannot run.
fn broker_bundle() -> Result<PathBuf, String> {
    let path = std::env::var_os("WMUX_BROKER_JS")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("..")
                .join("..")
                .join("dist")
                .join("mcp-bundle")
                .join("broker.js")
        });
    if !path.is_file() {
        return Err(format!("{} is not built (npm run build:mcp)", path.display()));
    }
    match output(Command::new("node").arg("--version")) {
        Ok(o) if o.status.success() => Ok(path),
        _ => Err("node is not on PATH".into()),
    }
}

/// The broker hosts the session, and after a broker kill the full bundle (the
/// repository's dist/mcp/mcp/entry.js beside this target directory) serves the
/// rest of it. On Windows the broker listens through the terminal core's
/// native pipe listener, staged in dist/wmux-native beside the bundle
/// (`npm run build:terminal-core`); without it the broker exits before it
/// listens.
#[test]
fn against_the_real_broker_initialize_list_call_then_a_broker_kill_hands_over_to_the_bundle() {
    let bundle = match broker_bundle() {
        Ok(p) => p,
        Err(why) if std::env::var_os("WMUX_REQUIRE_BROKER_E2E").is_some() => panic!("{why}"),
        Err(why) => {
            eprintln!("skipped: {why}");
            return;
        }
    };
    let sb = Sandbox::new();
    sb.write_token("e2e-token\n");
    let mut node = Command::new("node");
    node.arg(&bundle);
    sb.env(&mut node);
    let mut broker =
        Owned(spawn(node.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped())).expect("spawn broker"));
    let broker_log = lines(broker.0.stderr.take().unwrap());
    recv_line_with(&broker_log, "listening on");

    let mut shim = spawn(&mut sb.shim(&[])).expect("spawn shim");
    let err = lines(shim.stderr.take().unwrap());
    let out = lines(shim.stdout.take().unwrap());
    let mut stdin = shim.stdin.take().unwrap();
    let mut send = |msg: &str| {
        stdin.write_all(msg.as_bytes()).unwrap();
        stdin.write_all(b"\n").unwrap();
        stdin.flush().unwrap();
    };
    send(INITIALIZE);
    let first = out.recv_timeout(Duration::from_secs(30)).expect("the initialize reply");
    assert!(
        first.contains(r#""id":1"#) && first.contains(r#""serverInfo""#),
        "{first}"
    );
    send(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#);
    send(r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#);
    // This broker knows the ack: the shim consumed it, so it never reached stdout.
    recv_line_with(&broker_log, "shim connected");
    assert!(recv_line_with(&out, r#""id":2"#).contains(r#""name":"workspace_list""#));
    // No app runs in the sandbox, so the tool answers with its own error result.
    send(r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"workspace_list","arguments":{}}}"#);
    assert!(recv_line_with(&out, r#""id":3"#).contains(r#""result""#));

    broker.0.kill().expect("kill broker");
    let _ = broker.0.wait();
    // The broker's exit is not the shim seeing it: wait for the handover, so
    // the next call goes to the bundle and is not caught in flight.
    let mut said = Vec::new();
    loop {
        let line = err.recv_timeout(WAIT).expect("the handover on stderr");
        let done = line.contains("[wmux-mcp-shim] running the full server for the rest of the session");
        said.push(line);
        if done {
            break;
        }
    }
    assert!(said[0].starts_with("[wmux-mcp-shim] broker connection "), "{said:?}");
    // Nothing was in flight. The bundle took the session over with the
    // replayed initialize (its reply never reaches the host) and serves the
    // next call.
    send(r#"{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"workspace_list","arguments":{}}}"#);
    let next = recv_line_with(&out, r#""id""#);
    assert!(next.contains(r#""id":4"#) && next.contains(r#""result""#), "{next}");
    drop(stdin);
    assert_eq!(wait_within(&mut shim, WAIT).code(), Some(0));
}

const INITIALIZE: &str = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"native-shim-e2e","version":"0"}}}"#;

// ----- the handshake ack, against the stub ----------------------------------

/// A broker that knows the ack answers first; the shim consumes the line, even
/// split across writes, and forwards only what follows it.
#[test]
fn the_ack_line_is_consumed_and_never_forwarded() {
    let sb = Sandbox::new();
    sb.write_token("tok");
    let listener = stub::bind(&sb.pipe());
    let mut child = spawn(&mut sb.shim(&[])).expect("spawn shim");
    let err = collect(child.stderr.take().unwrap());
    let out = spawn_reader(child.stdout.take().unwrap());
    let mut conn = listener.accept(WAIT);
    read_line(&mut conn);
    conn.write_all(b"{\"wmuxBr").unwrap();
    conn.flush().unwrap();
    std::thread::sleep(Duration::from_millis(100));
    let traffic = b"{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}\n";
    conn.write_all(b"oker\":1,\"ok\":true}\n").unwrap();
    conn.write_all(traffic).unwrap();
    assert_eq!(recv_exact(&out, traffic.len()), traffic);
    drop(child.stdin.take());
    assert_eq!(wait_within(&mut child, WAIT).code(), Some(0));
    assert_eq!(err.join().unwrap(), "");
}

/// An older broker answers the handshake with MCP traffic (or nothing): no
/// session, so the shim falls back, and nothing reaches stdout.
/// A broker pipe whose owner is only this process's default owner
/// (Administrators, as for an elevated process with default security) is
/// another owner: the shim writes nothing and falls back. Runs where this
/// process may set that owner (elevated); elsewhere the shim's unit tests
/// check the same vector by value.
#[cfg(windows)]
#[test]
fn a_pipe_owned_by_administrators_alone_is_not_ours() {
    const ERROR_INVALID_OWNER: i32 = 1307;
    let sb = Sandbox::new();
    sb.write_token("tok");
    let lone = Install::new(&sb, Layout::Lone).expect("a lone binary");
    let _listener = match stub::bind_owned_by(&sb.pipe(), "BA") {
        Ok(listener) => listener,
        Err(e) if e.raw_os_error() == Some(ERROR_INVALID_OWNER) => {
            return eprintln!("skipped: this process cannot set the Administrators owner (not elevated)");
        }
        Err(e) => panic!("bind stub broker: {e}"),
    };
    let mut child = spawn(lone.shim(&sb, &[]).stdin(Stdio::null())).expect("spawn shim");
    let err = collect(child.stderr.take().unwrap());
    assert_eq!(wait_within(&mut child, WAIT).code(), Some(1));
    let err = err.join().unwrap();
    assert!(err.contains("[wmux-mcp-shim] broker not ours"), "{err}");
}

#[test]
fn a_broker_without_the_ack_gets_no_session() {
    let sb = Sandbox::new();
    sb.write_token("tok");
    let lone = Install::new(&sb, Layout::Lone).expect("a lone binary");
    let listener = stub::bind(&sb.pipe());
    let mut child = spawn(&mut lone.shim(&sb, &[])).expect("spawn shim");
    let err = collect(child.stderr.take().unwrap());
    let mut conn = listener.accept(WAIT);
    read_line(&mut conn);
    conn.write_all(b"{\"jsonrpc\":\"2.0\",\"id\":7}\n").unwrap();
    assert_eq!(wait_within(&mut child, WAIT).code(), Some(1));
    assert_eq!(
        err.join().unwrap(),
        format!("[wmux-mcp-shim] not an ack\n{}", lone.no_bundle_line())
    );
    let mut stdout = Vec::new();
    child.stdout.take().unwrap().read_to_end(&mut stdout).unwrap();
    assert!(stdout.is_empty());
}

/// A refusal is decided before any stdin is pumped, so a host that keeps
/// writing cannot turn it into a write error: the message is always the
/// refusal.
#[test]
fn a_refusal_wins_over_a_host_that_keeps_writing() {
    for round in 0..20 {
        let sb = Sandbox::new();
        sb.write_token("tok");
        let listener = stub::bind(&sb.pipe());
        let mut child = spawn(&mut sb.shim(&[])).expect("spawn shim");
        let err = collect(child.stderr.take().unwrap());
        let mut stdin = child.stdin.take().unwrap();
        let writer = std::thread::spawn(move || {
            while stdin
                .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}\n")
                .is_ok()
            {}
        });
        let mut conn = listener.accept(WAIT);
        read_line(&mut conn);
        conn.write_all(b"{\"wmuxBroker\":1,\"ok\":false,\"error\":\"auth\"}\n")
            .unwrap();
        drop(conn);
        assert_eq!(wait_within(&mut child, WAIT).code(), Some(1), "round {round}");
        assert_eq!(
            err.join().unwrap(),
            "[wmux-mcp-shim] broker refused the session: auth\n",
            "round {round}"
        );
        writer.join().unwrap();
    }
}

#[test]
fn a_refusing_ack_exits_1_with_its_reason() {
    let sb = Sandbox::new();
    sb.write_token("tok");
    let listener = stub::bind(&sb.pipe());
    let mut child = spawn(&mut sb.shim(&[])).expect("spawn shim");
    let err = collect(child.stderr.take().unwrap());
    let mut conn = listener.accept(WAIT);
    read_line(&mut conn);
    conn.write_all(b"{\"wmuxBroker\":1,\"ok\":false,\"error\":\"auth\"}\n")
        .unwrap();
    assert_eq!(wait_within(&mut child, WAIT).code(), Some(1));
    assert_eq!(
        err.join().unwrap(),
        "[wmux-mcp-shim] broker refused the session: auth\n"
    );
    let mut stdout = Vec::new();
    child.stdout.take().unwrap().read_to_end(&mut stdout).unwrap();
    assert!(stdout.is_empty());
}

// ----- the fallback to the full bundle --------------------------------------

/// Where a copy of the binary is installed for a fallback test.
#[derive(Clone, Copy, PartialEq)]
enum Layout {
    /// The binary alone: no bundle anywhere it looks.
    Lone,
    /// Beside the bundle, with the stable bundle's version marker.
    Marked,
    /// Beside the bundle without the marker: not taken as a bundle.
    Unmarked,
    /// `res/native-hooks/<binary>` with the bundle in `res/mcp-bundle/`.
    Packaged,
}

struct Install {
    exe: PathBuf,
    files: Vec<PathBuf>,
    dirs: Vec<PathBuf>,
}

impl Install {
    /// None (the test skips) when the layout needs dist/mcp-bundle and it is
    /// not built.
    fn new(sb: &Sandbox, layout: Layout) -> Option<Install> {
        let source = if layout == Layout::Lone {
            None
        } else {
            match broker_bundle() {
                Ok(broker) => Some(broker.with_file_name("index.js")),
                Err(why) if std::env::var_os("WMUX_REQUIRE_BROKER_E2E").is_some() => panic!("{why}"),
                Err(why) => {
                    eprintln!("skipped: {why}");
                    return None;
                }
            }
        };
        let (bin_dir, bundle_dir) = match layout {
            Layout::Lone => (sb.home.join("lone"), None),
            Layout::Marked | Layout::Unmarked => (sb.home.join("mcp"), Some(sb.home.join("mcp"))),
            Layout::Packaged => (
                sb.home.join("res").join("native-hooks"),
                Some(sb.home.join("res").join("mcp-bundle")),
            ),
        };
        let mut dirs = Vec::new();
        for dir in [Some(&bin_dir), bundle_dir.as_ref()].into_iter().flatten() {
            if !dir.exists() {
                std::fs::create_dir_all(dir).expect("install dir");
                dirs.push(dir.clone());
            }
        }
        if layout == Layout::Packaged {
            dirs.insert(0, sb.home.join("res"));
        }
        let exe = bin_dir.join(if cfg!(windows) {
            "wmux-native.exe"
        } else {
            "wmux-native"
        });
        let writing = writing_executables();
        std::fs::copy(BIN, &exe).expect("copy the binary");
        let mut files = vec![exe.clone()];
        if let (Some(source), Some(bundle_dir)) = (source, bundle_dir) {
            // index.js is the compile-cache entry; server.js is the server it loads.
            for name in [
                "index.js",
                "server.js",
                "playwright-chunk.js",
                "playwright-core-package.json",
            ] {
                let from = source.with_file_name(name);
                if from.is_file() {
                    let to = bundle_dir.join(name);
                    std::fs::copy(&from, &to).expect("copy the bundle");
                    files.push(to);
                }
            }
            if layout == Layout::Marked {
                let marker = bundle_dir.join(".wmux-mcp-version");
                std::fs::write(&marker, "0.0.0-test").expect("write the marker");
                files.push(marker);
            }
        }
        drop(writing);
        Some(Install { exe, files, dirs })
    }

    /// Run the copy once, for a test that times it: macOS checks a new
    /// executable at its first start, which takes a quarter of a second alone
    /// and more on a loaded machine.
    fn started_before(self) -> Self {
        let out = output(Command::new(&self.exe).arg("--version")).expect("run the copy");
        assert!(out.status.success());
        self
    }

    fn shim(&self, sb: &Sandbox, args: &[&str]) -> Command {
        let mut c = Command::new(&self.exe);
        c.arg("mcp-shim").args(args);
        sb.env(&mut c);
        c.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        c
    }

    /// The stderr line for "no bundle" from this binary: the two places it
    /// looks outside a development build.
    fn no_bundle_line(&self) -> String {
        let dir = self.exe.parent().unwrap().to_path_buf();
        #[cfg(unix)]
        let dir = dir.canonicalize().unwrap();
        format!(
            "[wmux-mcp-shim] no full bundle to fall back to (looked at {}, {})\n",
            dir.join("index.js").display(),
            dir.join("..").join("mcp-bundle").join("index.js").display()
        )
    }
}

impl Drop for Install {
    fn drop(&mut self) {
        for f in &self.files {
            let _ = std::fs::remove_file(f);
        }
        for d in self.dirs.iter().rev() {
            let _ = std::fs::remove_dir(d);
        }
    }
}

/// The command line of `pid`, as `ps` shows it.
#[cfg(unix)]
fn ps_command(pid: u32) -> String {
    let ps = output(Command::new("ps").args(["-o", "command=", "-p", &pid.to_string()])).expect("ps");
    String::from_utf8_lossy(&ps.stdout).trim().to_string()
}

fn ends(rx: &Receiver<String>) {
    let deadline = Instant::now() + WAIT;
    loop {
        match rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(_) => {}
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => return,
            Err(e) => panic!("stdout stayed open: {e}"),
        }
    }
}

/// Send initialize (and, with `list`, tools/list) and check the replies.
fn serves(stdin: &mut impl Write, out: &Receiver<String>, list: bool) {
    writeln!(stdin, "{INITIALIZE}").unwrap();
    let first = recv_line_with(out, r#""id":1"#);
    assert!(first.contains(r#""serverInfo""#), "{first}");
    if list {
        writeln!(stdin, r#"{{"jsonrpc":"2.0","method":"notifications/initialized"}}"#).unwrap();
        writeln!(stdin, r#"{{"jsonrpc":"2.0","id":2,"method":"tools/list"}}"#).unwrap();
        assert!(recv_line_with(out, r#""id":2"#).contains(r#""tools":["#));
    }
}

/// Broker down: after the retries the full bundle serves the session (on
/// Unix in place, under the same pid; on Windows as a child in a job object,
/// so killing the shim ends it too).
#[test]
fn with_the_broker_down_the_full_bundle_serves_the_session() {
    let sb = Sandbox::new();
    sb.write_token("tok");
    let Some(install) = Install::new(&sb, Layout::Marked) else {
        return;
    };
    let mut child = spawn(&mut install.shim(&sb, &["--core"])).expect("spawn shim");
    let err = lines(child.stderr.take().unwrap());
    let out = lines(child.stdout.take().unwrap());
    let mut stdin = child.stdin.take().unwrap();
    serves(&mut stdin, &out, true);
    assert_eq!(recv_line_with(&err, "[wmux-mcp-shim]"), "[wmux-mcp-shim] no broker");
    // Same pid, now node: argv[0] is `node` (not the absolute path), then
    // the entry script and the shim's own arguments.
    #[cfg(unix)]
    {
        let command = ps_command(child.id());
        assert!(command.starts_with("node "), "{command}");
        assert!(command.contains("/index.js --core"), "{command}");
    }
    child.kill().expect("kill the shim's pid");
    ends(&out);
    let _ = child.wait();
}

/// A broker name held busy by another process (its only instance connected,
/// which the broker's own listener never leaves): the shim waits out its short
/// busy budget (2 s) once, then the full bundle serves the session as
/// `no broker`. It used to wait 30 s per connect try, three tries.
#[cfg(windows)]
#[test]
fn a_name_held_busy_gets_the_fallback_within_the_busy_budget() {
    let sb = Sandbox::new();
    sb.write_token("tok");
    let Some(install) = Install::new(&sb, Layout::Marked) else {
        return;
    };
    // The stub's handle stays open for the test's life (Listener has no Drop).
    let _listener = stub::bind(&sb.pipe());
    // Take the only instance, so every further open is PIPE_BUSY.
    let holder = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(sb.pipe())
        .expect("hold the only instance");
    let started = Instant::now();
    let mut child = spawn(&mut install.shim(&sb, &[])).expect("spawn shim");
    let err = lines(child.stderr.take().unwrap());
    let out = lines(child.stdout.take().unwrap());
    let mut stdin = child.stdin.take().unwrap();
    serves(&mut stdin, &out, true);
    let elapsed = started.elapsed();
    assert_eq!(recv_line_with(&err, "[wmux-mcp-shim]"), "[wmux-mcp-shim] no broker");
    assert!(elapsed >= Duration::from_millis(1900), "{elapsed:?}");
    assert!(elapsed < Duration::from_secs(10), "{elapsed:?}");
    drop(holder);
    child.kill().expect("kill the shim's pid");
    let _ = child.wait();
}

/// A broker that takes the handshake and never answers: after ACK_DEADLINE
/// (5 s) the full bundle serves the session, including the bytes the host sent
/// while the shim was waiting (none were read).
#[test]
fn a_silent_broker_gets_the_fallback_within_the_deadline() {
    let sb = Sandbox::new();
    sb.write_token("tok");
    let Some(install) = Install::new(&sb, Layout::Marked) else {
        return;
    };
    let listener = stub::bind(&sb.pipe());
    let started = Instant::now();
    let mut child = spawn(&mut install.shim(&sb, &[])).expect("spawn shim");
    let err = lines(child.stderr.take().unwrap());
    let out = lines(child.stdout.take().unwrap());
    let mut stdin = child.stdin.take().unwrap();
    let mut conn = listener.accept(WAIT);
    read_line(&mut conn);
    serves(&mut stdin, &out, true);
    let elapsed = started.elapsed();
    assert!(elapsed >= Duration::from_secs(5), "{elapsed:?}");
    assert_eq!(recv_line_with(&err, "[wmux-mcp-shim]"), "[wmux-mcp-shim] no ack in 5 s");
    drop(conn);
    child.kill().expect("kill the shim's pid");
    let _ = child.wait();
}

/// A refusal is an answer, not an outage: exit 1, and no node is started
/// although the bundle is there and the host has sent a request.
#[test]
fn a_refusal_starts_no_fallback() {
    let sb = Sandbox::new();
    sb.write_token("tok");
    let Some(install) = Install::new(&sb, Layout::Marked) else {
        return;
    };
    let listener = stub::bind(&sb.pipe());
    let mut child = spawn(&mut install.shim(&sb, &[])).expect("spawn shim");
    let err = collect(child.stderr.take().unwrap());
    let mut stdin = child.stdin.take().unwrap();
    writeln!(stdin, "{INITIALIZE}").unwrap();
    let mut conn = listener.accept(WAIT);
    read_line(&mut conn);
    conn.write_all(b"{\"wmuxBroker\":1,\"ok\":false,\"error\":\"auth\"}\n")
        .unwrap();
    assert_eq!(wait_within(&mut child, WAIT).code(), Some(1));
    assert_eq!(
        err.join().unwrap(),
        "[wmux-mcp-shim] broker refused the session: auth\n"
    );
    let mut stdout = Vec::new();
    child.stdout.take().unwrap().read_to_end(&mut stdout).unwrap();
    assert!(
        stdout.is_empty(),
        "something answered: {}",
        String::from_utf8_lossy(&stdout)
    );
}

/// A broker that could not tie the connection to the shim refuses with
/// `peer` or `peer-unverified`: the full bundle serves the session instead,
/// including the request the host sent while the shim waited for the ack.
#[test]
fn a_peer_refusal_falls_back_to_the_full_bundle() {
    for reason in ["peer", "peer-unverified"] {
        let sb = Sandbox::new();
        sb.write_token("tok");
        let Some(install) = Install::new(&sb, Layout::Marked) else {
            return;
        };
        let listener = stub::bind(&sb.pipe());
        let mut child = spawn(&mut install.shim(&sb, &[])).expect("spawn shim");
        let err = lines(child.stderr.take().unwrap());
        let out = lines(child.stdout.take().unwrap());
        let mut stdin = child.stdin.take().unwrap();
        let mut conn = listener.accept(WAIT);
        read_line(&mut conn);
        let line = format!("{{\"wmuxBroker\":1,\"ok\":false,\"error\":\"{reason}\"}}\n");
        conn.write_all(line.as_bytes()).unwrap();
        drop(conn);
        serves(&mut stdin, &out, false);
        assert_eq!(
            recv_line_with(&err, "[wmux-mcp-shim]"),
            format!("[wmux-mcp-shim] broker refused the session: {reason}"),
        );
        child.kill().expect("kill the shim's pid");
        let _ = child.wait();
    }
}

/// A close before the ack falls back; each layout finds its bundle.
fn falls_back_on_an_early_close(install: &Install, sb: &Sandbox, want: &str) {
    let listener = stub::bind(&sb.pipe());
    let mut child = spawn(&mut install.shim(sb, &[])).expect("spawn shim");
    let err = lines(child.stderr.take().unwrap());
    let out = lines(child.stdout.take().unwrap());
    let mut stdin = child.stdin.take().unwrap();
    let mut conn = listener.accept(WAIT);
    read_line(&mut conn);
    drop(conn);
    serves(&mut stdin, &out, false);
    assert_eq!(
        recv_line_with(&err, "[wmux-mcp-shim]"),
        "[wmux-mcp-shim] closed before ack"
    );
    #[cfg(unix)]
    {
        let command = ps_command(child.id());
        assert!(command.starts_with("node ") && command.contains(want), "{command}");
    }
    #[cfg(windows)]
    let _ = want;
    child.kill().expect("kill the shim's pid");
    let _ = child.wait();
}

#[test]
fn the_packaged_layout_falls_back_to_the_sibling_mcp_bundle() {
    let sb = Sandbox::new();
    sb.write_token("tok");
    let Some(install) = Install::new(&sb, Layout::Packaged) else {
        return;
    };
    falls_back_on_an_early_close(&install, &sb, "/../mcp-bundle/index.js");
}

/// The test binary itself is a development build: it falls back to the
/// repository's dist/mcp/mcp/entry.js.
#[test]
fn a_development_build_falls_back_to_the_repository_entry_script() {
    let entry = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("dist")
        .join("mcp")
        .join("mcp")
        .join("entry.js");
    match broker_bundle() {
        Err(why) if std::env::var_os("WMUX_REQUIRE_BROKER_E2E").is_some() => panic!("{why}"),
        Err(why) => return eprintln!("skipped: {why}"),
        Ok(_) if !entry.is_file() => return eprintln!("skipped: {} is not built", entry.display()),
        Ok(_) => {}
    }
    let sb = Sandbox::new();
    sb.write_token("tok");
    let listener = stub::bind(&sb.pipe());
    let mut child = spawn(&mut sb.shim(&[])).expect("spawn shim");
    let err = lines(child.stderr.take().unwrap());
    let out = lines(child.stdout.take().unwrap());
    let mut stdin = child.stdin.take().unwrap();
    let mut conn = listener.accept(WAIT);
    read_line(&mut conn);
    drop(conn);
    serves(&mut stdin, &out, false);
    assert_eq!(
        recv_line_with(&err, "[wmux-mcp-shim]"),
        "[wmux-mcp-shim] closed before ack"
    );
    #[cfg(unix)]
    {
        let command = ps_command(child.id());
        assert!(command.contains("/dist/mcp/mcp/entry.js"), "{command}");
    }
    child.kill().expect("kill the shim's pid");
    let _ = child.wait();
}

/// index.js beside the binary without the version marker is not a bundle.
#[test]
fn an_unmarked_index_beside_the_binary_is_not_used() {
    let sb = Sandbox::new();
    sb.write_token("tok");
    let Some(install) = Install::new(&sb, Layout::Unmarked) else {
        return;
    };
    let listener = stub::bind(&sb.pipe());
    let mut child = spawn(&mut install.shim(&sb, &[])).expect("spawn shim");
    let err = collect(child.stderr.take().unwrap());
    let mut conn = listener.accept(WAIT);
    read_line(&mut conn);
    drop(conn);
    assert_eq!(wait_within(&mut child, WAIT).code(), Some(1));
    assert_eq!(
        err.join().unwrap(),
        format!("[wmux-mcp-shim] closed before ack\n{}", install.no_bundle_line())
    );
}

/// `--bot*` always takes the full bundle, broker or not: the broker hosts no
/// bot surface.
#[test]
fn bot_arguments_always_take_the_full_bundle() {
    let sb = Sandbox::new();
    sb.write_token("tok");
    let Some(install) = Install::new(&sb, Layout::Marked) else {
        return;
    };
    let listener = stub::bind(&sb.pipe());
    let mut child = spawn(&mut install.shim(&sb, &["--bot=nobody"])).expect("spawn shim");
    let out = lines(child.stdout.take().unwrap());
    let mut stdin = child.stdin.take().unwrap();
    serves(&mut stdin, &out, false);
    #[cfg(unix)]
    assert!(!listener.has_pending(), "the shim dialled the broker in bot mode");
    #[cfg(windows)]
    let _ = &listener;
    drop(stdin);
    let _ = wait_within(&mut child, WAIT);
}

const STUB_INITIALIZED: &str = r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{},"serverInfo":{"name":"stub","version":"0"}}}"#;

/// The error a call in flight gets when the broker goes away.
fn may_have_run(id: &str) -> String {
    format!(
        "{{\"jsonrpc\":\"2.0\",\"id\":{id},\"error\":{{\"code\":-32000,\"message\":\"The wmux MCP broker stopped \
         while this call was in flight, so it may have run. It was not retried. Do not assume it did not run: \
         check its effect before you repeat it. Later calls go to a new wmux MCP server.\"}}}}"
    )
}

/// A stub broker that hosts the session, answers initialize, takes
/// `initialized` and a tools/call it never answers, then goes away.
fn initialize_then_drop_with_a_call_in_flight(stdin: &mut impl Write, out: &Receiver<String>, conn: stub::Conn) {
    initialize_with_then_drop(INITIALIZE, stdin, out, conn);
}

/// As above, with the host's `initialize` line given.
fn initialize_with_then_drop(init: &str, stdin: &mut impl Write, out: &Receiver<String>, mut conn: stub::Conn) {
    read_line(&mut conn);
    ack(&mut conn);
    writeln!(stdin, "{init}").unwrap();
    assert_eq!(read_line(&mut conn), format!("{init}\n"));
    writeln!(conn, "{STUB_INITIALIZED}").unwrap();
    assert_eq!(out.recv_timeout(WAIT).expect("the initialize reply"), STUB_INITIALIZED);
    writeln!(stdin, r#"{{"jsonrpc":"2.0","method":"notifications/initialized"}}"#).unwrap();
    writeln!(stdin, r#"{{"jsonrpc":"2.0","id":"call-2","method":"tools/call","params":{{"name":"workspace_list","arguments":{{}}}}}}"#).unwrap();
    read_line(&mut conn);
    read_line(&mut conn);
    drop(conn);
}

/// A stub wmux main pipe in the sandbox: every RPC line the bundle sends, each
/// refused.
#[cfg(unix)]
fn main_pipe_stub(sb: &Sandbox) -> Receiver<String> {
    use std::os::unix::net::UnixListener;
    let listener = UnixListener::bind(sb.home.join(format!(".wmux{}.sock", sb.suffix))).expect("bind stub main pipe");
    let (tx, rx) = channel();
    std::thread::spawn(move || {
        for conn in listener.incoming() {
            let Ok(conn) = conn else { break };
            let tx = tx.clone();
            std::thread::spawn(move || {
                let Ok(mut reply) = conn.try_clone() else { return };
                for line in BufReader::new(conn).lines() {
                    let Ok(line) = line else { break };
                    // The envelope's id, as it is spelled (a string or a number).
                    let id = line
                        .split_once(r#""id":"#)
                        .map(|(_, rest)| rest.split([',', '}']).next().unwrap_or("null").to_string())
                        .unwrap_or_else(|| "null".into());
                    // Recorded before the reply, so it is in by the time the
                    // tool call that sent it answers the host.
                    if tx.send(line).is_err() {
                        break;
                    }
                    let _ = writeln!(reply, r#"{{"id":{id},"ok":false,"error":"stub"}}"#);
                }
            });
        }
    });
    rx
}

/// After the ack a drop hands the session to a bundle child: the call in
/// flight gets an error and is not sent again, the bundle gets the cached
/// initialize (its reply never reaches the host) and serves the next call.
#[test]
fn a_drop_after_the_ack_hands_the_session_to_a_bundle_child() {
    let sb = Sandbox::new();
    sb.write_token("tok");
    let Some(install) = Install::new(&sb, Layout::Marked) else {
        return;
    };
    #[cfg(unix)]
    let rpc = main_pipe_stub(&sb);
    let listener = stub::bind(&sb.pipe());
    let mut child = spawn(&mut install.shim(&sb, &[])).expect("spawn shim");
    let err = collect(child.stderr.take().unwrap());
    let out = lines(child.stdout.take().unwrap());
    let mut stdin = child.stdin.take().unwrap();
    initialize_then_drop_with_a_call_in_flight(&mut stdin, &out, listener.accept(WAIT));
    assert_eq!(out.recv_timeout(WAIT).expect("the error"), may_have_run(r#""call-2""#));
    writeln!(stdin, r#"{{"jsonrpc":"2.0","id":3,"method":"tools/list"}}"#).unwrap();
    let next = out.recv_timeout(Duration::from_secs(30)).expect("the bundle's reply");
    assert!(next.contains(r#""id":3"#) && next.contains(r#""tools":["#), "{next}");
    // The bundle took the host's identity from the replayed initialize before
    // the host's next call reached it: that call's RPC carries the name.
    #[cfg(unix)]
    {
        writeln!(
            stdin,
            r#"{{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{{"name":"workspace_list","arguments":{{}}}}}}"#
        )
        .unwrap();
        let reply = recv_line_with(&out, r#""id":4"#);
        assert!(reply.contains(r#""result""#), "{reply}");
        let sent: Vec<String> = rpc.try_iter().collect();
        let list = sent
            .iter()
            .find(|l| l.contains(r#""method":"workspace.list""#))
            .unwrap_or_else(|| panic!("no workspace.list RPC in {sent:?}"));
        assert!(list.contains(r#""clientName":"native-shim-e2e""#), "{list}");
    }
    drop(stdin);
    assert_eq!(wait_within(&mut child, WAIT).code(), Some(0));
    ends(&out);
    let err = err.join().unwrap();
    assert!(
        err.starts_with(
            "[wmux-mcp-shim] broker connection closed\n[wmux-mcp-shim] running the full server for the rest of the session\n"
        ),
        "{err}"
    );
}

/// A full server that refuses the replayed initialize (here one the stub broker
/// took though it lacks the required fields) cannot take the session: the shim
/// ends it with 1, as a broker loss did before, and nothing reaches the host
/// after the error for the call in flight.
#[test]
fn a_full_server_that_refuses_the_replayed_initialize_ends_the_session_with_1() {
    let sb = Sandbox::new();
    sb.write_token("tok");
    let Some(install) = Install::new(&sb, Layout::Marked) else {
        return;
    };
    let listener = stub::bind(&sb.pipe());
    let mut child = spawn(&mut install.shim(&sb, &[])).expect("spawn shim");
    let err = collect(child.stderr.take().unwrap());
    let out = lines(child.stdout.take().unwrap());
    let mut stdin = child.stdin.take().unwrap();
    let bad = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#;
    initialize_with_then_drop(bad, &mut stdin, &out, listener.accept(WAIT));
    assert_eq!(out.recv_timeout(WAIT).expect("the error"), may_have_run(r#""call-2""#));
    assert_eq!(wait_within(&mut child, Duration::from_secs(30)).code(), Some(1));
    ends(&out);
    let err = err.join().unwrap();
    assert!(
        err.contains("[wmux-mcp-shim] cannot start the full bundle: it refused the session's initialize\n"),
        "{err}"
    );
}

/// With no bundle to hand over to, the calls in flight still get their error,
/// then the shim exits 1.
#[test]
fn a_drop_after_the_ack_with_no_bundle_answers_what_was_in_flight_and_exits_1() {
    let sb = Sandbox::new();
    sb.write_token("tok");
    let lone = Install::new(&sb, Layout::Lone).expect("a lone binary");
    let listener = stub::bind(&sb.pipe());
    let mut child = spawn(&mut lone.shim(&sb, &[])).expect("spawn shim");
    let err = collect(child.stderr.take().unwrap());
    let out = lines(child.stdout.take().unwrap());
    let mut stdin = child.stdin.take().unwrap();
    initialize_then_drop_with_a_call_in_flight(&mut stdin, &out, listener.accept(WAIT));
    assert_eq!(out.recv_timeout(WAIT).expect("the error"), may_have_run(r#""call-2""#));
    assert_eq!(wait_within(&mut child, WAIT).code(), Some(1));
    ends(&out);
    assert_eq!(
        err.join().unwrap(),
        format!("[wmux-mcp-shim] broker connection closed\n{}", lone.no_bundle_line())
    );
}

/// A refusal longer than one read (the ack reader takes 1 KiB at a time),
/// written in one go with the connection closed right after: the second read
/// comes after the close. Nothing may stand between the reads that fails on a
/// closed socket (macOS refuses setsockopt then, though the rest of the line is
/// still buffered), so it is a refusal and an exit 1, not a fallback.
#[test]
fn a_refusal_longer_than_one_read_survives_the_close() {
    let reason = "x".repeat(1500);
    for round in 0..10 {
        let sb = Sandbox::new();
        sb.write_token("tok");
        let lone = Install::new(&sb, Layout::Lone).expect("a lone binary");
        let listener = stub::bind(&sb.pipe());
        let mut child = spawn(&mut lone.shim(&sb, &[])).expect("spawn shim");
        let err = collect(child.stderr.take().unwrap());
        let mut conn = listener.accept(WAIT);
        read_line(&mut conn);
        let line = format!("{{\"wmuxBroker\":1,\"ok\":false,\"error\":\"{reason}\"}}\n");
        conn.write_all(line.as_bytes()).unwrap();
        drop(conn);
        assert_eq!(wait_within(&mut child, WAIT).code(), Some(1), "round {round}");
        assert_eq!(
            err.join().unwrap(),
            format!("[wmux-mcp-shim] broker refused the session: {reason}\n"),
            "round {round}"
        );
    }
}

/// The first absolute PATH entry holding an executable node wins. Empty
/// entries, `.` and relative entries name the working directory and are
/// skipped even when it holds a node.
#[cfg(unix)]
#[test]
fn node_comes_from_an_absolute_path_entry_only() {
    use std::os::unix::fs::PermissionsExt;
    let real = std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
        .filter(|d| d.is_absolute())
        .map(|d| d.join("node"))
        .find(|n| n.is_file())
        .expect("node on PATH");
    let sb = Sandbox::new();
    sb.write_token("tok");
    let Some(install) = Install::new(&sb, Layout::Marked) else {
        return;
    };
    // A working directory whose own node, and rel/node, would betray a
    // relative lookup: they leave a mark and exit 7.
    let cwd = sb.home.join("cwd");
    let mark = sb.home.join("fake-node-ran");
    let fake = format!("#!/bin/sh\ntouch '{}'\nexit 7\n", mark.display());
    std::fs::create_dir_all(cwd.join("rel")).unwrap();
    let writing = writing_executables();
    for node in [cwd.join("node"), cwd.join("rel").join("node")] {
        std::fs::write(&node, &fake).unwrap();
        std::fs::set_permissions(&node, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    drop(writing);
    let path = format!(":.::rel:{}:", real.parent().unwrap().display());
    let mut child = spawn(
        install
            .shim(&sb, &["--bot=nobody"])
            .current_dir(&cwd)
            .env("PATH", &path),
    )
    .expect("spawn shim");
    let out = lines(child.stdout.take().unwrap());
    let mut stdin = child.stdin.take().unwrap();
    serves(&mut stdin, &out, false);
    assert!(!mark.exists(), "a node from the working directory ran");
    assert!(ps_command(child.id()).starts_with("node "));
    drop(stdin);
    let _ = wait_within(&mut child, WAIT);

    // With no absolute entry holding node there is none, whatever the
    // working directory holds.
    let out = output(
        install
            .shim(&sb, &["--bot=nobody"])
            .current_dir(&cwd)
            .env("PATH", ":.::rel:")
            .stdin(Stdio::null()),
    )
    .expect("run shim");
    assert_eq!(out.status.code(), Some(1));
    assert_eq!(
        String::from_utf8_lossy(&out.stderr),
        "[wmux-mcp-shim] cannot start the full bundle: no node on PATH\n"
    );
    assert!(!mark.exists(), "a node from the working directory ran");
    for f in [cwd.join("node"), cwd.join("rel").join("node")] {
        let _ = std::fs::remove_file(f);
    }
    let _ = std::fs::remove_dir(cwd.join("rel"));
    let _ = std::fs::remove_dir(&cwd);
}
