use super::conn::{Conn, ReadResult, END_DRAIN_LIMIT};
use super::listener::{Instances, ListenError, Listener, AT_CAP_WAIT};
use super::peer::ppid_rule;
use super::security::{
    current_user, open_token, owner_is_user, owner_only_sddl, pipe_owner_verdict, token_elevated,
    token_integrity_rid, OwnerVerdict, SecurityDescriptor,
};
use super::sys::*;
use super::token::{
    impersonating_guard, thread_token_error, TokenFacts, CLOSED, IMPERSONATION_FAILED, NO_READ_YET,
    TOKEN_UNREADABLE,
};
use super::{worker_count, Notify};
use std::ffi::c_void;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::{channel, Receiver};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

const GENERIC_READ: u32 = 0x8000_0000;
const GENERIC_WRITE: u32 = 0x4000_0000;
const HANDLE_FLAG_INHERIT: u32 = 1;
const DACL_SECURITY_INFORMATION: u32 = 4;
const SE_DACL_PROTECTED: u16 = 0x1000;
const ACL_SIZE_INFORMATION_CLASS: u32 = 2;
const ACCESS_ALLOWED_ACE_TYPE: u8 = 0;
const MEDIUM_RID: u32 = 0x2000;
const LABEL_SECURITY_INFORMATION: u32 = 0x10;
const SYSTEM_MANDATORY_LABEL_ACE_TYPE: u8 = 0x11;
const SYSTEM_MANDATORY_LABEL_NO_WRITE_UP: u32 = 0x1;
const SYSTEM_MANDATORY_LABEL_NO_READ_UP: u32 = 0x2;
const TOKEN_DUPLICATE: u32 = 0x0002;
const MAXIMUM_ALLOWED: u32 = 0x0200_0000;
const SECURITY_IMPERSONATION: u32 = 2;
const TOKEN_IMPERSONATION: u32 = 2;
const SE_GROUP_INTEGRITY: u32 = 0x20;

#[repr(C)]
#[derive(Default)]
struct AclSizeInformation {
    ace_count: u32,
    bytes_in_use: u32,
    bytes_free: u32,
}

#[link(name = "kernel32")]
extern "system" {
    fn GetHandleInformation(handle: Handle, flags: *mut u32) -> Bool;
}

#[link(name = "advapi32")]
extern "system" {
    fn GetSecurityDescriptorControl(
        descriptor: *const c_void,
        control: *mut u16,
        revision: *mut u32,
    ) -> Bool;
    fn GetAclInformation(acl: *const c_void, info: *mut c_void, len: u32, class: u32) -> Bool;
    fn GetAce(acl: *const c_void, index: u32, ace: *mut *mut c_void) -> Bool;
    fn ConvertStringSidToSidW(sid: *const u16, out: *mut *mut c_void) -> Bool;
    fn DuplicateTokenEx(
        existing: Handle,
        access: u32,
        attributes: *const c_void,
        impersonation_level: u32,
        token_type: u32,
        token: *mut Handle,
    ) -> Bool;
    fn SetTokenInformation(token: Handle, class: u32, info: *const c_void, len: u32) -> Bool;
    fn ImpersonateLoggedOnUser(token: Handle) -> Bool;
    fn ImpersonateSelf(level: u32) -> Bool;
}

/// The I/O tests share the global worker count: run them one at a time.
fn serial() -> MutexGuard<'static, ()> {
    static LOCK: Mutex<()> = Mutex::new(());
    LOCK.lock().unwrap_or_else(|p| p.into_inner())
}

/// Set in the child process that [`ran_in_own_process`] starts.
const OWN_PROCESS_ENV: &str = "WMUX_PIPE_LISTENER_TEST_OWN_PROCESS";
/// The start of the line a handle count test prints in its own process.
const HANDLE_COUNT_MARKER: &str = "handle count";

/// Handle count tests compare the process-wide count before and after many
/// rounds, but cargo runs the crate's other tests on parallel threads of the
/// same process, and their handles land in that count. So such a test runs
/// again in a child process of this test binary that runs it alone.
///
/// Returns true in the parent once the child passed (the test is done), and
/// false in the child, which then runs the test body.
fn ran_in_own_process(test: &str) -> bool {
    if std::env::var_os(OWN_PROCESS_ENV).is_some() {
        return false;
    }
    // libtest names a test by its module path without the crate name.
    let module = module_path!()
        .split_once("::")
        .map_or(module_path!(), |(_, path)| path);
    let output = Command::new(std::env::current_exe().unwrap())
        .args([
            &format!("{module}::{test}"),
            "--exact",
            "--nocapture",
            "--test-threads=1",
        ])
        .env(OWN_PROCESS_ENV, "1")
        .stdin(Stdio::null())
        .output()
        .expect("start the test binary");
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    // A filter that matches no test exits 0: the marker proves the test ran.
    // libtest may print "test <name> ... " ahead of it on the same line.
    let prefix = format!("{HANDLE_COUNT_MARKER} {test}:");
    let marker = stdout
        .lines()
        .find_map(|line| line.find(&prefix).map(|at| &line[at..]));
    assert!(
        output.status.success() && marker.is_some(),
        "{test} in its own process: {}\n{stdout}\n{stderr}",
        output.status
    );
    println!("{}", marker.unwrap());
    true
}

/// Prints the counts in the child, for the parent and the CI log.
fn report_handle_counts(test: &str, before: u32, after: u32) {
    println!("{HANDLE_COUNT_MARKER} {test}: {before} -> {after}");
}

fn pipe_name() -> String {
    static NEXT: AtomicU32 = AtomicU32::new(0);
    format!(
        r"\\.\pipe\wmux-pipe-listener-test-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    )
}

fn notifier() -> (Notify, Receiver<()>) {
    let (tx, rx) = channel();
    let tx = Mutex::new(tx);
    (
        Arc::new(move || {
            let _ = tx.lock().unwrap().send(());
        }),
        rx,
    )
}

fn wait_until(what: &str, mut done: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !done() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(2));
    }
}

fn accept(listener: &Listener) -> Arc<Conn> {
    let mut conn = None;
    wait_until("an accepted conn", || {
        conn = listener.take_accepted();
        conn.is_some()
    });
    conn.unwrap()
}

struct Client(OwnedHandle);

