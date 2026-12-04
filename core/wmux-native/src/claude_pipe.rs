//! The Claude hook bridge's transport on Windows: claude_rpc's exchange over
//! a named pipe, as libuv runs Node's pipe socket. libuv opens the client end
//! overlapped and keeps a read pending while it writes, so a reply that
//! arrives while request bytes are still unwritten settles the request. A
//! write-then-read client would block in a write the server no longer reads
//! and report a timeout where Node reports the reply.
//!
//! So this keeps one overlapped read and one overlapped write in flight and
//! waits on both, with the deadline: claude_rpc's poll loop with completion
//! events. Each round reads first; a write error drains what is readable now
//! without waiting, then settles. Every outcome comes from claude_rpc's
//! `Session`, so both platforms decide alike from the same events.
//!
//! End of file is ERROR_BROKEN_PIPE on a read, as libuv reads it. A write
//! that finds the pipe closed (ERROR_NO_DATA, or ERROR_BROKEN_PIPE) is EPIPE.
//!
//! A write's completion is only seen when it is collected, and a server that
//! took the whole line can close before that. So an end of file that finds
//! the write still pending waits for it first: the whole line out is a lost
//! answer (closed-without-response, a Stop gate fails closed), a part of it
//! is EPIPE (fails open), as the unix socket, whose writes finish at once,
//! decides it.

use crate::claude_rpc::{Event, Session};
use crate::js::Json;
use core::ffi::c_void;
use std::fs::{File, OpenOptions};
use std::io::Error;
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::AsRawHandle;
use std::time::{Duration, Instant};

type Handle = *mut c_void;

const FILE_FLAG_OVERLAPPED: u32 = 0x4000_0000;
const FILE_TYPE_PIPE: u32 = 3;
const ERROR_INVALID_FUNCTION: i32 = 1;
const ERROR_BROKEN_PIPE: i32 = 109;
const ERROR_PIPE_BUSY: i32 = 231;
/// "The pipe is being closed": libuv's EPIPE.
pub const ERROR_NO_DATA: i32 = 232;
const ERROR_IO_INCOMPLETE: i32 = 996;
const ERROR_IO_PENDING: i32 = 997;
const WAIT_OBJECT_0: u32 = 0;
const WAIT_TIMEOUT: u32 = 258;

#[repr(C)]
struct Overlapped {
    internal: usize,
    internal_high: usize,
    offset: u32,
    offset_high: u32,
    event: Handle,
}

#[link(name = "kernel32")]
extern "system" {
    fn GetFileType(file: Handle) -> u32;
    fn CreateEventW(attributes: *mut c_void, manual_reset: i32, initial_state: i32, name: *const u16) -> Handle;
    fn ResetEvent(event: Handle) -> i32;
    fn CloseHandle(handle: Handle) -> i32;
    fn ReadFile(file: Handle, buffer: *mut u8, len: u32, read: *mut u32, overlapped: *mut Overlapped) -> i32;
    fn WriteFile(file: Handle, buffer: *const u8, len: u32, written: *mut u32, overlapped: *mut Overlapped) -> i32;
    fn GetOverlappedResult(file: Handle, overlapped: *mut Overlapped, transferred: *mut u32, wait: i32) -> i32;
    fn WaitForMultipleObjects(count: u32, handles: *const Handle, wait_all: i32, ms: u32) -> u32;
    fn CancelIoEx(file: Handle, overlapped: *mut Overlapped) -> i32;
}

/// The client end of `pipe`, opened overlapped. A pipe whose instances are
/// all taken is waited out, as libuv does, until the deadline; past it the
/// error is ERROR_PIPE_BUSY, which `is_busy` tells apart. Only a pipe is
/// accepted: a name that resolves to a plain file is refused before anything
/// is written, so the request and its token never land in a file.
pub fn open(pipe: &str, deadline: Instant) -> std::io::Result<File> {
    loop {
        match OpenOptions::new()
            .read(true)
            .write(true)
            .custom_flags(FILE_FLAG_OVERLAPPED)
            .open(pipe)
        {
            Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY) && Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(10));
            }
            Ok(file) => {
                // SAFETY: the handle is owned by `file` and valid for this call.
                if unsafe { GetFileType(file.as_raw_handle()) } != FILE_TYPE_PIPE {
                    return Err(Error::from_raw_os_error(ERROR_INVALID_FUNCTION));
                }
                return Ok(file);
            }
            Err(e) => return Err(e),
        }
    }
}

/// An open that waited out the deadline on a busy pipe: Node's deadline
/// fired before its connect, so the outcome is its timeout, retryable.
pub fn is_busy(e: &Error) -> bool {
    e.raw_os_error() == Some(ERROR_PIPE_BUSY)
}

/// One overlapped operation: its OVERLAPPED (boxed, so it never moves while
/// the system holds it) and its manual-reset event.
struct Op {
    overlapped: Box<Overlapped>,
    pending: bool,
}

impl Op {
    fn new() -> std::io::Result<Op> {
        // SAFETY: an unnamed manual-reset event, initially unsignalled.
        let event = unsafe { CreateEventW(std::ptr::null_mut(), 1, 0, std::ptr::null()) };
        if event.is_null() {
            return Err(Error::last_os_error());
        }
        Ok(Op {
            overlapped: Box::new(Overlapped {
                internal: 0,
                internal_high: 0,
                offset: 0,
                offset_high: 0,
                event,
            }),
            pending: false,
        })
    }

    fn event(&self) -> Handle {
        self.overlapped.event
    }

    /// Ready the OVERLAPPED for a new operation.
    fn reset(&mut self) {
        let event = self.overlapped.event;
        // SAFETY: no operation is pending on it; the event is owned here.
        unsafe { ResetEvent(event) };
        *self.overlapped = Overlapped {
            internal: 0,
            internal_high: 0,
            offset: 0,
            offset_high: 0,
            event,
        };
    }
}

impl Drop for Op {
    fn drop(&mut self) {
        // SAFETY: the event is owned here; Io's Drop has already ended any
        // operation that used it.
        unsafe { CloseHandle(self.overlapped.event) };
    }
}

/// The pipe and its two operations. Dropping it cancels whatever is still
/// pending and waits for the cancellation, so no buffer is freed under the
/// system's feet.
struct Io<'b> {
    file: File,
    read: Op,
    write: Op,
    buf: Vec<u8>,
    out: &'b [u8],
    /// Request bytes the pipe has taken.
    written: usize,
}

impl Drop for Io<'_> {
    fn drop(&mut self) {
        let handle = self.file.as_raw_handle();
        for op in [&mut self.read, &mut self.write] {
            if op.pending {
                let mut n = 0u32;
                // SAFETY: the operation was started on this handle with this
                // OVERLAPPED; waiting for its end keeps its buffer alive until then.
                unsafe {
                    CancelIoEx(handle, &mut *op.overlapped);
                    GetOverlappedResult(handle, &mut *op.overlapped, &mut n, 1);
                }
                op.pending = false;
            }
        }
    }
}

/// What one finished operation gave: bytes, or the error that ended it.
enum Done {
    Bytes(usize),
    Failed(Error),
}

impl Io<'_> {
    fn handle(&self) -> Handle {
        self.file.as_raw_handle()
    }

    /// Start a read unless one is pending. A failure to start it is its outcome.
    fn start_read(&mut self) -> Option<Done> {
        if self.read.pending {
            return None;
        }
        self.read.reset();
        let len = self.buf.len() as u32;
        // SAFETY: `buf` and the boxed OVERLAPPED stay put until the read ends
        // (finish or Drop waits for it).
        let ok = unsafe {
            ReadFile(
                self.handle(),
                self.buf.as_mut_ptr(),
                len,
                std::ptr::null_mut(),
                &mut *self.read.overlapped,
            )
        };
        self.started(ok, true)
    }

    /// Start a write of what is left of the request, unless one is pending.
    fn start_write(&mut self) -> Option<Done> {
        if self.write.pending || self.written >= self.out.len() {
            return None;
        }
        self.write.reset();
        let rest = &self.out[self.written..];
        let len = rest.len().min(u32::MAX as usize) as u32;
        // SAFETY: `out` outlives this Io, and Drop waits for the write to end.
        let ok = unsafe {
            WriteFile(
                self.handle(),
                rest.as_ptr(),
                len,
                std::ptr::null_mut(),
                &mut *self.write.overlapped,
            )
        };
        self.started(ok, false)
    }

    /// A started operation is pending (its completion is collected from its
    /// event, even when it finished at once); a refusal is its outcome now.
    fn started(&mut self, ok: i32, read: bool) -> Option<Done> {
        if ok == 0 {
            let e = Error::last_os_error();
            if e.raw_os_error() != Some(ERROR_IO_PENDING) {
                return Some(Done::Failed(e));
            }
        }
        if read {
            self.read.pending = true;
        } else {
            self.write.pending = true;
        }
        None
    }

    /// The result of a pending operation: None while it is still running
    /// (only when not waiting).
    fn finish(&mut self, read: bool, wait: bool) -> Option<Done> {
        let handle = self.handle();
        let op = if read { &mut self.read } else { &mut self.write };
        let mut n = 0u32;
        // SAFETY: the operation was started on this handle with this OVERLAPPED.
        let ok = unsafe { GetOverlappedResult(handle, &mut *op.overlapped, &mut n, i32::from(wait)) };
        if ok == 0 {
            let e = Error::last_os_error();
            if e.raw_os_error() == Some(ERROR_IO_INCOMPLETE) {
                return None;
            }
            op.pending = false;
            return Some(Done::Failed(e));
        }
        op.pending = false;
        Some(Done::Bytes(n as usize))
    }

    /// Collect the pending write, if it ended (or once it ends, with `wait`),
    /// into the session: bytes taken, the last of them AllWritten; or its
    /// error. Err is a write error, already fed to the session.
    fn collect_write(&mut self, session: &mut Session, wait: bool) -> Result<(), ()> {
        if !self.write.pending {
            return Ok(());
        }
        match self.finish(false, wait) {
            Some(Done::Bytes(n)) => {
                self.written += n;
                if self.written == self.out.len() {
                    session.on(Event::AllWritten);
                }
                Ok(())
            }
            Some(Done::Failed(e)) => {
                session.on(Event::WriteError(write_error(e)));
                Err(())
            }
            None => Ok(()),
        }
    }
}