impl Client {
    fn try_open(name: &str) -> Result<Self, u32> {
        let name = wide(name);
        // SAFETY: NUL-terminated name; synchronous (non-overlapped) handle.
        let raw = unsafe {
            CreateFileW(
                name.as_ptr(),
                GENERIC_READ | GENERIC_WRITE,
                0,
                std::ptr::null(),
                OPEN_EXISTING,
                0,
                std::ptr::null_mut(),
            )
        };
        OwnedHandle::from_raw(raw).map(Self).ok_or_else(last_error)
    }
    fn open(name: &str) -> Self {
        Self::try_open(name).unwrap_or_else(|code| panic!("CreateFileW failed ({code})"))
    }
    fn write_all(&self, bytes: &[u8]) {
        let mut n = 0;
        // SAFETY: a synchronous write of a live slice.
        let ok = unsafe {
            WriteFile(
                self.0.raw(),
                bytes.as_ptr(),
                bytes.len() as u32,
                &mut n,
                std::ptr::null_mut(),
            )
        };
        assert!(
            ok != 0 && n as usize == bytes.len(),
            "client write failed ({})",
            last_error()
        );
    }
    /// Ok(bytes) or Err(win32 error).
    fn read(&self, max: usize) -> Result<Vec<u8>, u32> {
        let mut buf = vec![0u8; max];
        let mut n = 0;
        // SAFETY: a synchronous read into a live buffer.
        let ok = unsafe {
            ReadFile(
                self.0.raw(),
                buf.as_mut_ptr(),
                max as u32,
                &mut n,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 {
            return Err(last_error());
        }
        buf.truncate(n as usize);
        Ok(buf)
    }
    /// Reads until the server end is closed; asserts it ends in a broken pipe.
    fn read_to_end(&self, chunk: usize, pause: Duration) -> Vec<u8> {
        let mut all = Vec::new();
        loop {
            match self.read(chunk) {
                Ok(bytes) => all.extend(bytes),
                Err(code) => {
                    assert_eq!(code, ERROR_BROKEN_PIPE, "client read ended with {code}");
                    return all;
                }
            }
            std::thread::sleep(pause);
        }
    }
}

/// Opens once the listening instance accepts clients again.
fn open_eventually(name: &str) -> Client {
    let mut client = None;
    wait_until("a listening instance", || {
        client = Client::try_open(name).ok();
        client.is_some()
    });
    client.unwrap()
}

/// Whether a client's read ends because the server end let it go.
fn client_end(client: &Client) -> bool {
    matches!(
        client.read(16).err(),
        Some(ERROR_BROKEN_PIPE | ERROR_PIPE_NOT_CONNECTED)
    )
}

fn pattern(len: usize) -> Vec<u8> {
    (0..len).map(|i| (i * 31 % 251) as u8).collect()
}

/// Reads from a conn until `len` bytes arrived.
fn read_exact(conn: &Conn, len: usize) -> Vec<u8> {
    let mut all = Vec::new();
    while all.len() < len {
        conn.request_read(64 * 1024);
        let mut result = None;
        wait_until("a read", || {
            result = conn.take_read();
            result.is_some()
        });
        match result.unwrap() {
            ReadResult::Data(bytes) => all.extend(bytes),
            ReadResult::Eof => panic!("eof after {} bytes", all.len()),
        }
    }
    all
}

#[test]
fn sddl_names_the_user_as_owner_and_grants_only_user_and_system() {
    assert_eq!(
        owner_only_sddl("S-1-5-21-1-2-3-1001"),
        "O:S-1-5-21-1-2-3-1001D:P(A;;GA;;;S-1-5-21-1-2-3-1001)(A;;GA;;;SY)S:(ML;;NWNR;;;ME)"
    );
    let sid = current_user().unwrap().to_sddl_string().unwrap();
    assert!(sid.starts_with("S-1-"), "{sid}");
}

#[test]
fn created_pipe_has_a_protected_two_entry_dacl_owned_by_the_user() {
    let _serial = serial();
    let name = pipe_name();
    let (notify, _rx) = notifier();
    let listener = Listener::bind(&name, 4, notify).unwrap();
    let client = Client::open(&name);
    let user = current_user().unwrap();
    let mut owner = std::ptr::null_mut();
    let mut dacl = std::ptr::null_mut();
    let mut sacl: *mut c_void = std::ptr::null_mut();
    let mut descriptor = std::ptr::null_mut();
    // SAFETY: out-pointers into the returned descriptor, freed below.
    unsafe {
        let status = GetSecurityInfo(
            client.0.raw(),
            SE_KERNEL_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION,
            &mut owner,
            std::ptr::null_mut(),
            &mut dacl,
            &mut sacl,
            &mut descriptor,
        );
        assert_eq!(status, 0, "GetSecurityInfo");
        assert!(EqualSid(owner, user.as_ptr()) != 0, "owner is the user");
        let (mut control, mut revision) = (0u16, 0u32);
        assert!(GetSecurityDescriptorControl(descriptor, &mut control, &mut revision) != 0);
        assert!(control & SE_DACL_PROTECTED != 0, "DACL is protected");
        let mut size = AclSizeInformation::default();
        assert!(
            GetAclInformation(
                dacl,
                (&mut size as *mut AclSizeInformation).cast(),
                std::mem::size_of::<AclSizeInformation>() as u32,
                ACL_SIZE_INFORMATION_CLASS,
            ) != 0
        );
        assert_eq!(size.ace_count, 2);
        let system_text = wide("S-1-5-18");
        let mut system = std::ptr::null_mut();
        assert!(ConvertStringSidToSidW(system_text.as_ptr(), &mut system) != 0);
        let mut sids = Vec::new();
        for index in 0..2 {
            let mut ace: *mut c_void = std::ptr::null_mut();
            assert!(GetAce(dacl, index, &mut ace) != 0);
            assert_eq!(*(ace as *const u8), ACCESS_ALLOWED_ACE_TYPE);
            // ACCESS_ALLOWED_ACE: header (4 bytes), mask (4 bytes), then the SID.
            sids.push((ace as *const u8).add(8) as *const c_void);
        }
        assert!(
            sids.iter().any(|&sid| EqualSid(sid, user.as_ptr()) != 0),
            "user ACE"
        );
        assert!(
            sids.iter().any(|&sid| EqualSid(sid, system) != 0),
            "SYSTEM ACE"
        );
        // The mandatory label: one SYSTEM_MANDATORY_LABEL_ACE, Medium, NW|NR.
        assert!(!sacl.is_null(), "a mandatory label is present");
        let mut size = AclSizeInformation::default();
        assert!(
            GetAclInformation(
                sacl,
                (&mut size as *mut AclSizeInformation).cast(),
                std::mem::size_of::<AclSizeInformation>() as u32,
                ACL_SIZE_INFORMATION_CLASS,
            ) != 0
        );
        assert_eq!(size.ace_count, 1);
        let mut ace: *mut c_void = std::ptr::null_mut();
        assert!(GetAce(sacl, 0, &mut ace) != 0);
        assert_eq!(*(ace as *const u8), SYSTEM_MANDATORY_LABEL_ACE_TYPE);
        let mask = *((ace as *const u8).add(4) as *const u32);
        assert_eq!(
            mask,
            SYSTEM_MANDATORY_LABEL_NO_WRITE_UP | SYSTEM_MANDATORY_LABEL_NO_READ_UP
        );
        let medium_text = wide("S-1-16-8192");
        let mut medium = std::ptr::null_mut();
        assert!(ConvertStringSidToSidW(medium_text.as_ptr(), &mut medium) != 0);
        assert!(
            EqualSid((ace as *const u8).add(8) as *const c_void, medium) != 0,
            "the label is Medium"
        );
        LocalFree(medium);
        LocalFree(system);
        LocalFree(descriptor);
    }
    drop(client);
    listener.close_and_join();
}

/// Runs `f` on a thread impersonating this user at Low integrity.
fn at_low_integrity<R: Send + 'static>(f: impl FnOnce() -> R + Send + 'static) -> R {
    std::thread::spawn(move || {
        // SAFETY: token calls on handles owned here; the impersonation is
        // undone before the thread ends.
        unsafe {
            let mut own: Handle = std::ptr::null_mut();
            assert!(
                OpenProcessToken(GetCurrentProcess(), TOKEN_DUPLICATE | TOKEN_QUERY, &mut own) != 0
            );
            let own = OwnedHandle::from_raw(own).unwrap();
            let mut low: Handle = std::ptr::null_mut();
            assert!(
                DuplicateTokenEx(
                    own.raw(),
                    MAXIMUM_ALLOWED,
                    std::ptr::null(),
                    SECURITY_IMPERSONATION,
                    TOKEN_IMPERSONATION,
                    &mut low,
                ) != 0
            );
            let low = OwnedHandle::from_raw(low).unwrap();
            let low_text = wide("S-1-16-4096");
            let mut low_sid = std::ptr::null_mut();
            assert!(ConvertStringSidToSidW(low_text.as_ptr(), &mut low_sid) != 0);
            let label = SidAndAttributes {
                sid: low_sid,
                attributes: SE_GROUP_INTEGRITY,
            };
            let set = SetTokenInformation(
                low.raw(),
                TOKEN_INTEGRITY_LEVEL_CLASS,
                (&label as *const SidAndAttributes).cast(),
                std::mem::size_of::<SidAndAttributes>() as u32 + GetLengthSid(low_sid),
            );
            assert!(
                set != 0,
                "lowering the integrity level failed ({})",
                last_error()
            );
            assert!(ImpersonateLoggedOnUser(low.raw()) != 0);
            let result = f();
            assert!(RevertToSelf() != 0);
            LocalFree(low_sid);
            result
        }
    })
    .join()
    .unwrap()
}

/// Opens `name` for read at Low integrity; Err carries the Win32 error.
fn open_for_read_at_low_integrity(name: &str) -> Result<(), u32> {
    let wide_name = wide(name);
    at_low_integrity(move || {
        // SAFETY: NUL-terminated name; the handle is owned at once.
        let raw = unsafe {
            CreateFileW(
                wide_name.as_ptr(),
                GENERIC_READ,
                0,
                std::ptr::null(),
                OPEN_EXISTING,
                0,
                std::ptr::null_mut(),
            )
        };
        OwnedHandle::from_raw(raw).map(drop).ok_or_else(last_error)
    })
}

/// The Medium label keeps a Low-integrity process of the same user out,
/// even read-only. Without a label the same open succeeds (the control).
#[test]
fn a_low_integrity_client_cannot_open_the_pipe_for_read() {
    let _serial = serial();
    let name = pipe_name();
    let (notify, _rx) = notifier();
    let listener = Listener::bind(&name, 4, notify).unwrap();
    assert_eq!(
        open_for_read_at_low_integrity(&name).err(),
        Some(ERROR_ACCESS_DENIED)
    );
    assert!(listener.take_accepted().is_none());
    listener.close_and_join();

    // Control: the same DACL with no label admits the Low-integrity read.
    let user = current_user().unwrap().to_sddl_string().unwrap();
    let unlabeled = super::security::SecurityDescriptor::from_sddl(&format!(
        "O:{user}D:P(A;;GA;;;{user})(A;;GA;;;SY)"
    ))
    .unwrap();
    let control_name = pipe_name();
    let wide_name = wide(&control_name);
    let attributes = unlabeled.attributes();
    // SAFETY: NUL-terminated name; attributes point at a live descriptor.
    let control = OwnedHandle::from_raw(unsafe {
        CreateNamedPipeW(
            wide_name.as_ptr(),
            PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
            PIPE_TYPE_BYTE | PIPE_REJECT_REMOTE_CLIENTS,
            1,
            0,
            0,
            0,
            &attributes,
        )
    })
    .unwrap();
    assert_eq!(open_for_read_at_low_integrity(&control_name), Ok(()));
    drop(control);
}

#[test]
fn a_second_listener_on_the_same_name_fails_with_eaddrinuse() {
    let _serial = serial();
    let name = pipe_name();
    let (notify, _rx) = notifier();
    let first = Listener::bind(&name, 4, notify.clone()).unwrap();
    match Listener::bind(&name, 4, notify) {
        Err(ListenError::AddressInUse(message)) => assert!(message.starts_with("EADDRINUSE")),
        Err(other) => panic!("unexpected error: {other}"),
        Ok(_) => panic!("second listener bound"),
    }
    first.close_and_join();
}

#[test]
fn instance_handles_are_not_inheritable() {
    let _serial = serial();
    let instances = Instances::new(&pipe_name(), 2).unwrap();
    let first = instances.create().unwrap();
    let second = instances.create().unwrap();
    for instance in [&first, &second] {
        let mut flags = u32::MAX;
        // SAFETY: writes one u32.
        assert!(unsafe { GetHandleInformation(instance.raw(), &mut flags) } != 0);
        assert_eq!(flags & HANDLE_FLAG_INHERIT, 0);
    }
}

#[test]
fn self_connect_reports_this_process_as_the_peer() {
    let _serial = serial();
    let name = pipe_name();
    let (notify, _rx) = notifier();
    let listener = Listener::bind(&name, 4, notify).unwrap();
    let client = Client::open(&name);
    let conn = accept(&listener);
    let peer = conn.peer().clone();
    assert_eq!(peer.pid, std::process::id());
    assert!(peer.same_session);
    assert_eq!(peer.same_user, Some(true));
    assert!(peer.integrity_rid.unwrap() >= MEDIUM_RID, "{peer:?}");
    assert_eq!(peer.reason, None);
    assert!(peer.created > 0.0);
    let parent = crate::process_table::snapshot(false)
        .unwrap()
        .into_iter()
        .find(|row| row.pid == std::process::id())
        .map(|row| row.ppid);
    assert!(
        peer.ppid.is_none() || peer.ppid == parent,
        "{peer:?} vs {parent:?}"
    );

    // Bytes round-trip both ways.
    client.write_all(b"hello\n");
    assert_eq!(read_exact(&conn, 6), b"hello\n");
    let id = conn.write(b"world\n".to_vec());
    wait_until("the write", || conn.take_written().contains(&id));
    assert_eq!(client.read(64).unwrap(), b"world\n");
    assert_eq!(conn.error(), None);

    // The client closing reads as EOF.
    drop(client);
    conn.request_read(1024);
    let mut result = None;
    wait_until("eof", || {
        result = conn.take_read();
        result.is_some()
    });
    assert_eq!(result, Some(ReadResult::Eof));
    conn.destroy_and_join();
    assert!(conn.closed());
    listener.close_and_join();
}

#[test]
fn ppid_needs_a_live_parent_created_no_later_than_the_child() {
    assert!(ppid_rule(true, 100, 200));
    assert!(ppid_rule(true, 200, 200));
    assert!(
        !ppid_rule(true, 201, 200),
        "a parent created after the child is a reused pid"
    );
    assert!(
        !ppid_rule(false, 100, 200),
        "an exited parent is not reported"
    );
}

#[test]
fn clients_past_the_instance_cap_wait_for_a_slot() {
    let _serial = serial();
    let name = pipe_name();
    let (notify, _rx) = notifier();
    let listener = Listener::bind(&name, 2, notify).unwrap();
    let first_client = Client::open(&name);
    let first = accept(&listener);
    let _second_client = Client::open(&name);
    let second = accept(&listener);
    // At the cap the listening instance still takes one client, which waits
    // unaccepted; past it the name is busy.
    let third_client = Client::open(&name);
    std::thread::sleep(Duration::from_millis(100));
    assert!(listener.take_accepted().is_none(), "accepted past the cap");
    assert_eq!(Client::try_open(&name).err(), Some(ERROR_PIPE_BUSY));
    // After AT_CAP_WAIT the waiting client is disconnected unserved.
    let started = Instant::now();
    let ended = client_end(&third_client);
    assert!(started.elapsed() >= AT_CAP_WAIT - Duration::from_millis(200));
    assert!(ended, "the waiting client was not disconnected");
    assert!(listener.take_accepted().is_none());
    // The same instance listens again: the next client waits, and is
    // accepted once a conn closes.
    let _fourth_client = open_eventually(&name);
    first.destroy_and_join();
    drop(first_client);
    let third = accept(&listener);
    assert_eq!(third.peer().pid, std::process::id());
    second.destroy_and_join();
    third.destroy_and_join();
    listener.close_and_join();
}

/// While a listener runs, its name always exists: a create of the name as a
/// first instance fails throughout, at the cap and as conns come and go.
#[test]
fn the_name_never_disappears_while_listening() {
    let _serial = serial();
    let name = pipe_name();
    let (notify, _rx) = notifier();
    let listener = Listener::bind(&name, 1, notify).unwrap();
    let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let probe_stop = stop.clone();
    let probe_name = wide(&name);
    let probe = std::thread::spawn(move || {
        let (mut attempts, mut created) = (0u32, 0u32);
        while !probe_stop.load(Ordering::Acquire) {
            // SAFETY: NUL-terminated name; default security.
            let raw = unsafe {
                CreateNamedPipeW(
                    probe_name.as_ptr(),
                    PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
                    PIPE_TYPE_BYTE,
                    1,
                    0,
                    0,
                    0,
                    std::ptr::null(),
                )
            };
            attempts += 1;
            if OwnedHandle::from_raw(raw).is_some() {
                created += 1;
            }
        }
        (attempts, created)
    });
    for _ in 0..20 {
        let client = Client::open(&name);
        let conn = accept(&listener);
        // At the cap (1): a second client waits on the listening instance.
        let waiting = Client::open(&name);
        conn.destroy_and_join();
        drop(client);
        let next = accept(&listener);
        drop(waiting);
        next.destroy_and_join();
    }
    // A client over the cap is disconnected after AT_CAP_WAIT, and the
    // instance listens again.
    let client = Client::open(&name);
    let conn = accept(&listener);
    let waiting = Client::open(&name);
    assert!(
        client_end(&waiting),
        "the waiting client was not disconnected"
    );
    let again = open_eventually(&name);
    conn.destroy_and_join();
    drop(client);
    accept(&listener).destroy_and_join();
    drop(again);
    stop.store(true, Ordering::Release);
    let (attempts, created) = probe.join().unwrap();
    assert!(attempts > 0);
    assert_eq!(
        created, 0,
        "the name was absent {created} of {attempts} times"
    );
    listener.close_and_join();
}

/// An ended conn whose client never reads gives up after END_DRAIN_LIMIT:
/// it cancels the write, closes and reports why.
#[test]
fn end_gives_up_on_a_client_that_never_reads() {
    let _serial = serial();
    wait_until("idle workers", || worker_count() == 0);
    let name = pipe_name();
    let (notify, _rx) = notifier();
    let listener = Listener::bind(&name, 4, notify).unwrap();
    let client = Client::open(&name);
    let conn = accept(&listener);
    let id = conn.write(pattern(200 * 1000));
    conn.end();
    let started = Instant::now();
    wait_until("the bounded close", || conn.closed());
    assert!(started.elapsed() >= END_DRAIN_LIMIT - Duration::from_millis(100));
    // A canceled write is an error, never reported as written.
    assert!(!conn.take_written().contains(&id));
    let error = conn.error().unwrap();
    assert!(error.contains("read none"), "{error}");
    drop(client);
    listener.close_and_join();
    wait_until("every worker to end", || worker_count() == 0);
}

/// END_DRAIN_LIMIT is an idle limit: a client that reads slowly but
/// steadily for longer than the limit still receives every byte.
#[test]
fn end_keeps_a_steady_slow_client_past_the_drain_limit() {
    let _serial = serial();
    let name = pipe_name();
    let (notify, _rx) = notifier();
    let listener = Listener::bind(&name, 4, notify).unwrap();
    let client = Client::open(&name);
    let conn = accept(&listener);
    let data = pattern(400 * 1000);
    conn.write(data.clone());
    conn.end();
    let started = Instant::now();
    let received = client.read_to_end(4096, Duration::from_millis(20));
    assert!(
        started.elapsed() > END_DRAIN_LIMIT,
        "the read was not slow enough"
    );
    assert_eq!(received.len(), data.len());
    assert!(received == data, "bytes differ");
    wait_until("the close", || conn.closed());
    assert_eq!(conn.error(), None);
    listener.close_and_join();
}

/// end() closes after its writes complete; a slow client still reads every
/// byte, then ERROR_BROKEN_PIPE.
fn end_keeps_every_byte(len: usize) {
    let name = pipe_name();
    let (notify, _rx) = notifier();
    let listener = Listener::bind(&name, 4, notify).unwrap();
    let client = Client::open(&name);
    let conn = accept(&listener);
    let data = pattern(len);
    conn.write(data.clone());
    conn.end();
    if len < PIPE_BUFFER_BYTES as usize {
        // Fits the pipe buffer: the server end closes before any read.
        wait_until("the close", || conn.closed());
    }
    let received = client.read_to_end(4096, Duration::from_millis(1));
    assert_eq!(received.len(), data.len());
    assert!(received == data, "bytes differ");
    wait_until("the close", || conn.closed());
    assert_eq!(conn.error(), None);
    listener.close_and_join();
}

#[test]
fn end_with_a_few_kilobytes_keeps_every_byte_for_a_slow_client() {
    let _serial = serial();
    end_keeps_every_byte(6 * 1024);
    end_keeps_every_byte(60 * 1024);
}

#[test]
fn end_with_a_write_larger_than_the_pipe_buffer_keeps_every_byte() {
    let _serial = serial();
    end_keeps_every_byte(200 * 1000);
}

#[test]
fn destroy_during_a_pending_read_joins_the_worker() {
    let _serial = serial();
    wait_until("idle workers", || worker_count() == 0);
    let name = pipe_name();
    let (notify, _rx) = notifier();
    let listener = Listener::bind(&name, 4, notify).unwrap();
    let client = Client::open(&name);
    let conn = accept(&listener);
    conn.request_read(1024);
    // A write that cannot complete: the client never reads.
    conn.write(pattern(512 * 1024));
    std::thread::sleep(Duration::from_millis(20));
    conn.destroy_and_join();
    assert!(conn.closed());
    assert!(conn.error().is_some(), "the canceled write is reported");
    drop(client);
    listener.close_and_join();
    assert_eq!(worker_count(), 0);
}

#[test]
fn a_new_listener_binds_the_name_while_an_old_client_handle_is_open() {
    let _serial = serial();
    let name = pipe_name();
    let (notify, _rx) = notifier();
    let old = Listener::bind(&name, 4, notify.clone()).unwrap();
    let client = Client::open(&name);
    let conn = accept(&old);
    conn.destroy_and_join();
    old.close_and_join();
    let new = Listener::bind(&name, 4, notify).unwrap();
    // The old client sees its instance gone, not the new pipe.
    assert_eq!(client.read(16).err(), Some(ERROR_BROKEN_PIPE));
    let next_client = Client::open(&name);
    let next = accept(&new);
    next_client.write_all(b"x");
    assert_eq!(read_exact(&next, 1), b"x");
    next.destroy_and_join();
    new.close_and_join();
}

#[test]
fn connect_and_disconnect_cycles_return_to_baseline() {
    let test = "connect_and_disconnect_cycles_return_to_baseline";
    if ran_in_own_process(test) {
        return;
    }
    let _serial = serial();
    let name = pipe_name();
    let (notify, _rx) = notifier();
    let listener = Listener::bind(&name, 8, notify).unwrap();
    // Warm up lazily created process state before taking the baseline.
    for _ in 0..3 {
        let client = Client::open(&name);
        accept(&listener).destroy_and_join();
        drop(client);
    }
    let workers = worker_count();
    let handles = process_handle_count();
    for _ in 0..200 {
        std::mem::forget(std::fs::File::open(std::env::current_exe().unwrap()).unwrap()); // TEMP leak
        let client = Client::open(&name);
        let conn = accept(&listener);
        drop(client);
        conn.destroy_and_join();
    }
    assert_eq!(worker_count(), workers);
    let after = process_handle_count();
    report_handle_counts(test, handles, after);
    // A leak over 200 cycles would exceed this.
    assert!(after <= handles + 50, "handles {handles} -> {after}");
    listener.close_and_join();
}

#[test]
fn close_without_join_destroys_untaken_conns_and_ends_every_worker() {
    let _serial = serial();
    wait_until("idle workers", || worker_count() == 0);
    let name = pipe_name();
    let (notify, rx) = notifier();
    let listener = Listener::bind(&name, 4, notify).unwrap();
    let taken_client = Client::open(&name);
    let taken = accept(&listener);
    let _untaken_client = Client::open(&name);
    // The second conn is queued (a wake for it arrives) but never taken.
    wait_until("the second accept", || {
        rx.try_iter().count() > 0 && worker_count() >= 3
    });
    listener.close();
    taken.destroy();
    drop(taken_client);
    wait_until("every worker to end", || worker_count() == 0);
    assert!(taken.closed());
    assert!(listener.take_accepted().is_none());
}

/// Finished conns hold no OS handle while their owners (the JS objects)
/// are still alive: destroy() and end() + EOF both release everything.
#[test]
fn finished_conns_release_their_handles_while_still_referenced() {
    let test = "finished_conns_release_their_handles_while_still_referenced";
    if ran_in_own_process(test) {
        return;
    }
    let _serial = serial();
    wait_until("idle workers", || worker_count() == 0);
    let name = pipe_name();
    let (notify, _rx) = notifier();
    let listener = Listener::bind(&name, 8, notify).unwrap();
    // Warm up lazily created process state before taking the baseline.
    for _ in 0..3 {
        let client = Client::open(&name);
        accept(&listener).destroy_and_join();
        drop(client);
    }
    wait_until("idle accept", || worker_count() == 1);
    let handles = process_handle_count();
    let mut owners = Vec::new();
    for round in 0..100 {
        std::mem::forget(std::fs::File::open(std::env::current_exe().unwrap()).unwrap()); // TEMP leak
        let client = Client::open(&name);
        let conn = accept(&listener);
        if round % 2 == 0 {
            conn.destroy();
        } else {
            conn.end();
            assert_eq!(client.read(16).err(), Some(ERROR_BROKEN_PIPE));
            wait_until("the close", || conn.closed());
        }
        drop(client);
        owners.push(conn);
    }
    wait_until("every conn worker to end", || worker_count() == 1);
    for conn in &owners {
        assert!(conn.closed());
    }
    let after = process_handle_count();
    report_handle_counts(test, handles, after);
    // 100 conns that each kept one handle would exceed this.
    assert!(
        after <= handles + 20,
        "handles {handles} -> {after} with 100 owners alive"
    );
    drop(owners);
    listener.close_and_join();
}

/// A write that fails is never reported by take_written(); error() is set.
#[test]
fn a_failed_write_is_not_reported_as_written() {
    let _serial = serial();
    let name = pipe_name();
    let (notify, _rx) = notifier();
    let listener = Listener::bind(&name, 4, notify).unwrap();
    let client = Client::open(&name);
    let conn = accept(&listener);
    let sent = conn.write(b"before".to_vec());
    wait_until("the first write", || conn.take_written().contains(&sent));
    drop(client);
    let failed = conn.write(b"after the client left".to_vec());
    wait_until("the write error", || conn.error().is_some());
    let error = conn.error().unwrap();
    assert!(error.contains("WriteFile"), "{error}");
    // Later writes are refused at once, also without a report.
    let refused = conn.write(b"more".to_vec());
    std::thread::sleep(Duration::from_millis(50));
    let written = conn.take_written();
    assert!(!written.contains(&failed), "{written:?}");
    assert!(!written.contains(&refused), "{written:?}");
    conn.destroy_and_join();
    listener.close_and_join();
}

/// close() then close_and_join(): the second call still waits for the
/// accept thread (whose handle the first moved to its reaper) and for the
/// untaken conns, so the name is free when it returns.
#[test]
fn close_and_join_after_close_waits_for_the_accept_thread_and_untaken_conns() {
    let _serial = serial();
    wait_until("idle workers", || worker_count() == 0);
    let name = pipe_name();
    let (notify, _rx) = notifier();
    let listener = Listener::bind(&name, 4, notify).unwrap();
    let _client = Client::open(&name);
    wait_until("an accepted conn", || worker_count() >= 2);
    listener.close();
    listener.close_and_join();
    // Untaken conns were destroyed and have closed; the name is released.
    assert!(listener.take_accepted().is_none());
    let (notify, _rx) = notifier();
    let again = Listener::bind(&name, 4, notify).unwrap();
    again.close_and_join();
    wait_until("every worker to end", || worker_count() == 0);
}

// ---- Client token facts (pipe-listener-v2) ----

const LOW_RID: u32 = 0x1000;
const SECURITY_ANONYMOUS: u32 = 0;
const ERROR_INVALID_OWNER: u32 = 1307;

/// This process's (integrity RID, elevated).
fn own_token_facts() -> (u32, bool) {
    // SAFETY: the pseudo handle of this process.
    let token = open_token(unsafe { GetCurrentProcess() }).unwrap();
    (
        token_integrity_rid(token.raw()).unwrap(),
        token_elevated(token.raw()).unwrap(),
    )
}

/// Requests the token facts and waits for the result.
fn token_facts(conn: &Conn) -> TokenFacts {
    conn.request_token_facts();
    let mut facts = None;
    wait_until("the token facts", || {
        facts = conn.take_token_facts();
        facts.is_some()
    });
    facts.unwrap()
}

/// A client opened with the given flags (security quality of service).
fn open_with_flags(name: &str, flags: u32) -> Client {
    let name = wide(name);
    // SAFETY: NUL-terminated name; synchronous handle owned at once.
    let raw = unsafe {
        CreateFileW(
            name.as_ptr(),
            GENERIC_READ | GENERIC_WRITE,
            0,
            std::ptr::null(),
            OPEN_EXISTING,
            flags,
            std::ptr::null_mut(),
        )
    };
    Client(OwnedHandle::from_raw(raw).unwrap_or_else(|| panic!("CreateFileW ({})", last_error())))
}

#[test]
fn token_facts_of_a_self_connect_match_this_process() {
    let _serial = serial();
    let name = pipe_name();
    let (notify, rx) = notifier();
    let listener = Listener::bind(&name, 4, notify).unwrap();
    let client = Client::open(&name);
    let conn = accept(&listener);
    client.write_all(b"x");
    assert_eq!(read_exact(&conn, 1), b"x");
    let workers = worker_count();
    rx.try_iter().count();
    let (integrity_rid, elevated) = own_token_facts();
    assert_eq!(
        token_facts(&conn),
        TokenFacts::Read {
            same_user: true,
            integrity_rid,
            elevated,
        }
    );
    assert!(rx.try_iter().count() > 0, "the result woke the notify");
    // The token thread ran as this process again after its revert, then
    // ended.
    assert_eq!(
        conn.test_hooks(|hooks| hooks.token_thread_after),
        Some(ERROR_NO_TOKEN)
    );
    wait_until("the token thread to end", || worker_count() == workers);
    // Taken once.
    assert_eq!(conn.take_token_facts(), None);
    // The I/O thread and this thread are unaffected.
    assert_eq!(thread_token_error(), ERROR_NO_TOKEN);
    client.write_all(b"after\n");
    assert_eq!(read_exact(&conn, 6), b"after\n");
    let id = conn.write(b"reply".to_vec());
    wait_until("the write", || conn.take_written().contains(&id));
    assert_eq!(client.read(64).unwrap(), b"reply");
    // A second request after the first was taken reads again.
    assert!(matches!(token_facts(&conn), TokenFacts::Read { .. }));
    conn.destroy_and_join();
    listener.close_and_join();
}

#[test]
fn token_facts_before_any_read_are_no_read_yet() {
    let _serial = serial();
    let name = pipe_name();
    let (notify, rx) = notifier();
    let listener = Listener::bind(&name, 4, notify).unwrap();
    let client = Client::open(&name);
    let conn = accept(&listener);
    let workers = worker_count();
    rx.try_iter().count();
    conn.request_token_facts();
    // Answered on the caller's thread, with a wake, and no thread started.
    assert_eq!(
        conn.take_token_facts(),
        Some(TokenFacts::Unavailable(NO_READ_YET))
    );
    assert!(rx.try_iter().count() > 0);
    assert_eq!(worker_count(), workers);
    assert_eq!(conn.take_token_facts(), None);
    // A pending read that has not returned data is still no read.
    conn.request_read(16);
    assert_eq!(token_facts(&conn), TokenFacts::Unavailable(NO_READ_YET));
    // The conn works as before afterwards.
    client.write_all(b"ok");
    let mut result = None;
    wait_until("the read", || {
        result = conn.take_read();
        result.is_some()
    });
    assert_eq!(result, Some(ReadResult::Data(b"ok".to_vec())));
    assert!(matches!(
        token_facts(&conn),
        TokenFacts::Read {
            same_user: true,
            ..
        }
    ));
    assert_eq!(thread_token_error(), ERROR_NO_TOKEN);
    conn.destroy_and_join();
    // A closed conn answers 'closed'.
    assert_eq!(token_facts(&conn), TokenFacts::Unavailable(CLOSED));
    listener.close_and_join();
}

/// A Low label that lets a Low-integrity client of this user write.
fn low_label_sddl(user: &str) -> String {
    format!("O:{user}D:P(A;;GA;;;{user})(A;;GA;;;SY)S:(ML;;NW;;;LW)")
}

#[test]
fn a_low_integrity_client_reads_as_integrity_low() {
    let _serial = serial();
    let name = pipe_name();
    let (notify, _rx) = notifier();
    let listener = Listener::bind_with_sddl(&name, 4, notify, low_label_sddl).unwrap();
    let client_name = name.clone();
    // Opens and writes while impersonating a Low duplicate of this token.
    let client = at_low_integrity(move || {
        let client = Client::open(&client_name);
        client.write_all(b"x");
        client
    });
    let conn = accept(&listener);
    assert_eq!(read_exact(&conn, 1), b"x");
    match token_facts(&conn) {
        TokenFacts::Read {
            same_user,
            integrity_rid,
            ..
        } => {
            assert!(same_user);
            assert_eq!(integrity_rid, LOW_RID);
        }
        other => panic!("{other:?}"),
    }
    assert_eq!(
        conn.test_hooks(|hooks| hooks.token_thread_after),
        Some(ERROR_NO_TOKEN)
    );
    drop(client);
    conn.destroy_and_join();
    listener.close_and_join();
}

#[test]
fn an_anonymous_client_token_is_unreadable() {
    let _serial = serial();
    let name = pipe_name();
    let (notify, _rx) = notifier();
    let listener = Listener::bind(&name, 4, notify).unwrap();
    let client = open_with_flags(&name, SECURITY_SQOS_PRESENT | SECURITY_ANONYMOUS);
    let conn = accept(&listener);
    client.write_all(b"x");
    assert_eq!(read_exact(&conn, 1), b"x");
    assert_eq!(
        token_facts(&conn),
        TokenFacts::Unavailable(TOKEN_UNREADABLE)
    );
    assert_eq!(
        conn.test_hooks(|hooks| hooks.token_thread_after),
        Some(ERROR_NO_TOKEN)
    );
    drop(client);
    conn.destroy_and_join();
    listener.close_and_join();
}

#[test]
fn an_identification_level_client_is_read() {
    let _serial = serial();
    let name = pipe_name();
    let (notify, _rx) = notifier();
    let listener = Listener::bind(&name, 4, notify).unwrap();
    let client = open_with_flags(&name, SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION);
    let conn = accept(&listener);
    client.write_all(b"x");
    assert_eq!(read_exact(&conn, 1), b"x");
    assert!(matches!(
        token_facts(&conn),
        TokenFacts::Read {
            same_user: true,
            ..
        }
    ));
    drop(client);
    conn.destroy_and_join();
    listener.close_and_join();
}

/// The client leaves and the conn is destroyed while a token thread is
/// held before its call: the thread keeps the instance open for the call,
/// and destroy_and_join waits for it, so by its return the result is
/// stored, the notify woke, the thread has ended, and no thread token is
/// left behind.
#[test]
fn a_token_read_outlives_the_client_and_the_conn() {
    let _serial = serial();
    wait_until("idle workers", || worker_count() == 0);
    let name = pipe_name();
    let (notify, rx) = notifier();
    let listener = Listener::bind(&name, 4, notify).unwrap();
    let client = Client::open(&name);
    let conn = accept(&listener);
    client.write_all(b"x");
    assert_eq!(read_exact(&conn, 1), b"x");
    conn.test_hooks(|hooks| hooks.token_delay = Some(Duration::from_millis(300)));
    conn.request_token_facts();
    // Pending: a second request does nothing.
    conn.request_token_facts();
    assert_eq!(conn.take_token_facts(), None);
    drop(client);
    rx.try_iter().count();
    conn.destroy_and_join();
    assert!(conn.closed());
    // Settled by the time the join returns: no waiting here.
    let facts = conn.take_token_facts();
    // The held instance still names the client that connected; whether its
    // context is still readable is up to the OS, never an error.
    assert!(
        matches!(
            facts,
            Some(
                TokenFacts::Read {
                    same_user: true,
                    ..
                } | TokenFacts::Unavailable(IMPERSONATION_FAILED)
            )
        ),
        "{facts:?}"
    );
    assert!(rx.try_iter().count() > 0, "the result woke the notify");
    assert_eq!(
        conn.test_hooks(|hooks| hooks.token_thread_after),
        Some(ERROR_NO_TOKEN)
    );
    // Only the accept thread is left.
    assert_eq!(worker_count(), 1);
    assert_eq!(thread_token_error(), ERROR_NO_TOKEN);
    // The listener and a new conn work as this process.
    let client = Client::open(&name);
    let next = accept(&listener);
    client.write_all(b"next");
    assert_eq!(read_exact(&next, 4), b"next");
    assert!(matches!(
        token_facts(&next),
        TokenFacts::Read {
            same_user: true,
            ..
        }
    ));
    drop(client);
    next.destroy_and_join();
    listener.close_and_join();
}

/// The environment cleanup path (listener close_and_join, conn
/// destroy_and_join) during a delayed token read waits for the token
/// thread: when it returns every worker has ended, the server end is
/// released (the still-open client sees the pipe closed), and over many
/// rounds the handle count stays at its baseline.
#[test]
fn shutdown_during_a_delayed_token_read_waits_for_it() {
    let test = "shutdown_during_a_delayed_token_read_waits_for_it";
    if ran_in_own_process(test) {
        return;
    }
    let _serial = serial();
    wait_until("idle workers", || worker_count() == 0);
    // Warm up lazily created process state before taking the baseline.
    for _ in 0..3 {
        let name = pipe_name();
        let (notify, _rx) = notifier();
        let listener = Listener::bind(&name, 4, notify).unwrap();
        let client = Client::open(&name);
        let conn = accept(&listener);
        client.write_all(b"x");
        assert_eq!(read_exact(&conn, 1), b"x");
        assert!(matches!(token_facts(&conn), TokenFacts::Read { .. }));
        conn.destroy_and_join();
        listener.close_and_join();
    }
    let handles = process_handle_count();
    for _ in 0..20 {
        std::mem::forget(std::fs::File::open(std::env::current_exe().unwrap()).unwrap()); // TEMP leak
        let name = pipe_name();
        let (notify, _rx) = notifier();
        let listener = Listener::bind(&name, 4, notify).unwrap();
        let client = Client::open(&name);
        let conn = accept(&listener);
        client.write_all(b"x");
        assert_eq!(read_exact(&conn, 1), b"x");
        conn.test_hooks(|hooks| hooks.token_delay = Some(Duration::from_millis(50)));
        conn.request_token_facts();
        // What the cleanup hook runs.
        listener.close_and_join();
        conn.destroy_and_join();
        assert_eq!(worker_count(), 0, "a token thread outlived the shutdown");
        assert!(conn.closed());
        assert!(conn.take_token_facts().is_some());
        assert!(client_end(&client), "the server end is still open");
        drop(client);
    }
    let after = process_handle_count();
    report_handle_counts(test, handles, after);
    // 20 rounds that each kept the pipe instance (or a thread) would exceed
    // this.
    assert!(after <= handles + 10, "handles {handles} -> {after}");
}

/// The guard reverts when the code under it panics.
#[test]
fn the_revert_guard_runs_when_the_call_panics() {
    std::thread::spawn(|| {
        const SECURITY_IMPERSONATION_LEVEL: u32 = 2;
        // SAFETY: impersonates this thread's own process token.
        assert!(unsafe { ImpersonateSelf(SECURITY_IMPERSONATION_LEVEL) } != 0);
        assert_eq!(thread_token_error(), 0, "impersonating");
        let result = std::panic::catch_unwind(|| {
            let _guard = impersonating_guard();
            panic!("a call that panics under the guard");
        });
        assert!(result.is_err());
        assert_eq!(thread_token_error(), ERROR_NO_TOKEN);
    })
    .join()
    .unwrap();
}

// ---- Pipe owner verdict ----

/// The owner-check vectors, identical in core/wmux-native's mcp_shim
/// tests: (owner SID, verdict). "<user>" is this process's TokenUser;
/// Administrators is an elevated process's default owner (TokenOwner).
const OWNER_VECTORS: &[(&str, &str)] = &[
    ("<user>", "ours"),
    ("S-1-5-32-544", "foreign"),
    ("S-1-5-18", "foreign"),
    ("S-1-5-21-1000000001-1000000002-1000000003-1001", "foreign"),
];

/// A raw pipe instance under `sddl` (listening, never connected).
fn raw_pipe(name: &str, sddl: &str, max_instances: u32) -> Result<OwnedHandle, u32> {
    let descriptor = SecurityDescriptor::from_sddl(sddl).unwrap();
    let attributes = descriptor.attributes();
    let wide_name = wide(name);
    // SAFETY: NUL-terminated name; attributes point at a live descriptor.
    let raw = unsafe {
        CreateNamedPipeW(
            wide_name.as_ptr(),
            PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
            PIPE_TYPE_BYTE | PIPE_REJECT_REMOTE_CLIENTS,
            max_instances,
            0,
            0,
            0,
            &attributes,
        )
    };
    OwnedHandle::from_raw(raw).ok_or_else(last_error)
}

#[test]
fn owner_vectors_shared_with_the_shim() {
    let user = current_user().unwrap().to_sddl_string().unwrap();
    let own = current_user().unwrap();
    let mut live = 0;
    for &(owner, expected) in OWNER_VECTORS {
        let owner = if owner == "<user>" {
            user.as_str()
        } else {
            owner
        };
        let text = wide(owner);
        let mut sid = std::ptr::null_mut();
        // SAFETY: NUL-terminated text; freed below.
        assert!(unsafe { ConvertStringSidToSidW(text.as_ptr(), &mut sid) } != 0);
        let verdict = if owner_is_user(sid, &own) {
            "ours"
        } else {
            "foreign"
        };
        // SAFETY: allocated by ConvertStringSidToSidW.
        unsafe { LocalFree(sid) };
        assert_eq!(verdict, expected, "{owner}");
        // The same vector on a real pipe, where this process may set that
        // owner (another owner needs an owner-capable group: elevated).
        let name = pipe_name();
        match raw_pipe(&name, &format!("O:{owner}D:P(A;;GA;;;{user})"), 1) {
            Ok(server) => {
                assert_eq!(
                    pipe_owner_verdict(&name).unwrap().as_str(),
                    expected,
                    "{owner}"
                );
                live += 1;
                drop(server);
            }
            Err(ERROR_INVALID_OWNER) => {
                eprintln!("owner {owner}: not settable by this process; checked by value only")
            }
            Err(code) => panic!("CreateNamedPipeW ({code})"),
        }
    }
    assert!(
        live >= 1,
        "the user-owned vector always runs on a real pipe"
    );
}

#[test]
fn owner_verdict_of_this_listener_is_ours() {
    let _serial = serial();
    let name = pipe_name();
    let (notify, _rx) = notifier();
    let listener = Listener::bind(&name, 4, notify).unwrap();
    assert_eq!(pipe_owner_verdict(&name), Ok(OwnerVerdict::Ours));
    // The check's open may reach the listener as a conn that ends at once
    // (or, closed before the accept completed, as nothing): drain it.
    std::thread::sleep(Duration::from_millis(200));
    while let Some(probe) = listener.take_accepted() {
        probe.destroy_and_join();
    }
    // The listener serves the next client as usual.
    let client = open_eventually(&name);
    let conn = accept(&listener);
    client.write_all(b"next");
    assert_eq!(read_exact(&conn, 4), b"next");
    drop(client);
    conn.destroy_and_join();
    listener.close_and_join();
}

/// The check's open uses a listening instance: on a lone instance the next
/// client finds it busy until the server end disconnects and listens again
/// (the listener does both on its own).
#[test]
fn owner_verdict_uses_a_listening_instance() {
    let user = current_user().unwrap().to_sddl_string().unwrap();
    let name = pipe_name();
    let server = raw_pipe(&name, &owner_only_sddl(&user), 1).unwrap();
    assert_eq!(pipe_owner_verdict(&name), Ok(OwnerVerdict::Ours));
    assert_eq!(Client::try_open(&name).err(), Some(ERROR_PIPE_BUSY));
    drop(server);
}

#[test]
fn owner_verdict_of_a_missing_name_is_none() {
    assert_eq!(pipe_owner_verdict(&pipe_name()), Ok(OwnerVerdict::None));
}

#[test]
fn owner_verdict_of_a_pipe_with_every_instance_in_use_is_busy() {
    let user = current_user().unwrap().to_sddl_string().unwrap();
    let name = pipe_name();
    let server = raw_pipe(&name, &owner_only_sddl(&user), 1).unwrap();
    let client = Client::open(&name);
    assert_eq!(pipe_owner_verdict(&name), Ok(OwnerVerdict::Busy));
    drop(client);
    drop(server);
}

#[test]
fn owner_verdict_of_a_pipe_that_refuses_the_open_is_foreign() {
    let user = current_user().unwrap().to_sddl_string().unwrap();
    let name = pipe_name();
    // Owner rights denied: even the owner's implicit READ_CONTROL is gone.
    let server = raw_pipe(
        &name,
        &format!("O:{user}D:P(D;;GA;;;OW)(D;;GA;;;{user})(A;;GA;;;SY)"),
        1,
    )
    .unwrap();
    assert_eq!(pipe_owner_verdict(&name), Ok(OwnerVerdict::Foreign));
    drop(server);
}

#[test]
fn owner_verdict_of_a_file_is_an_error() {
    let path = std::env::temp_dir().join(format!("wmux-owner-verdict-{}", std::process::id()));
    std::fs::write(&path, b"").unwrap();
    let result = pipe_owner_verdict(path.to_str().unwrap());
    std::fs::remove_file(&path).unwrap();
    assert!(result.unwrap_err().contains("not a pipe"));
}