/// A read's result as a session event: end of file is ERROR_BROKEN_PIPE.
fn read_event(done: Done, buf: &[u8]) -> Option<Event<'_>> {
    match done {
        Done::Bytes(0) => None,
        Done::Bytes(n) => Some(Event::Data(&buf[..n])),
        Done::Failed(e) if e.raw_os_error() == Some(ERROR_BROKEN_PIPE) => Some(Event::Eof),
        Done::Failed(e) => Some(Event::ReadError(e)),
    }
}

/// A write's failure as libuv names it: a closed pipe is EPIPE.
fn write_error(e: Error) -> Error {
    if e.raw_os_error() == Some(ERROR_BROKEN_PIPE) {
        Error::from_raw_os_error(ERROR_NO_DATA)
    } else {
        e
    }
}

/// Read and write until the session settles (claude_rpc's exchange).
pub fn exchange(file: File, out: &[u8], id: &[u16], deadline: Instant) -> Json {
    let mut session = Session::new(id);
    let (read, write) = match (Op::new(), Op::new()) {
        (Ok(r), Ok(w)) => (r, w),
        (Err(e), _) | (_, Err(e)) => return crate::claude_rpc::lost(&e),
    };
    let mut io = Io {
        file,
        read,
        write,
        buf: vec![0u8; 64 * 1024],
        out,
        written: 0,
    };
    if out.is_empty() {
        session.on(Event::AllWritten);
    }
    loop {
        // Reads first: everything readable now, without waiting.
        if let Some(outcome) = drain(&mut io, &mut session, deadline) {
            return outcome;
        }
        if let Some(Done::Failed(e)) = io.start_write() {
            return write_failed(&mut io, &mut session, write_error(e), deadline);
        }
        let Some(timeout_ms) = remaining_ms(deadline) else {
            return session.deadline();
        };
        let mut handles = vec![io.read.event()];
        if io.write.pending {
            handles.push(io.write.event());
        }
        // SAFETY: valid event handles owned by `io`.
        let woke = unsafe { WaitForMultipleObjects(handles.len() as u32, handles.as_ptr(), 0, timeout_ms) };
        if woke == WAIT_TIMEOUT {
            continue;
        }
        if woke == WAIT_OBJECT_0 + 1 {
            if io.collect_write(&mut session, false).is_err() {
                return drain(&mut io, &mut session, deadline).unwrap_or_else(|| session.drained());
            }
        } else if woke != WAIT_OBJECT_0 {
            return crate::claude_rpc::lost(&Error::last_os_error());
        }
    }
}

/// Feed everything readable now (finished reads, restarted until one stays
/// pending); a peer that never stops sending still ends at the deadline.
fn drain(io: &mut Io, session: &mut Session, deadline: Instant) -> Option<Json> {
    loop {
        if Instant::now() >= deadline {
            return Some(session.deadline());
        }
        let done = match io.start_read() {
            Some(done) => done,
            None => io.finish(true, false)?,
        };
        // An end of file settles on what was written: collect a write still
        // pending first (the pipe is closed, so it ends at once). Its error,
        // if any, is the session's first, which the end of file settles on.
        if matches!(&done, Done::Failed(e) if e.raw_os_error() == Some(ERROR_BROKEN_PIPE)) {
            let _ = io.collect_write(session, true);
        }
        if let Some(event) = read_event(done, &io.buf) {
            if let Some(outcome) = session.on(event) {
                return Some(outcome);
            }
        }
    }
}

/// A write error: the request may have reached the server, so the exchange
/// ends now. What is readable now is drained; a matching line settles `ok`.
fn write_failed(io: &mut Io, session: &mut Session, e: Error, deadline: Instant) -> Json {
    session.on(Event::WriteError(e));
    drain(io, session, deadline).unwrap_or_else(|| session.drained())
}

/// Milliseconds left, rounded up; None once the deadline has passed.
fn remaining_ms(deadline: Instant) -> Option<u32> {
    let left = deadline.checked_duration_since(Instant::now())?;
    if left.is_zero() {
        return None;
    }
    // INFINITE is u32::MAX: stay below it.
    Some(left.as_micros().div_ceil(1000).min(u128::from(u32::MAX - 1)) as u32)
}

/// Server ends of a named pipe (byte mode, blocking), for tests.
#[cfg(test)]
pub(crate) mod test_server {
    use core::ffi::c_void;
    use std::fs::File;
    use std::os::windows::io::FromRawHandle;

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
    }

    /// A new instance of `name`, waiting for a client.
    pub fn instance(name: &str) -> File {
        let wide: Vec<u16> = name.encode_utf16().chain([0]).collect();
        // PIPE_ACCESS_DUPLEX, byte mode, PIPE_UNLIMITED_INSTANCES.
        // SAFETY: a NUL-terminated name; the handle is owned by the File.
        let handle = unsafe {
            CreateNamedPipeW(
                wide.as_ptr(),
                0x3,
                0,
                255,
                64 * 1024,
                64 * 1024,
                0,
                std::ptr::null_mut(),
            )
        };
        assert_ne!(
            handle as isize,
            -1,
            "CreateNamedPipeW: {}",
            std::io::Error::last_os_error()
        );
        // SAFETY: a fresh handle this File now owns.
        unsafe { File::from_raw_handle(handle) }
    }

    /// The instance once a client is connected to it.
    pub fn accept(server: File) -> File {
        use std::os::windows::io::AsRawHandle;
        // SAFETY: a pipe server handle owned by `server`.
        let ok = unsafe { ConnectNamedPipe(server.as_raw_handle(), std::ptr::null_mut()) } != 0;
        // ERROR_PIPE_CONNECTED: the client came between create and connect.
        assert!(ok || std::io::Error::last_os_error().raw_os_error() == Some(535));
        server
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::js;
    use std::io::Read;

    fn text(v: &Json) -> String {
        let mut out = String::new();
        js::stringify(v, &mut out);
        out
    }

    /// A client whose `out` is being written, and the server end it reached.
    fn connected<'b>(tag: &str, out: &'b [u8]) -> (Io<'b>, File) {
        let name = format!(r"\\.\pipe\wcp-{tag}-{}", std::process::id());
        let server = test_server::instance(&name);
        let file = open(&name, Instant::now() + Duration::from_secs(5)).unwrap();
        let server = test_server::accept(server);
        let io = Io {
            file,
            read: Op::new().unwrap(),
            write: Op::new().unwrap(),
            buf: vec![0u8; 64 * 1024],
            out,
            written: 0,
        };
        (io, server)
    }

    /// The server takes the whole line and closes before the client has
    /// collected its write: a lost answer, which a Stop gate fails closed on,
    /// never EPIPE.
    #[test]
    fn a_whole_line_taken_then_closed_is_closed_without_response() {
        let line = b"{\"id\":\"bridge-1\",\"method\":\"m\"}\n";
        let (mut io, mut server) = connected("taken", line);
        assert!(io.start_write().is_none());
        let mut got = vec![0u8; line.len()];
        server.read_exact(&mut got).unwrap();
        assert_eq!(got, line);
        drop(server);
        let id = js::js("bridge-1");
        let mut session = Session::new(&id);
        let outcome = drain(&mut io, &mut session, Instant::now() + Duration::from_secs(5)).unwrap();
        assert_eq!(
            text(&outcome),
            r#"{"ok":false,"error":"closed-without-response","retryable":false}"#
        );
    }

    /// The server closes on a part of the line: it never reached a handler,
    /// so the outcome is EPIPE, which a Stop gate fails open on.
    #[test]
    fn a_part_of_the_line_taken_then_closed_is_epipe() {
        // Larger than the pipe's buffers, so the write cannot finish unread.
        let line = [vec![b'a'; 512 * 1024], b"\n".to_vec()].concat();
        let (mut io, mut server) = connected("part", &line);
        assert!(io.start_write().is_none());
        let mut got = vec![0u8; 1024];
        server.read_exact(&mut got).unwrap();
        drop(server);
        let id = js::js("bridge-1");
        let mut session = Session::new(&id);
        let outcome = drain(&mut io, &mut session, Instant::now() + Duration::from_secs(5)).unwrap();
        assert_eq!(
            text(&outcome),
            r#"{"ok":false,"error":"connect-error","detail":"EPIPE","retryable":false}"#
        );
    }
}
