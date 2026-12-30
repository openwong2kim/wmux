//! Event-driven PTY transport. Blocking OS reads/writes never run on Node.
use crate::fallible::{self, napi_error, CallError, CallResult, ErrorCode};
use crate::native_output::{NativeOutputChunk, NativeOutputDecoder};
#[cfg(windows)]
use crate::pane_handover_win;
use crate::wake_gate::WakeGate;
use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;
#[cfg(unix)]
use portable_pty::native_pty_system;
use portable_pty::{Child, CommandBuilder, MasterPty, PtySize};
#[cfg(windows)]
use portable_pty::{ChildKiller, PtySystem};
use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
#[cfg(unix)]
use std::os::{
    fd::{AsRawFd, FromRawFd, OwnedFd},
    unix::net::UnixStream,
};
use std::sync::{
    atomic::{AtomicBool, AtomicU32, Ordering},
    mpsc::{sync_channel, Receiver, SyncSender, TryRecvError, TrySendError},
    Arc, Condvar, Mutex,
};
use std::time::{Duration, Instant};

/// The JS wake callback. Every worker shares one single-slot queue, so the
/// gate allows one queued call at a time; see `wake_gate` for why no wake
/// is lost.
struct Wake {
    callback: ThreadsafeFunction<(), (), (), napi::Status, false, false, 1>,
    gate: Arc<WakeGate>,
}
/// `Wake` as the transport keeps it. Behind a trait object, a unit test's
/// transport (which has none) does not link the callback's Node-API symbols,
/// which only a Node process provides.
trait Notify: Send + Sync {
    fn notify(&self);
}
impl Notify for Wake {
    fn notify(&self) {
        if !self.gate.arm() {
            return;
        }
        match self
            .callback
            .call((), ThreadsafeFunctionCallMode::NonBlocking)
        {
            // Closing never dispatches again; staying armed stops more calls.
            napi::Status::Ok | napi::Status::Closing => {}
            _ => self.gate.disarm(),
        }
    }
}
const INPUT_LIMIT: usize = 8 * 1024 * 1024;
/// How long a closed pane's processes have between the hangup (the caller's
/// SIGHUP, then the master's close) and the SIGKILL of whatever is still in
/// the pane's session. The same 5 s AGENT_STOP_GRACE_MS (src/daemon/agentStop.ts)
/// gives an agent to close its MCP servers and exit before it is killed: time
/// to save a transcript and release locks. The threads that keep it die with
/// the process, so a daemon that exits sooner leaves the rest to the hangup,
/// as node-pty always does and as #2398 decided for a clean exit.
#[cfg(unix)]
const HANGUP_GRACE: Duration = Duration::from_secs(5);
/// node-pty's DESTROY_SOCKET_TIMEOUT_MS: once the shell has exited, how long
/// the output may stay open before the exit is reported without its end. A
/// background job left holding the terminal keeps it open for good on Linux.
/// One budget waits for the end; a second bounds a job that never stops writing.
#[cfg(unix)]
const EXIT_OUTPUT_GRACE: Duration = Duration::from_millis(200);
/// How often the waiter looks again at a root that is stopped, or whose exit
/// it cannot watch: it holds no lock meanwhile. A root that stays stopped is
/// looked at less and less often, down to EXIT_POLL_MAX.
#[cfg(unix)]
const EXIT_POLL: Duration = Duration::from_millis(25);
#[cfg(unix)]
const EXIT_POLL_MAX: Duration = Duration::from_millis(250);
static ACTIVE_WORKERS: AtomicU32 = AtomicU32::new(0);
struct Worker;
impl Worker {
    fn enter() -> Self {
        ACTIVE_WORKERS.fetch_add(1, Ordering::AcqRel);
        Self
    }
}
impl Drop for Worker {
    fn drop(&mut self) {
        ACTIVE_WORKERS.fetch_sub(1, Ordering::AcqRel);
    }
}
/// The "keep background processes when a pane closes" setting (#3768). On
/// Windows a pane's stop runs natively, also when its shell exits with no
/// caller to pass the setting, so the daemon pushes it here at start and on
/// every change. A no-op elsewhere: POSIX stops run in the daemon.
#[napi(catch_unwind)]
pub fn set_pane_close_keep(keep: bool) {
    #[cfg(windows)]
    {
        crate::pane_stop_win::set_keep(keep);
        // A crash stop follows the same setting (#3776).
        crate::pane_reaper_win::set_keep(keep);
    }
    #[cfg(not(windows))]
    let _ = keep;
}

#[napi(object)]
pub struct PaneJobsDisarmed {
    pub cleared: u32,
    pub refused: u32,
}

/// A clean daemon exit (#2398 keeps what panes started): clear every live
/// pane job's kill-on-close limit now, and from then on end only the shell
/// on a pane's stop. Zero counts elsewhere.
#[napi(catch_unwind)]
pub fn disarm_pane_jobs() -> PaneJobsDisarmed {
    #[cfg(windows)]
    let (cleared, refused) = crate::pane_stop_win::disarm_all();
    // After the clear: the reaper clears what it holds once more and exits.
    #[cfg(windows)]
    crate::pane_reaper_win::disarm();
    #[cfg(not(windows))]
    let (cleared, refused) = (0, 0);
    PaneJobsDisarmed { cleared, refused }
}

/// Where a daemon that ends left its panes (`holdPanes`).
#[cfg(windows)]
#[napi(object)]
pub struct PanesHeld {
    pub pid: u32,
    /// The holder's creation time, for `PaneHolder`.
    pub created: String,
    /// For `PaneHolder.taken`.
    pub event: String,
}

/// The last step before a daemon ends whose panes were all handed over to the
/// pane reaper: it keeps them for `ms` for the next daemon.
#[cfg(windows)]
#[napi(catch_unwind)]
pub fn hold_panes(ms: u32) -> Result<PanesHeld> {
    let held = crate::pane_reaper_win::hold(ms).map_err(Error::from_reason)?;
    Ok(PanesHeld {
        pid: held.pid,
        created: held.created.to_string(),
        event: held.event.to_string(),
    })
}

/// `holdPanes`, called off: this daemon goes on.
#[cfg(windows)]
#[napi(catch_unwind)]
pub fn unhold_panes() {
    crate::pane_reaper_win::unhold();
}

/// After this, a daemon that crashes leaves its panes to the next one as one
/// that leaves them on purpose does (`holdPanes`): the pane reaper keeps them
/// for `ms` and writes `file`, which names them by their shells. `daemon_job`
/// is the handle of the job the daemon is in, when it made one for itself.
#[cfg(windows)]
#[napi(catch_unwind)]
pub fn stand_by_for_crash(ms: u32, file: String, daemon_job: Option<String>) -> Result<()> {
    let job = match daemon_job {
        Some(value) => Some(
            value
                .parse()
                .map_err(|_| Error::from_reason("Not a handle"))?,
        ),
        None => None,
    };
    crate::pane_reaper_win::stand_by(ms, file, job).map_err(Error::from_reason)
}

#[napi(object)]
pub struct PaneReaperStarted {
    pub pid: u32,
    /// False when the daemon's job refused breakaway: the reaper then ends
    /// with the daemon.
    pub broke_away: bool,
}

/// Start `exe pane-reaper` (wmux-native), which holds a copy of each pane's
/// job for this daemon (#3776). Once per daemon; a second call returns the
/// running one. Windows only.
#[napi(catch_unwind)]
pub fn start_pane_reaper(exe: String) -> Result<PaneReaperStarted> {
    #[cfg(windows)]
    {
        let started = crate::pane_reaper_win::start(std::path::Path::new(&exe))
            .map_err(Error::from_reason)?;
        Ok(PaneReaperStarted {
            pid: started.pid,
            broke_away: started.broke_away,
        })
    }
    #[cfg(not(windows))]
    {
        let _ = exe;
        Err(Error::from_reason("the pane reaper is Windows only"))
    }
}

/// The running pane reaper's pid, without starting one (pane-reaper-v1):
/// null when none runs. Windows only; null elsewhere.
#[napi(catch_unwind)]
pub fn pane_reaper_pid() -> Option<u32> {
    #[cfg(windows)]
    {
        crate::pane_reaper_win::running_pid()
    }
    #[cfg(not(windows))]
    {
        None
    }
}

#[napi(catch_unwind)]
pub fn native_transport_worker_count() -> u32 {
    ACTIVE_WORKERS.load(Ordering::Acquire)
}
#[derive(Default)]
struct Input {
    queue: VecDeque<Vec<u8>>,
    bytes: usize,
    closed: bool,
}
#[derive(Clone)]
struct Exit {
    code: u32,
    signal: Option<u32>,
}
struct State {
    input: Mutex<Input>,
    ready: Condvar,
    exited: Mutex<Option<Exit>>,
    error: Mutex<Option<String>>,
    closed: AtomicBool,
    #[cfg(unix)]
    cancel: Mutex<Option<UnixStream>>,
    /// The session sweep, armed by the hangup (kill() or close()) while the
    /// child is unreaped. Taken under `exited` (see the waiter).
    #[cfg(unix)]
    sweep: Mutex<Sweep>,
    /// The reader stops once no output is pending, without reporting an error.
    #[cfg(unix)]
    stop_reading: AtomicBool,
    #[cfg(unix)]
    reader_done: AtomicBool,
    /// The named reasons holding the output: reads take nothing while any is
    /// here. The child's exit clears them all, so its last output and the
    /// exit are always read.
    holds: Mutex<Vec<String>>,
    /// Time the reader spent waiting on a full channel: output nobody took,
    /// held or not yet drained. Meanwhile the PTY's own buffer fills, then
    /// its program waits in write(): under a lasting hold the two match, but
    /// a short wait that buffer absorbs never reaches the program.
    blocked: Mutex<Blocked>,
    /// Bytes sent but not taken by a read yet: the reader waits on `room`
    /// past QUEUE_BYTES, so a deep channel of large reads stays bounded.
    queued: Mutex<usize>,
    room: Condvar,
    /// The reader stops, leaving what it has not read in the PTY for the
    /// process that takes the pane over (docs/internal/pane-handover.md).
    leave: AtomicBool,
}
#[derive(Default)]
struct Blocked {
    total: Duration,
    since: Option<Instant>,
}
impl State {
    fn new() -> Self {
        let state = Self {
            input: Mutex::new(Input::default()),
            ready: Condvar::new(),
            exited: Mutex::new(None),
            error: Mutex::new(None),
            closed: AtomicBool::new(false),
            #[cfg(unix)]
            cancel: Mutex::new(None),
            #[cfg(unix)]
            sweep: Mutex::new(Sweep::None),
            #[cfg(unix)]
            stop_reading: AtomicBool::new(false),
            #[cfg(unix)]
            reader_done: AtomicBool::new(false),
            holds: Mutex::new(Vec::new()),
            blocked: Mutex::new(Blocked::default()),
            queued: Mutex::new(0),
            room: Condvar::new(),
            leave: AtomicBool::new(false),
        };
        // A std mutex on macOS allocates its pthread mutex at its first lock,
        // and that allocation cannot fail softly. Taking `error` once here,
        // while memory is available, keeps the reader's give-up (`record`,
        // which runs once memory is refused) from asking the allocator for
        // anything.
        drop(state.error.lock());
        // The same for the reader's wait accounting (`send`).
        drop(state.blocked.lock());
        drop(state.queued.lock());
        state
    }
    /// The error the next read reports.
    fn record(&self, message: String) {
        *self.error.lock().unwrap_or_else(|p| p.into_inner()) = Some(message);
    }
    fn fail(&self, message: String, wake: &Wake) {
        self.record(message);
        wake.notify();
    }
    /// Whether reads take nothing now. Once the child has exited, no reason
    /// holds: they are cleared here, before the read that follows the exit.
    /// While the output is being left (`leave_output`) none holds either, and
    /// they hold again when the move is called off.
    fn output_held(&self) -> bool {
        if self.leave.load(Ordering::Acquire) {
            return false;
        }
        let mut holds = self.holds.lock().unwrap_or_else(|p| p.into_inner());
        if !holds.is_empty()
            && self
                .exited
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .is_some()
        {
            holds.clear();
        }
        !holds.is_empty()
    }
    #[cfg(unix)]
    fn child_exited(&self) -> bool {
        self.exited
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .is_some()
    }
    /// After the child's exit: gives the reader `grace` to reach the end of the
    /// output, then stops it once nothing is pending.
    #[cfg(unix)]
    fn end_output(&self, grace: Duration) {
        let until = Instant::now() + grace;
        while !self.reader_done.load(Ordering::Acquire) && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(10));
        }
        if !self.reader_done.load(Ordering::Acquire) {
            self.stop_reading.store(true, Ordering::Release);
            // Wakes a reader waiting on the terminal.
            self.cancel
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .take();
        }
    }
    /// Sends a read, counting the time a full channel (or QUEUE_BYTES unread)
    /// keeps the reader waiting. A read always goes once nothing is unread.
    fn send(&self, tx: &SyncSender<Vec<u8>>, chunk: Vec<u8>) -> bool {
        let len = chunk.len();
        let over = |queued: usize| {
            queued > 0 && queued + len > QUEUE_BYTES && !self.closed.load(Ordering::Acquire)
        };
        let mut queued = self.queued.lock().unwrap_or_else(|p| p.into_inner());
        if over(*queued) {
            self.wait_starts();
            while over(*queued) {
                queued = self.room.wait(queued).unwrap_or_else(|p| p.into_inner());
            }
            self.wait_ends();
        }
        *queued += len;
        drop(queued);
        let chunk = match tx.try_send(chunk) {
            Ok(()) => return true,
            Err(TrySendError::Disconnected(_)) => return false,
            Err(TrySendError::Full(chunk)) => chunk,
        };
        self.wait_starts();
        let sent = tx.send(chunk).is_ok();
        self.wait_ends();
        sent
    }
    fn wait_starts(&self) {
        self.blocked.lock().unwrap_or_else(|p| p.into_inner()).since = Some(Instant::now());
    }
    fn wait_ends(&self) {
        let mut blocked = self.blocked.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(since) = blocked.since.take() {
            blocked.total += since.elapsed();
        }
    }
    /// A read took `bytes` off the channel: room for the reader.
    fn taken(&self, bytes: usize) {
        if bytes == 0 {
            return;
        }
        let mut queued = self.queued.lock().unwrap_or_else(|p| p.into_inner());
        *queued = queued.saturating_sub(bytes);
        drop(queued);
        self.room.notify_one();
    }
    /// The reader's waiting time so far, a wait still under way included.
    fn blocked_for(&self) -> Duration {
        let blocked = self.blocked.lock().unwrap_or_else(|p| p.into_inner());
        blocked.total
            + blocked
                .since
                .map_or(Duration::ZERO, |since| since.elapsed())
    }
}

#[napi(object)]
pub struct TransportRead {
    pub data: Buffer,
    pub eof: bool,
    pub exit_code: Option<u32>,
    pub signal: Option<u32>,
    pub error: Option<String>,
    pub pending_input_bytes: u32,
    pub child_exited: bool,
    /// Output is still waiting after this read (sent but not taken, or
    /// carried): the next read should run at once, not after a delay.
    pub more: bool,
}

struct RawTransportRead {
    pub data: Vec<u8>,
    pub eof: bool,
    pub exit_code: Option<u32>,
    pub signal: Option<u32>,
    pub error: Option<String>,
    pub pending_input_bytes: u32,
    pub child_exited: bool,
    /// Output is still waiting after this read (sent but not taken, or
    /// carried): the next read should run at once, not after a delay.
    pub more: bool,
}

#[napi(object, object_from_js = false)]
pub struct TransportChunkRead {
    pub chunk: NativeOutputChunk,
    pub bytes_read: u32,
    pub eof: bool,
    pub exit_code: Option<u32>,
    pub signal: Option<u32>,
    pub error: Option<String>,
    pub pending_input_bytes: u32,
    pub child_exited: bool,
    /// Output is still waiting after this read (sent but not taken, or
    /// carried): the next read should run at once, not after a delay.
    pub more: bool,
}

/// The wake callback's one-slot queue on Node.
fn wake_of(notify: Function<(), ()>) -> Result<Arc<Wake>> {
    let gate = Arc::new(WakeGate::default());
    let dispatched = gate.clone();
    Ok(Arc::new(Wake {
        callback: notify
            .build_threadsafe_function::<()>()
            .callee_handled::<false>()
            .weak::<false>()
            .max_queue_size::<1>()
            // Runs on Node before `notify`, so its drain sees all data.
            .build_callback(move |_| {
                dispatched.disarm();
                Ok(())
            })?,
        gate,
    }))
}

#[napi]
pub struct NativeTransport {
    master: Option<Box<dyn MasterPty + Send>>,
    #[cfg(windows)]
    killer: Option<Arc<Mutex<Box<dyn ChildKiller + Send + Sync>>>>,
    /// The pane's job, for its stop and for a clean daemon exit's disarm.
    #[cfg(windows)]
    job: Option<Arc<crate::pane_stop_win::RawJob>>,
    /// Set by whichever of close() and exit() starts the pane's stop.
    #[cfg(windows)]
    stop_started: Arc<AtomicBool>,
    /// The pane's id with the pane reaper, once handed over.
    #[cfg(windows)]
    reaper_id: Option<u64>,
    /// The console host of a pane taken over from another daemon. It is that
    /// daemon's child, so only its pid says that it is this pane's.
    #[cfg(windows)]
    host: Option<u32>,
    /// The reader thread, to interrupt its read and to know that it stopped.
    #[cfg(windows)]
    reader: Option<std::thread::JoinHandle<()>>,
    /// For a reader started again (`resume_output`).
    wake: Option<Arc<dyn Notify>>,
    #[cfg(unix)]
    io: Option<Arc<UnixIo>>,
    receiver: Option<Receiver<Vec<u8>>>,
    state: Arc<State>,
    pid: u32,
    eof: bool,
    decoder: NativeOutputDecoder,
    /// Reads not returned yet, oldest first: a read chunk a refused join
    /// could not add to a batch, and a batch a refused decode handed back.
    /// At most two (take_output empties it before receiving more), so its
    /// fixed capacity of 2 is never outgrown.
    carry: VecDeque<Vec<u8>>,
    /// The last take stopped at the batch cap with the channel still open:
    /// reads (or the reader's end) may wait behind it, unseen by `queued`.
    capped: bool,
    /// `give_up_output`: the exit waits no longer (`exit_waits`).
    given_up: bool,
}

/// The reader's buffer: one read copies at most this many bytes.
const READ_BYTES: usize = 16 * 1024;
/// The most bytes one batch holds, carried ones included. A drain joins reads
/// by bytes, not by count: a delayed pump of small reads takes them all.
const BATCH_BYTES: usize = 256 * 1024;
/// The channel's depth in reads: deep enough that small reads (ConPTY's are
/// ~100 B) pile up between pumps instead of blocking the reader.
const CHANNEL_READS: usize = 1024;
/// The most bytes the channel holds unread (see `State::queued`).
const QUEUE_BYTES: usize = BATCH_BYTES;

#[napi]
impl NativeTransport {
    #[napi(constructor, catch_unwind)]
    pub fn new(
        command: String,
        args: Vec<String>,
        cwd: String,
        env: HashMap<String, String>,
        cols: u32,
        rows: u32,
        notify: Function<(), ()>,
        conpty_dll: Option<String>,
        parent_window: Option<Uint8Array>,
    ) -> Result<Self> {
        let size = size(cols, rows)?;
        let wake = wake_of(notify)?;
        #[cfg(unix)]
        let pair = {
            let _ = (conpty_dll, parent_window);
            native_pty_system().openpty(size).map_err(error)?
        };
        #[cfg(windows)]
        let pair = portable_pty::win::conpty::ConPtySystem {
            dll_path: conpty_dll.map(Into::into),
        }
        .openpty(size)
        .map_err(error)?;
        // Before the shell starts, so a window it opens right away already has an owner.
        #[cfg(windows)]
        if let Some(hwnd) = parent_window.as_deref().and_then(native_window_handle) {
            pair.master.set_parent_window(hwnd);
        }
        #[cfg(unix)]
        let (unix_io, cancel) = UnixIo::new(
            pair.master
                .as_raw_fd()
                .ok_or_else(|| Error::from_reason("PTY has no file descriptor"))?,
        )
        .map_err(error)?;
        let mut command_builder = CommandBuilder::new(command);
        command_builder.args(args);
        command_builder.cwd(cwd);
        command_builder.env_clear();
        for (key, value) in env {
            command_builder.env(key, value);
        }
        let slave = pair.slave;
        Self::start(
            pair.master,
            #[cfg(unix)]
            (unix_io, cancel),
            wake,
            move || slave.spawn_command(command_builder).map_err(error),
        )
    }
}
impl NativeTransport {
    /// The transport of an open PTY: its threads first, then its shell from
    /// `launch`, so a resource failure comes before the command has effects.
    fn start(
        master: Box<dyn MasterPty + Send>,
        #[cfg(unix)] (unix_io, cancel): (Arc<UnixIo>, UnixStream),
        wake: Arc<Wake>,
        launch: impl FnOnce() -> Result<Box<dyn Child + Send + Sync>>,
    ) -> Result<Self> {
        let mut writer = master.take_writer().map_err(error)?;
        #[cfg_attr(windows, allow(unused_mut))]
        let mut state = State::new();
        #[cfg(unix)]
        {
            state.cancel = Mutex::new(Some(cancel));
        }
        let state = Arc::new(state);
        let (tx, rx) = sync_channel::<Vec<u8>>(CHANNEL_READS);
        let mut result = Self {
            master: Some(master),
            #[cfg(windows)]
            killer: None,
            #[cfg(windows)]
            job: None,
            #[cfg(windows)]
            stop_started: Arc::new(AtomicBool::new(false)),
            #[cfg(windows)]
            reaper_id: None,
            #[cfg(windows)]
            host: None,
            #[cfg(windows)]
            reader: None,
            wake: Some(wake.clone()),
            #[cfg(unix)]
            io: Some(unix_io.clone()),
            receiver: Some(rx),
            state: state.clone(),
            pid: 0,
            eof: false,
            decoder: NativeOutputDecoder::default(),
            carry: VecDeque::with_capacity(2),
            capped: false,
            given_up: false,
        };
        let reader_start = result.start_reader(tx);
        if let Err(e) = reader_start {
            result.close();
            return Err(e);
        }
        let writer_state = state.clone();
        let writer_wake = wake.clone();
        let writer_start = std::thread::Builder::new()
            .name("wmux-pty-writer".into())
            .spawn(move || {
                let _worker = Worker::enter();
                loop {
                    let data = {
                        let mut input =
                            writer_state.input.lock().unwrap_or_else(|p| p.into_inner());
                        while input.queue.is_empty() && !input.closed {
                            input = writer_state
                                .ready
                                .wait(input)
                                .unwrap_or_else(|p| p.into_inner());
                        }
                        if input.closed {
                            break;
                        }
                        input.queue.pop_front().unwrap()
                    };
                    #[cfg(unix)]
                    let written =
                        write_cancellable(writer.as_mut(), &data, &writer_state, &unix_io);
                    #[cfg(windows)]
                    let written = writer.write_all(&data);
                    let mut input = writer_state.input.lock().unwrap_or_else(|p| p.into_inner());
                    input.bytes = input.bytes.saturating_sub(data.len());
                    drop(input);
                    writer_wake.notify();
                    if let Err(e) = written {
                        let mut input =
                            writer_state.input.lock().unwrap_or_else(|p| p.into_inner());
                        input.closed = true;
                        input.queue.clear();
                        input.bytes = 0;
                        drop(input);
                        // A write interrupted by our own close or an already
                        // observed child exit is expected, not a transport fault.
                        if !writer_state.closed.load(Ordering::Acquire)
                            && writer_state
                                .exited
                                .lock()
                                .unwrap_or_else(|p| p.into_inner())
                                .is_none()
                        {
                            writer_state.fail(e.to_string(), &writer_wake);
                        }
                        break;
                    }
                }
                // Dropping it types an end of input, which a pane that goes on
                // in the next daemon must not get. One whose shell exited does
                // not move, and its terminal must close with it.
                #[cfg(unix)]
                if writer_state.leave.load(Ordering::Acquire) && !writer_state.child_exited() {
                    std::mem::forget(writer);
                }
            });
        if let Err(e) = writer_start {
            result.close();
            return Err(error(e));
        }
        // Own the wait independently of the killer: a blocked wait cannot lock
        // out termination. Exit is delivered only after the output queue drains.
        let (child_tx, child_rx) = sync_channel::<Box<dyn Child + Send + Sync>>(1);
        let waiter_state = state.clone();
        let wait_start = std::thread::Builder::new()
            .name("wmux-pty-wait".into())
            .spawn(move || {
                let _worker = Worker::enter();
                let Ok(mut child) = child_rx.recv() else {
                    return;
                };
                // Keep the exited Unix child unreaped until signal delivery is
                // excluded. Otherwise its PID can be reused before exited is set.
                #[cfg(unix)]
                let pid = child.process_id().unwrap() as i32;
                // The shell's own exit signals nothing, as with node-pty: what it
                // left gets the terminal's hangup. Only a session whose pane was
                // closed first is swept, at the deadline, while the unreaped root
                // still pins its session id.
                //
                // Invariant: `exited` is never held across a wait that can block.
                // kill() and close() take it, on the JS thread, before they signal
                // the root, so a blocking reap under it would wait for a root that
                // only their signal can end. The root is reaped under the lock
                // (no signal can reach a freed pid), but only with try_wait, once
                // an exit was observed; a root not reapable yet lets the lock go.
                //
                // Invariant: a hung-up root is reaped only after its session was
                // swept. The hangup arms the sweep under `exited` (kill()'s SIGHUP,
                // or close()), so the waiter, which reaps under that lock too,
                // either sees it armed or reaps before any hangup: never between
                // the two, where nothing could sweep the session any more (#3434).
                #[cfg(unix)]
                let (mut exit_guard, status) = loop {
                    let observed = observe_exit(pid);
                    let guard = waiter_state
                        .exited
                        .lock()
                        .unwrap_or_else(|p| p.into_inner());
                    // A sweep needs the observed exit: only then does it run.
                    let armed = match *waiter_state.sweep.lock().unwrap_or_else(|p| p.into_inner())
                    {
                        Sweep::Armed(at) if observed.is_ok() => Some(at),
                        _ => None,
                    };
                    if let Some(at) = armed {
                        // Unlocked, so kill() never waits out the grace.
                        drop(guard);
                        std::thread::sleep(at.saturating_duration_since(Instant::now()));
                        signal_session(pid, libc::SIGKILL);
                        *waiter_state.sweep.lock().unwrap_or_else(|p| p.into_inner()) = Sweep::Done;
                        continue;
                    }
                    match child.try_wait() {
                        Ok(Some(status)) => break (guard, Ok(status)),
                        Ok(None) => {
                            // Still running: no exit could be watched (observe_exit
                            // failed). Look again, unlocked, a moment later.
                            drop(guard);
                            std::thread::sleep(EXIT_POLL);
                        }
                        Err(e) => break (guard, Err(e)),
                    }
                };
                #[cfg(windows)]
                let status = child.wait();
                #[cfg(windows)]
                let mut exit_guard = waiter_state
                    .exited
                    .lock()
                    .unwrap_or_else(|p| p.into_inner());
                match status {
                    Ok(status) => {
                        *exit_guard = Some(Exit {
                            // node-pty reports WEXITSTATUS (zero) plus the signal
                            // for a signal exit; portable-pty otherwise uses 1.
                            code: if status.signal().is_some() {
                                0
                            } else {
                                status.exit_code()
                            },
                            signal: signal_number(status.signal()),
                        });
                    }
                    Err(e) => {
                        // A failed wait may mean another reaper already consumed
                        // the child. Do not signal a potentially reused Unix PID.
                        *exit_guard = Some(Exit {
                            code: 1,
                            signal: None,
                        });
                        waiter_state.fail(e.to_string(), &wake);
                    }
                }
                drop(exit_guard);
                let mut input = waiter_state.input.lock().unwrap_or_else(|p| p.into_inner());
                input.closed = true;
                input.queue.clear();
                input.bytes = 0;
                drop(input);
                waiter_state.ready.notify_all();
                wake.notify();
                // A background job can hold the terminal past the shell's exit;
                // like node-pty, end the output once nothing is pending, or at
                // the reader's deadline when the job never stops writing.
                #[cfg(unix)]
                waiter_state.end_output(EXIT_OUTPUT_GRACE);
            });
        if let Err(e) = wait_start {
            result.close();
            return Err(error(e));
        }
        // Thread/resource failures happen before the command can have effects.
        // Drop closes the waiting workers if spawning fails.
        let child = launch()?;
        result.pid = child
            .process_id()
            .expect("spawned PTY child has a process id");
        #[cfg(windows)]
        {
            let killer = child.clone_killer();
            let plain: &dyn ChildKiller = &*killer;
            let win = plain.downcast_ref::<portable_pty::win::WinChildKiller>();
            result.job = win
                .and_then(|k| crate::pane_stop_win::RawJob::duplicate(k.job_handle() as _))
                .map(Arc::new);
            if let (Some(job), Some(win)) = (&result.job, win) {
                let limit: Arc<dyn crate::pane_stop_win::JobLimit> = job.clone();
                crate::pane_stop_win::register(Arc::downgrade(&limit));
                static NEXT_REAPER_ID: std::sync::atomic::AtomicU64 =
                    std::sync::atomic::AtomicU64::new(1);
                let id = NEXT_REAPER_ID.fetch_add(1, Ordering::Relaxed);
                let console = result.master.as_ref().and_then(|master| {
                    let master: &dyn MasterPty = &**master;
                    // Nobody has this pane yet, so nothing closes them here.
                    master
                        .downcast_ref::<portable_pty::win::conpty::ConPtyMasterPty>()?
                        .with_handles(|c| [c.control, c.host, c.output, c.input].map(|h| h as _))
                });
                crate::pane_reaper_win::hand_over(id, job, win.process_handle() as _, console);
                result.reaper_id = Some(id);
            }
            result.killer = Some(Arc::new(Mutex::new(killer)));
        }
        // The receiver cannot exit before receiving the child.
        if let Err(e) = child_tx.send(child) {
            let mut child = e.0;
            let _ = child.kill();
            return Err(Error::from_reason("PTY waiter unavailable"));
        }
        Ok(result)
    }

    fn start_reader(&mut self, tx: SyncSender<Vec<u8>>) -> Result<()> {
        let closed = || Error::from_reason("PTY_CLOSED");
        let mut reader = self
            .master
            .as_ref()
            .ok_or_else(closed)?
            .try_clone_reader()
            .map_err(error)?;
        let state = self.state.clone();
        let wake = self.wake.clone().ok_or_else(closed)?;
        #[cfg(unix)]
        let io = self.io.clone().ok_or_else(closed)?;
        let started = std::thread::Builder::new()
            .name("wmux-pty-reader".into())
            .spawn(move || {
                let _worker = Worker::enter();
                #[cfg(unix)]
                let wait_readable = || io.wait(libc::POLLIN, -1);
                #[cfg(windows)]
                let wait_readable = || Ok(());
                run_reader(
                    &mut reader,
                    tx,
                    &state,
                    &|| wake.notify(),
                    &wait_readable,
                    &SystemClock,
                );
            })
            .map_err(error)?;
        #[cfg(windows)]
        {
            self.reader = Some(started);
        }
        #[cfg(unix)]
        drop(started);
        Ok(())
    }
}

#[napi]
impl NativeTransport {
    #[napi(getter, catch_unwind)]
    pub fn pid(&self) -> u32 {
        self.pid
    }

    #[napi(catch_unwind)]
    pub fn read(&mut self, paused: Option<bool>) -> TransportRead {
        let result = self.drain(paused);
        TransportRead {
            data: result.data.into(),
            eof: result.eof,
            child_exited: result.child_exited,
            exit_code: result.exit_code,
            signal: result.signal,
            error: result.error,
            pending_input_bytes: result.pending_input_bytes,
            more: result.more,
        }
    }

    /// A refused decode throws; its bytes are kept, ahead of any later output,
    /// for the next read, and nothing else the read would report is consumed.
    #[napi(catch_unwind)]
    pub fn read_chunk(&mut self, paused: Option<bool>) -> Result<TransportChunkRead, ErrorCode> {
        Ok(self.read_chunk_raw(paused)?)
    }

    #[napi(getter, catch_unwind)]
    pub fn pending_input_bytes(&self) -> u32 {
        self.state
            .input
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .bytes as u32
    }

    /// Holds the output under `reason` (capability `transport-holds-v1`):
    /// reads take nothing while any reason holds, so the reader stops at a
    /// full channel and the program waits in its own write() once the PTY's
    /// buffer fills too. Holding a reason twice holds it once. False, and
    /// nothing held, once the transport closed, the output ended or the
    /// child exited. While the output is being left (`leave_output`) it is
    /// true, also after the last of it was read, but the reason holds only
    /// once the move is called off.
    #[napi(catch_unwind)]
    pub fn hold(&self, reason: String) -> bool {
        if self.state.closed.load(Ordering::Acquire)
            || (self.ended() && !self.state.leave.load(Ordering::Acquire))
            || self
                .state
                .exited
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .is_some()
        {
            return false;
        }
        let mut holds = self.state.holds.lock().unwrap_or_else(|p| p.into_inner());
        if !holds.contains(&reason) {
            holds.push(reason);
        }
        true
    }

    /// Lets go of `reason` only; other reasons keep holding. True when that
    /// left no reason, so the caller reads again.
    #[napi(catch_unwind)]
    pub fn release(&self, reason: String) -> bool {
        let mut holds = self.state.holds.lock().unwrap_or_else(|p| p.into_inner());
        let Some(at) = holds.iter().position(|held| *held == reason) else {
            return false;
        };
        holds.remove(at);
        holds.is_empty()
    }

    /// Whether any reason holds the output now.
    #[napi(getter, catch_unwind)]
    pub fn held(&self) -> bool {
        self.state.output_held()
    }

    /// Milliseconds the reader has waited on a full channel since the spawn,
    /// a wait under way included.
    #[napi(getter, catch_unwind)]
    pub fn reader_blocked_ms(&self) -> f64 {
        self.state.blocked_for().as_secs_f64() * 1000.0
    }

    /// Output bytes sent but not read yet (carried ones aside): a delayed
    /// pump runs early once enough waits. One lock, no syscall.
    #[napi(getter, catch_unwind)]
    pub fn queued_output_bytes(&self) -> u32 {
        *self.state.queued.lock().unwrap_or_else(|p| p.into_inner()) as u32
    }

    #[napi(catch_unwind)]
    pub fn write(&self, data: Uint8Array) -> Result<(), ErrorCode> {
        let mut input = self.state.input.lock().map_err(|e| napi_error(error(e)))?;
        if enqueue(&mut input, &data)? {
            self.state.ready.notify_one();
        }
        Ok(())
    }

    #[napi(catch_unwind)]
    pub fn resize(&self, cols: u32, rows: u32) -> Result<()> {
        self.master
            .as_ref()
            .ok_or_else(|| Error::from_reason("PTY_CLOSED"))?
            .resize(size(cols, rows)?)
            .map_err(error)
    }

    #[napi(catch_unwind)]
    pub fn clear(&self) {
        if let Some(master) = &self.master {
            master.clear();
        }
    }

    /// Make a top-level window the owner of the pane's console window (Windows, the
    /// bundled conpty.dll only), so a window a console program parents to it, such as
    /// a sign-in prompt, opens above that window. `handle` is the HWND's bytes in native
    /// byte order, as BrowserWindow.getNativeWindowHandle() returns it. Returns whether
    /// the request reached ConPTY, which applies it asynchronously; false for a handle
    /// of the wrong size or a NULL one, a closed PTY, or a ConPTY without the call.
    #[napi(catch_unwind)]
    pub fn set_parent_window(&self, handle: Uint8Array) -> bool {
        let Some(hwnd) = native_window_handle(&handle[..]) else {
            return false;
        };
        self.master
            .as_ref()
            .is_some_and(|master| master.set_parent_window(hwnd))
    }

    /// Signals the child (SIGHUP by default) and, on Unix, its foreground group.
    /// A SIGHUP is a hangup: it arms the session sweep HANGUP_GRACE later, which
    /// runs once the root's exit is seen, also with no close() after it. Only
    /// close() SIGKILLs a root that ignored it. A SIGKILL sweeps the session now.
    #[napi(catch_unwind)]
    pub fn kill(&self, signal: Option<u32>) -> Result<()> {
        let exited = self.state.exited.lock().map_err(error)?;
        if exited.is_some() || self.pid == 0 {
            return Ok(());
        }
        #[cfg(unix)]
        {
            let signal = signal.unwrap_or(libc::SIGHUP as u32) as i32;
            if !(1..=64).contains(&signal) {
                return Err(Error::from_reason("Invalid signal"));
            }
            if signal == libc::SIGHUP {
                // The hangup decides the sweep, under `exited` (see the waiter).
                arm(&self.state.sweep);
            }
            if let Some(group) = self.master.as_ref().and_then(|m| m.process_group_leader()) {
                if group > 0 {
                    unsafe {
                        libc::kill(-group, signal);
                    }
                }
            }
            let root = (unsafe { libc::kill(self.pid as i32, signal) } != 0)
                .then(std::io::Error::last_os_error);
            if signal == libc::SIGKILL {
                // After the root's own SIGKILL: a child it forks during the scan
                // is already in the session, and the root forks nothing after.
                signal_session(self.pid as i32, signal);
                *self.state.sweep.lock().unwrap_or_else(|p| p.into_inner()) = Sweep::Done;
            }
            if let Some(e) = root {
                if e.raw_os_error() != Some(libc::ESRCH) {
                    return Err(error(e));
                }
            }
            Ok(())
        }
        #[cfg(windows)]
        {
            if signal.is_some() {
                return Err(Error::from_reason("Signals are unsupported on Windows"));
            }
            if let Some(killer) = &self.killer {
                killer.lock().map_err(error)?.kill().map_err(error)
            } else {
                Ok(())
            }
        }
    }

    #[napi(catch_unwind)]
    pub fn close(&mut self) {
        if self.state.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        #[cfg(unix)]
        {
            self.state
                .cancel
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .take();
        }
        // Dropping the master hangs the terminal up (SIGHUP to the shell), after
        // the caller's own kill() as a rule. Both need time to be acted on:
        // whatever still runs in the session is killed only at the deadline.
        #[cfg(unix)]
        let sweep_at = self.arm_sweep();
        #[cfg(unix)]
        let (state, pid) = (self.state.clone(), self.pid as i32);
        // Its copy of the master keeps the terminal open like the master does.
        #[cfg(unix)]
        let io = self.io.take();
        #[cfg(windows)]
        let stop = (
            self.killer.take(),
            self.job.take(),
            self.stop_started.clone(),
            self.pid,
            self.reaper_id,
            self.host,
        );
        let master = self.master.take();
        self.receiver.take();
        // It keeps Node running for as long as anything holds it.
        self.wake.take();
        // A reader waiting for room sees `closed` (set above) under this lock.
        drop(self.state.queued.lock().unwrap_or_else(|p| p.into_inner()));
        self.state.room.notify_all();
        let mut input = self.state.input.lock().unwrap_or_else(|p| p.into_inner());
        input.closed = true;
        input.queue.clear();
        input.bytes = 0;
        drop(input);
        self.state.ready.notify_all();
        // ClosePseudoConsole can wait on Windows: release it off Node.
        std::thread::spawn(move || {
            let _worker = Worker::enter();
            #[cfg(windows)]
            let master = {
                let (killer, job, started, pid, reaper_id, host) = stop;
                stop_pane(killer, job, &started, pid, reaper_id, host, master);
                None::<Box<dyn MasterPty + Send>>
            };
            drop(master);
            #[cfg(unix)]
            drop(io);
            // A root that ignored the hangup dies now, and the waiter then sweeps
            // its session. Unreaped: the waiter reaps only under this lock.
            #[cfg(unix)]
            if let Some(at) = sweep_at {
                std::thread::sleep(at.saturating_duration_since(Instant::now()));
                let exited = state.exited.lock().unwrap_or_else(|p| p.into_inner());
                if exited.is_none() {
                    unsafe {
                        libc::kill(pid, libc::SIGKILL);
                    }
                }
            }
        });
    }
}
/// A pane as `hand_over` leaves it with another process.
#[napi(object)]
pub struct HandedPane {
    /// The handles' values in that process.
    pub handles: Vec<String>,
    /// The start of a character whose rest is still in the pipe.
    pub partial: Buffer,
}

/// Moving a running pane to another process (capability `pane-handover-v1`,
/// docs/internal/pane-handover.md). In order: `leave_output`, reads until
/// `eof`, `hand_over`, `let_go`; or `resume_output` when it is called off.
#[cfg(windows)]
#[napi]
impl NativeTransport {
    /// Stop reading: what the pane prints from here on waits in its pipe. The
    /// reads go on until `eof` returns the last of what was taken out of it.
    /// Fails, with nothing changed, when what stops the reader cannot start.
    #[napi(catch_unwind)]
    pub fn leave_output(&self) -> Result<()> {
        use std::os::windows::io::{AsHandle, AsRawHandle};
        #[link(name = "kernel32")]
        extern "system" {
            fn CancelSynchronousIo(thread: *mut std::ffi::c_void) -> i32;
        }
        let Some(reader) = &self.reader else {
            return Ok(());
        };
        // Once `exit` closes the console, the output ends by itself.
        if self.master.is_none() || self.state.leave.load(Ordering::Acquire) {
            return Ok(());
        }
        let thread = reader.as_handle().try_clone_to_owned().map_err(error)?;
        // It waits for `leave`: a read cancelled before that is a read error.
        let (left, wait) = sync_channel::<()>(1);
        std::thread::Builder::new()
            .name("wmux-pty-leave".into())
            .spawn(move || {
                let _worker = Worker::enter();
                if wait.recv().is_err() {
                    return;
                }
                // Nothing is cancelled while the reader is between two reads, so
                // it is asked until it has stopped.
                while !ends_within(thread.as_raw_handle(), 5) {
                    unsafe { CancelSynchronousIo(thread.as_raw_handle()) };
                }
            })
            .map_err(error)?;
        self.leave();
        let _ = left.send(());
        Ok(())
    }

    /// Read on after `leave_output` and `eof`.
    #[napi(catch_unwind)]
    pub fn resume_output(&mut self) -> Result<()> {
        self.read_on()
    }

    /// Copy the pane's handles into the process `holder`.
    /// Null when the pane cannot move: its shell exited, it runs on the in-box
    /// ConPTY, or input is still waiting for its program.
    #[napi(catch_unwind)]
    pub fn hand_over(&self, holder: u32) -> Result<Option<HandedPane>> {
        use portable_pty::win::{conpty::ConPtyMasterPty, WinChildKiller};
        if !self.output_left() {
            return Err(Error::from_reason("The output is still being read"));
        }
        let exited = self.state.exited.lock().map_err(error)?;
        if exited.is_some() || self.pending_input_bytes() > 0 {
            return Ok(None);
        }
        let (Some(master), Some(killer)) = (&self.master, &self.killer) else {
            return Ok(None);
        };
        let killer = killer.lock().map_err(error)?;
        let (master, killer): (&dyn MasterPty, &dyn ChildKiller) = (&**master, &**killer);
        let (Some(master), Some(shell)) = (
            master.downcast_ref::<ConPtyMasterPty>(),
            killer.downcast_ref::<WinChildKiller>(),
        ) else {
            return Ok(None);
        };
        let held = pane_handover_win::open_holder(holder)
            .and_then(|holder| pane_handover_win::give(master, shell, &holder))
            .map_err(error)?;
        Ok(held.map(|held| HandedPane {
            handles: held.values().iter().map(usize::to_string).collect(),
            partial: self.decoder.pending().to_vec().into(),
        }))
    }

    /// Undo `hand_over`, before `resume_output`.
    #[napi(catch_unwind)]
    pub fn take_back(&self, holder: u32, pane: HandedPane) -> Result<()> {
        let held = pane_handover_win::HeldPane::parse(&pane.handles)
            .ok_or_else(|| Error::from_reason("Not a held pane's handles"))?;
        let holder = pane_handover_win::open_holder(holder).map_err(error)?;
        pane_handover_win::take_back(held, &holder);
        Ok(())
    }

    /// Forget a pane that was handed over: `close` no longer stops it.
    #[napi(catch_unwind)]
    pub fn let_go(&mut self) {
        self.stop_started.store(true, Ordering::Release);
        // Closing this process's side could still reach the shared console
        // host, so its handles stay open until the process ends.
        std::mem::forget(self.master.take());
        std::mem::forget((self.killer.take(), self.job.take()));
        self.close();
    }

    /// Go on with a pane that `holder` holds, from what `hand_over` returned.
    #[napi(factory, catch_unwind)]
    pub fn adopt(
        holder: &pane_handover_win::PaneHolder,
        pane: HandedPane,
        cols: u32,
        rows: u32,
        notify: Function<(), ()>,
        conpty_dll: String,
    ) -> Result<Self> {
        let size = size(cols, rows)?;
        let held = pane_handover_win::HeldPane::parse(&pane.handles)
            .ok_or_else(|| Error::from_reason("Not a held pane's handles"))?;
        let dll = std::path::Path::new(&conpty_dll);
        let (master, child) = pane_handover_win::take(held, &holder.process, size, dll)
            .map_err(Error::from_reason)?;
        let shell = child.as_raw_handle();
        // Read while the shell runs: once it ended, nothing names its console.
        let host = shell
            .and_then(|s| crate::pane_stop_win::console_host_of(s as _))
            .filter(|host| *host != 0);
        let mut adopted = Self::start(Box::new(master), wake_of(notify)?, move || {
            Ok(Box::new(child))
        })?;
        adopted.host = host;
        adopted.decoder = NativeOutputDecoder::after(&pane.partial);
        Ok(adopted)
    }
}

impl NativeTransport {
    /// The reader stopped at `leave_output` and all it had read was returned.
    fn output_left(&self) -> bool {
        self.state.leave.load(Ordering::Acquire) && self.ended()
    }
    /// While the output is left, the child's exit is not told: what it printed
    /// last is still in the PTY, for `resume_output` to read, also at a later
    /// try than the first.
    fn exit_waits(&self) -> bool {
        self.state.leave.load(Ordering::Acquire) && !self.given_up
    }
    /// Nothing reads from here on but what was read already. Also lifts what
    /// holds the output (`output_held`): a viewer must not keep it from ending.
    /// False when it was asked to already.
    fn leave(&self) -> bool {
        !self.state.leave.swap(true, Ordering::AcqRel)
    }
    #[cfg(unix)]
    fn wake_left_reader(&self) {
        if let Some(cancel) = &*self.state.cancel.lock().unwrap_or_else(|p| p.into_inner()) {
            let _ = (&*cancel).write(&[0]);
        }
    }
    fn read_on(&mut self) -> Result<()> {
        if !self.output_left() {
            return Err(Error::from_reason("The output is still being read"));
        }
        self.state.leave.store(false, Ordering::Release);
        let (tx, rx) = sync_channel::<Vec<u8>>(CHANNEL_READS);
        if let Err(e) = self.start_reader(tx) {
            // Still left, so that it can be tried again.
            self.state.leave.store(true, Ordering::Release);
            return Err(e);
        }
        self.receiver = Some(rx);
        self.eof = false;
        Ok(())
    }
}

#[napi]
impl NativeTransport {
    /// No `resume_output` worked and none will be tried: the next read tells
    /// the child's exit when there is one, without the output left behind.
    #[napi(catch_unwind)]
    pub fn give_up_output(&mut self) {
        self.given_up = true;
    }
}

/// The same on Unix, where the pane goes to this process's next image: the
/// daemon calls execve, and its panes stay its children. A pane is then its
/// PTY's descriptor and its shell's pid.
#[cfg(unix)]
#[napi]
impl NativeTransport {
    /// Stop reading: what the pane prints from here on waits in the PTY. The
    /// reads go on until `eof` returns the last of what was taken out of it.
    #[napi(catch_unwind)]
    pub fn leave_output(&self) {
        // One wake for one `resume_output`, which takes it out again: a second
        // one left behind would read as a close, and end the pane.
        if !self.leave() {
            return;
        }
        // Wakes a reader waiting on the terminal, which then sees `leave`.
        self.wake_left_reader();
    }

    /// Read on after `leave_output` and `eof`.
    #[napi(catch_unwind)]
    pub fn resume_output(&mut self) -> Result<()> {
        let left = self.output_left();
        if let (true, Some(io)) = (left, &self.io) {
            let _ = (&io.cancel).read(&mut [0]);
            self.state.reader_done.store(false, Ordering::Release);
        }
        let going = self.read_on();
        if left && going.is_err() {
            // Still left, with its wake back: without one, the next try would
            // wait for it on the thread every pane needs.
            self.state.reader_done.store(true, Ordering::Release);
            self.wake_left_reader();
        }
        if going.is_ok() && self.state.child_exited() {
            // The waiter saw the left reader's end and is gone, and a background
            // job can hold the terminal open: end this reader as it would have.
            let state = self.state.clone();
            let ending = std::thread::Builder::new()
                .name("wmux-pty-end".into())
                .spawn(move || {
                    let _worker = Worker::enter();
                    state.end_output(EXIT_OUTPUT_GRACE);
                });
            if ending.is_err() {
                self.state.end_output(Duration::ZERO);
            }
        }
        going
    }

    /// Keep the pane's PTY open across an exec of this process (`holder` is
    /// its own pid). Null when the pane cannot move: its shell exited, or
    /// input is still waiting for its program.
    #[napi(catch_unwind)]
    pub fn hand_over(&self, holder: u32) -> Result<Option<HandedPane>> {
        if holder != std::process::id() {
            return Err(Error::from_reason("A pane stays in its process here"));
        }
        if !self.output_left() {
            return Err(Error::from_reason("The output is still being read"));
        }
        let exited = self.state.exited.lock().map_err(error)?;
        if exited.is_some() || self.pending_input_bytes() > 0 {
            return Ok(None);
        }
        let Some(fd) = self.master.as_ref().and_then(|m| m.as_raw_fd()) else {
            return Ok(None);
        };
        // Not close-on-exec, unlike every descriptor this module opens.
        let kept = unsafe { libc::fcntl(fd, libc::F_DUPFD, 3) };
        if kept < 0 {
            return Err(error(std::io::Error::last_os_error()));
        }
        Ok(Some(HandedPane {
            handles: vec![kept.to_string(), self.pid.to_string()],
            partial: self.decoder.pending().to_vec().into(),
        }))
    }

    /// Undo `hand_over`, before `resume_output`.
    #[napi(catch_unwind)]
    pub fn take_back(&self, _holder: u32, pane: HandedPane) -> Result<()> {
        let (fd, _) = crate::pane_handover_unix::parse(&pane.handles)
            .ok_or_else(|| Error::from_reason("Not a kept pane"))?;
        unsafe { libc::close(fd) };
        Ok(())
    }

    /// Forget a pane that was handed over: `close` no longer stops it. The
    /// copy that crosses the exec keeps its terminal from hanging up.
    #[napi(catch_unwind)]
    pub fn let_go(&mut self) {
        // A pid of 0 is what kill() and close() take for "no child".
        self.pid = 0;
        self.close();
    }

    /// Go on with a pane that `hand_over` kept open before the exec.
    #[napi(factory, catch_unwind)]
    pub fn adopt(
        _holder: &crate::pane_handover_unix::PaneHolder,
        pane: HandedPane,
        cols: u32,
        rows: u32,
        notify: Function<(), ()>,
        _conpty_dll: Option<String>,
    ) -> Result<Self> {
        let size = size(cols, rows)?;
        let (master, child) =
            crate::pane_handover_unix::take(&pane.handles).map_err(Error::from_reason)?;
        let _ = master.resize(size);
        let io = UnixIo::new(
            master
                .as_raw_fd()
                .ok_or_else(|| Error::from_reason("PTY has no file descriptor"))?,
        )
        .map_err(error)?;
        let mut adopted = Self::start(master, io, wake_of(notify)?, move || Ok(Box::new(child)))?;
        adopted.decoder = NativeOutputDecoder::after(&pane.partial);
        Ok(adopted)
    }
}

/// Whether the thread or process behind `handle` ends within `ms`.
#[cfg(windows)]
fn ends_within(handle: std::os::windows::io::RawHandle, ms: u32) -> bool {
    #[link(name = "kernel32")]
    extern "system" {
        fn WaitForSingleObject(handle: *mut std::ffi::c_void, ms: u32) -> u32;
    }
    (unsafe { WaitForSingleObject(handle, ms) }) == 0
}

impl NativeTransport {
    /// The session sweep's deadline when the child is still unreaped: the
    /// hangup's own when kill() armed it already.
    #[cfg(unix)]
    fn arm_sweep(&self) -> Option<Instant> {
        let exited = self.state.exited.lock().unwrap_or_else(|p| p.into_inner());
        if exited.is_some() || self.pid == 0 {
            return None;
        }
        arm(&self.state.sweep)
    }
    /// `read_chunk`'s body.
    fn read_chunk_raw(&mut self, paused: Option<bool>) -> CallResult<TransportChunkRead> {
        let data = self.take_output(paused);
        let exit = self.exit();
        let bytes_read = data.len() as u32;
        // The exit is final only once the output ended (`report`).
        let finish = self.ended() && exit.is_some() && !self.exit_waits();
        let chunk = match self.decoder.try_decode(data, finish) {
            Ok(chunk) => chunk,
            Err((failed, data)) => {
                self.keep(data);
                return Err(failed.into());
            }
        };
        let result = self.report(Vec::new(), exit);
        Ok(TransportChunkRead {
            chunk,
            bytes_read,
            eof: result.eof,
            child_exited: result.child_exited,
            exit_code: result.exit_code,
            signal: result.signal,
            error: result.error,
            pending_input_bytes: result.pending_input_bytes,
            more: result.more,
        })
    }

    /// The output ended and all of it was returned: nothing is carried (a
    /// refused join or decode carries bytes past the reader's end).
    fn ended(&self) -> bool {
        self.eof && self.carry.is_empty()
    }

    fn drain(&mut self, paused: Option<bool>) -> RawTransportRead {
        let data = self.take_output(paused);
        let exit = self.exit();
        self.report(data, exit)
    }

    /// Reads joined into one batch of at most BATCH_BYTES, carried ones first. The first is moved, not copied, so a read always
    /// makes progress without allocating; a read that cannot be joined (a
    /// refused allocation) is carried to the next call. A carried batch (a
    /// refused decode's) counts its bytes, not one read: a full one goes
    /// alone. No byte is ever dropped, and none is reordered.
    fn take_output(&mut self, paused: Option<bool>) -> Vec<u8> {
        let mut bytes = Vec::new();
        self.capped = false;
        if paused.unwrap_or(false) || self.state.output_held() {
            return bytes;
        }
        while let Some(chunk) = self.carry.pop_front() {
            if !bytes.is_empty() && bytes.len() + chunk.len() > BATCH_BYTES {
                self.carry.push_front(chunk);
                return bytes;
            }
            if let Err(chunk) = join(&mut bytes, chunk) {
                self.carry.push_front(chunk);
                return bytes;
            }
        }
        let Some(rx) = &self.receiver else {
            return bytes;
        };
        // Received bytes free room for the reader, carried or joined alike.
        let mut received = 0;
        while bytes.len() + READ_BYTES <= BATCH_BYTES {
            match rx.try_recv() {
                Ok(data) => {
                    received += data.len();
                    if let Err(data) = join(&mut bytes, data) {
                        // The carry was emptied above: this one is its only entry.
                        self.carry.push_front(data);
                        break;
                    }
                }
                Err(TryRecvError::Disconnected) => {
                    self.eof = true;
                    break;
                }
                Err(TryRecvError::Empty) => break,
            }
        }
        // Stopped by the cap, not by an empty or ended channel: a finished
        // reader's end is only seen by the next take.
        self.capped = !self.eof && self.carry.is_empty() && bytes.len() + READ_BYTES > BATCH_BYTES;
        self.state.taken(received);
        bytes
    }

    /// Hands a batch back for the next read, ahead of anything carried.
    fn keep(&mut self, data: Vec<u8>) {
        if data.is_empty() {
            return;
        }
        // take_output leaves at most one entry: this is the second.
        debug_assert!(self.carry.len() < self.carry.capacity());
        self.carry.push_front(data);
    }

    fn exit(&mut self) -> Option<Exit> {
        let exit = self
            .state
            .exited
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        // Inbox ConPTY may keep stdout open until ClosePseudoConsole. Its
        // blocking final drain belongs off Node while the reader keeps draining.
        // Not while the output is left: reading on needs the console.
        #[cfg(windows)]
        if exit.is_some() && !self.exit_waits() {
            if let Some(master) = self.master.take() {
                let killer = self.killer.clone();
                let job = self.job.clone();
                let started = self.stop_started.clone();
                let pid = self.pid;
                let (reaper_id, host) = (self.reaper_id, self.host);
                std::thread::spawn(move || {
                    let _worker = Worker::enter();
                    stop_pane(killer, job, &started, pid, reaper_id, host, Some(master));
                });
            }
        }
        exit
    }

    /// What a read reports besides its bytes; takes the recorded error. The
    /// end of the output (and so the exit) is reported once nothing is
    /// carried, or a read that takes no bytes (paused) would end the output
    /// before the carried bytes. Output that was left ends without the exit
    /// (`exit_waits`).
    fn report(&self, data: Vec<u8>, exit: Option<Exit>) -> RawTransportRead {
        let ended = self.ended();
        let told = ended && !self.exit_waits();
        RawTransportRead {
            data,
            eof: ended,
            child_exited: exit.is_some(),
            exit_code: if told {
                exit.as_ref().map(|e| e.code)
            } else {
                None
            },
            signal: if told {
                exit.and_then(|e| e.signal)
            } else {
                None
            },
            error: self
                .state
                .error
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .take(),
            pending_input_bytes: self
                .state
                .input
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .bytes as u32,
            more: self.capped
                || !self.carry.is_empty()
                || *self.state.queued.lock().unwrap_or_else(|p| p.into_inner()) > 0,
        }
    }
}
impl Drop for NativeTransport {
    fn drop(&mut self) {
        self.close();
    }
}

/// A pane's stop on Windows (#3768), once per pane, whichever of close() and
/// a shell exit comes first: clear the job's kill-on-close limit, end the
/// shell and close the pseudoconsole, then after the grace terminate what is
/// neither windowed nor kept (`pane_stop_plan`). With the "keep background
/// processes" setting, or once a clean daemon exit began, only the shell
/// ends. Runs off Node: the grace blocks.
#[cfg(windows)]
fn stop_pane(
    killer: Option<Arc<Mutex<Box<dyn ChildKiller + Send + Sync>>>>,
    job: Option<Arc<crate::pane_stop_win::RawJob>>,
    started: &AtomicBool,
    pid: u32,
    reaper_id: Option<u64>,
    host: Option<u32>,
    master: Option<Box<dyn MasterPty + Send>>,
) {
    if started.swap(true, Ordering::AcqRel) {
        drop(master);
        return;
    }
    // This stop decides what stays: a later crash must not stop it again.
    if let Some(id) = reaper_id {
        crate::pane_reaper_win::release(id);
    }
    // An owned killer, so a kill() from Node never waits on this stop's lock.
    let own = killer.and_then(|k| k.lock().ok().map(|k| k.clone_killer()));
    let win = own.as_ref().and_then(|k| {
        let plain: &dyn ChildKiller = &**k;
        plain.downcast_ref::<portable_pty::win::WinChildKiller>()
    });
    if let (Some(win), Some(job)) = (win, job.as_ref()) {
        let mut ops = crate::pane_stop_win::WinStop::new(
            job.clone(),
            win.process_handle() as _,
            host,
            move || drop(master),
        );
        // Nothing reads the report yet: the daemon's pane-close line counts
        // POSIX stops only.
        let _ = crate::pane_stop_plan::run_stop(&mut ops, pid, crate::pane_stop_win::keep_now());
        return;
    }
    // No job to read: end the shell and close the console, as a terminal
    // does. Its job keeps its limit, so its last handle ends every member.
    eprintln!(
        "[terminal-core] pane pid {pid}: its job could not be read; a close ends every process it started"
    );
    if let Some(mut k) = own {
        let _ = k.kill();
    }
    drop(master);
}
fn error(e: impl std::fmt::Display) -> Error {
    Error::from_reason(e.to_string())
}

/// Adds `chunk` to a read batch: moved when the batch is empty, else copied
/// onto it. A refused copy hands the chunk back.
fn join(bytes: &mut Vec<u8>, chunk: Vec<u8>) -> std::result::Result<(), Vec<u8>> {
    if bytes.is_empty() {
        *bytes = chunk;
        return Ok(());
    }
    // Bounded by BATCH_BYTES (256 KiB) per batch.
    fallible::try_extend(bytes, &chunk, "a batch of PTY reads").map_err(|_| chunk)
}

/// Queues one write for the writer thread; whether anything was queued. A
/// refused copy leaves the queue as it was.
fn enqueue(input: &mut Input, data: &[u8]) -> CallResult<bool> {
    if input.closed {
        return Err(CallError::reason("PTY_CLOSED"));
    }
    let queued = input
        .bytes
        .checked_add(data.len())
        .filter(|&n| n <= INPUT_LIMIT)
        .ok_or_else(|| CallError::reason("PTY_BACKPRESSURE: input queue is full"))?;
    if data.is_empty() {
        return Ok(false);
    }
    // Bounded by INPUT_LIMIT (8 MiB) queued, this write included.
    let copy = fallible::try_copy(data, "the PTY input queue")?;
    fallible::try_reserve_deque(&mut input.queue, 1, "the PTY input queue")?;
    input.bytes = queued;
    input.queue.push_back(copy);
    Ok(true)
}

/// The reader thread: forwards each read to the channel until the output
/// ends. A copy refused for READ_RETRY_FOR (copy_read) or a panic ends this
/// one session's output, with the error recorded for its next read (the seam
/// message, or the panic's; present even when that message is empty, so JS
/// tells it from a clean EOF by its presence); no other session sees it. On Windows the pipe is then still read to EOF and
/// discarded, as after close: older ConPTY versions block ClosePseudoConsole
/// until their output is drained.
fn run_reader(
    reader: &mut dyn Read,
    tx: SyncSender<Vec<u8>>,
    state: &State,
    notify: &dyn Fn(),
    wait_readable: &dyn Fn() -> std::io::Result<()>,
    clock: &dyn RetryClock,
) {
    let mut buffer = [0; READ_BYTES];
    let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        read_loop(
            reader,
            &tx,
            &mut buffer,
            state,
            notify,
            wait_readable,
            clock,
        )
    }));
    let stopped = match outcome {
        Ok(stopped) => stopped,
        Err(panic) => {
            state.record(format!("PTY_READER_PANIC: {}", panic_message(&*panic)));
            true
        }
    };
    // Before the channel's end, which lets `resume_output` start the next
    // reader: that one is not done.
    #[cfg(unix)]
    state.reader_done.store(true, Ordering::Release);
    drop(tx);
    #[cfg(windows)]
    if stopped {
        // The error and the end of the output are reported before the drain.
        notify();
        discard(reader, &mut buffer);
    }
    #[cfg(unix)]
    let _ = stopped;
    notify();
}

/// Returns true when the output stopped on a refused copy (the error is
/// recorded), false when it ended.
fn read_loop(
    reader: &mut dyn Read,
    tx: &SyncSender<Vec<u8>>,
    buffer: &mut [u8; READ_BYTES],
    state: &State,
    notify: &dyn Fn(),
    wait_readable: &dyn Fn() -> std::io::Result<()>,
    clock: &dyn RetryClock,
) -> bool {
    #[cfg(windows)]
    let _ = wait_readable;
    #[cfg(unix)]
    let mut stop_by: Option<Instant> = None;
    loop {
        #[cfg(unix)]
        if state.closed.load(Ordering::Acquire) {
            return false;
        }
        if state.leave.load(Ordering::Acquire) {
            return false;
        }
        match reader.read(buffer) {
            Ok(0) => return false,
            Ok(n) => {
                // Older ConPTY versions block ClosePseudoConsole until their
                // output is drained. After disposal, discard bytes until EOF
                // instead of abandoning the pipe while the close worker is
                // using it.
                #[cfg(windows)]
                if state.closed.load(Ordering::Acquire) {
                    continue;
                }
                let Some(chunk) = copy_read(&buffer[..n], state, clock) else {
                    return true;
                };
                if !state.send(tx, chunk) {
                    #[cfg(windows)]
                    continue;
                    #[cfg(unix)]
                    return false;
                }
                notify();
                // Output that never pauses would never reach the check
                // below: end it at a deadline instead.
                #[cfg(unix)]
                if state.stop_reading.load(Ordering::Acquire)
                    && Instant::now()
                        >= *stop_by.get_or_insert_with(|| Instant::now() + EXIT_OUTPUT_GRACE)
                {
                    return false;
                }
            }
            // Interrupted by `leave_output`, before it took anything.
            #[cfg(windows)]
            Err(_) if state.leave.load(Ordering::Acquire) => return false,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            #[cfg(unix)]
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                // Nothing is pending: an exited shell's output ends here.
                if state.stop_reading.load(Ordering::Acquire) {
                    return false;
                }
                if let Err(e) = wait_readable() {
                    if state.closed.load(Ordering::Acquire) || state.leave.load(Ordering::Acquire) {
                        return false;
                    }
                    // Stopped while waiting: read what is pending first.
                    if state.stop_reading.load(Ordering::Acquire) {
                        continue;
                    }
                    state.record(e.to_string());
                    notify();
                    return false;
                }
            }
            // Unix PTYs may signal slave closure with EIO.
            Err(e) if cfg!(unix) && e.raw_os_error() == Some(5) => return false,
            Err(e) => {
                state.record(e.to_string());
                notify();
                return false;
            }
        }
    }
}

/// How long the reader tries a refused copy of a read again before it ends
/// the session's output: as long as JS tries a refused decode again.
const READ_RETRY_FOR: Duration = Duration::from_secs(30);
/// The longest wait between two tries of a refused read copy.
const READ_RETRY_WAIT: Duration = Duration::from_millis(100);

/// The time and the wait of the reader's retries (`copy_read`): the
/// system's, or a test's, which moves on only when asked.
trait RetryClock {
    fn now(&self) -> Instant;
    fn wait(&self, wait: Duration);
}

struct SystemClock;

impl RetryClock for SystemClock {
    fn now(&self) -> Instant {
        Instant::now()
    }
    fn wait(&self, wait: Duration) {
        std::thread::sleep(wait);
    }
}

/// A copy of one read (at most READ_BYTES). The read is still in the
/// reader's buffer, so a refused copy is tried again, with a wait that
/// doubles up to READ_RETRY_WAIT, until READ_RETRY_FOR has passed on
/// `clock`: then the refusal is recorded and None returned. None too once
/// the transport closes. On Unix, once the shell has exited (`stop_reading`)
/// the retries end EXIT_OUTPUT_GRACE later, as a read that never pauses does,
/// so the exit is not held back for READ_RETRY_FOR.
fn copy_read(read: &[u8], state: &State, clock: &dyn RetryClock) -> Option<Vec<u8>> {
    let mut wait = Duration::from_millis(1);
    let mut give_up_at = None;
    #[cfg(unix)]
    let mut exit_by: Option<Instant> = None;
    loop {
        let failed = match fallible::try_copy(read, "a PTY read") {
            Ok(chunk) => return Some(chunk),
            Err(failed) => failed,
        };
        if state.closed.load(Ordering::Acquire) {
            return None;
        }
        #[cfg_attr(not(unix), allow(unused_mut))]
        let mut give_up = *give_up_at.get_or_insert_with(|| clock.now() + READ_RETRY_FOR);
        #[cfg(unix)]
        if state.stop_reading.load(Ordering::Acquire) {
            give_up = give_up.min(*exit_by.get_or_insert_with(|| clock.now() + EXIT_OUTPUT_GRACE));
        }
        if clock.now() >= give_up {
            // Recorded even when the message could not be built (empty).
            state.record(failed.message());
            return None;
        }
        clock.wait(wait);
        wait = (wait * 2).min(READ_RETRY_WAIT);
    }
}

/// Reads to EOF without keeping anything (no allocation).
#[cfg(windows)]
fn discard(reader: &mut dyn Read, buffer: &mut [u8]) {
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| loop {
        match reader.read(buffer) {
            Ok(0) => break,
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(_) => break,
        }
    }));
}

fn panic_message(panic: &(dyn std::any::Any + Send)) -> &str {
    panic
        .downcast_ref::<&str>()
        .copied()
        .or_else(|| panic.downcast_ref::<String>().map(String::as_str))
        .unwrap_or("a panic without a message")
}

fn size(cols: u32, rows: u32) -> Result<PtySize> {
    if cols == 0 || rows == 0 || cols > 32767 || rows > 32767 {
        return Err(Error::from_reason("Invalid PTY dimensions"));
    }
    Ok(PtySize {
        cols: cols as u16,
        rows: rows as u16,
        pixel_width: 0,
        pixel_height: 0,
    })
}
/// An HWND from its bytes in native byte order, as BrowserWindow.getNativeWindowHandle()
/// returns it; None for a handle of the wrong size or a NULL one, which never reaches
/// ConPTY (Windows drops a destroyed owner window by itself).
fn native_window_handle(handle: &[u8]) -> Option<isize> {
    <[u8; std::mem::size_of::<isize>()]>::try_from(handle)
        .ok()
        .map(isize::from_ne_bytes)
        .filter(|&hwnd| hwnd != 0)
}
fn signal_number(signal: Option<&str>) -> Option<u32> {
    #[cfg(unix)]
    if let Some(name) = signal {
        for n in 1..=64 {
            let ptr = unsafe { libc::strsignal(n) };
            if !ptr.is_null() && unsafe { std::ffi::CStr::from_ptr(ptr) }.to_string_lossy() == name
            {
                return Some(n as u32);
            }
        }
    }
    #[cfg(windows)]
    let _ = signal;
    None
}

/// A pane's session sweep: not armed, armed for a deadline, or run.
#[cfg(unix)]
#[derive(Clone, Copy)]
enum Sweep {
    None,
    Armed(Instant),
    Done,
}

/// Arms the sweep HANGUP_GRACE from now: the deadline it has, if armed already
/// and still ahead, so a later hangup never puts it off, or none once it ran.
/// A deadline already past (a hangup whose root lived on) is armed again, so
/// this hangup still gets its grace. The caller holds `exited` and found the
/// child unreaped.
#[cfg(unix)]
fn arm(sweep: &Mutex<Sweep>) -> Option<Instant> {
    let mut sweep = sweep.lock().unwrap_or_else(|p| p.into_inner());
    match *sweep {
        Sweep::Armed(at) if at > Instant::now() => Some(at),
        Sweep::Done => None,
        Sweep::None | Sweep::Armed(_) => {
            let at = Instant::now() + HANGUP_GRACE;
            *sweep = Sweep::Armed(at);
            Some(at)
        }
    }
}

/// Blocks until `pid` has exited (unreaped). A stopped or continued root is
/// not an exit: macOS answers WEXITED with a stop too (CLD_STOPPED, as a tree
/// capture's SIGSTOP leaves the root). The only waits here keep WNOWAIT, so
/// nothing reaps the root outside the waiter's lock.
#[cfg(unix)]
fn observe_exit(pid: i32) -> std::io::Result<()> {
    let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
    let mut pause = EXIT_POLL;
    loop {
        if unsafe {
            libc::waitid(
                libc::P_PID,
                pid as libc::id_t,
                &mut info,
                libc::WEXITED | libc::WNOWAIT,
            )
        } == 0
        {
            match info.si_code {
                // Asked again a moment later: while the root stays stopped, the
                // same report comes back at once.
                libc::CLD_STOPPED | libc::CLD_CONTINUED | libc::CLD_TRAPPED => {
                    std::thread::sleep(pause);
                    pause = (pause * 2).min(EXIT_POLL_MAX);
                    continue;
                }
                // Any other report is an exit; the waiter's try_wait confirms it.
                _ => return Ok(()),
            }
        }
        let error = std::io::Error::last_os_error();
        if error.kind() != std::io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
}

/// Every process id there is, exited ones nobody collected yet included.
#[cfg(unix)]
pub(crate) fn process_ids() -> Vec<i32> {
    #[cfg(target_os = "linux")]
    return std::fs::read_dir("/proc")
        .into_iter()
        .flatten()
        .filter_map(|entry| entry.ok()?.file_name().to_str()?.parse().ok())
        .collect();
    #[cfg(target_os = "macos")]
    {
        let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
        if count <= 0 {
            return Vec::new();
        }
        let mut values = vec![0i32; count as usize + 128];
        let count = unsafe {
            libc::proc_listallpids(values.as_mut_ptr().cast(), (values.len() * 4) as i32)
        };
        values.truncate((count.max(0) as usize).min(values.len()));
        values
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    Vec::new()
}

/// portable-pty creates a fresh Unix session. Only processes still in that
/// owned session are terminated; detached services with a new SID are separate.
/// The root PID is not reaped until this scan finishes, so its SID cannot be reused.
/// It runs for an explicit SIGKILL, and HANGUP_GRACE after a pane is hung up
/// (kill()'s SIGHUP, or close()) while its shell is unreaped. It never runs on
/// the shell's own exit, nor for a pane hung up after the shell has exited and
/// been reaped: once reaped, the
/// session id may name another session, so what the shell left behind gets
/// only the terminal's hangup there, as it does with node-pty.
#[cfg(unix)]
fn signal_session(session: i32, signal: i32) {
    if session <= 0 {
        return;
    }
    for pid in process_ids() {
        if pid > 0 && pid != session && unsafe { libc::getsid(pid) } == session {
            unsafe {
                libc::kill(pid, signal);
            }
        }
    }
}

/// Nonblocking Unix I/O plus an owned cancellation socket. The extra PTY fd
/// keeps poll's descriptor valid until both workers stop; it cannot be reused
/// underneath a poll when the JS-facing master is dropped.
#[cfg(unix)]
struct UnixIo {
    pty: OwnedFd,
    cancel: UnixStream,
}
#[cfg(unix)]
impl UnixIo {
    fn new(fd: i32) -> std::io::Result<(Arc<Self>, UnixStream)> {
        let copy = unsafe { libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 0) };
        if copy < 0 {
            return Err(std::io::Error::last_os_error());
        }
        let pty = unsafe { OwnedFd::from_raw_fd(copy) };
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
        if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
            return Err(std::io::Error::last_os_error());
        }
        let (cancel, signal) = UnixStream::pair()?;
        Ok((Arc::new(Self { pty, cancel }), signal))
    }
    /// The PTY alone, for a writer whose reader was told to stop (`leave`):
    /// what it holds is still input nobody read.
    fn wait_writable(&self, timeout: i32) {
        let mut fd = libc::pollfd {
            fd: self.pty.as_raw_fd(),
            events: libc::POLLOUT,
            revents: 0,
        };
        unsafe { libc::poll(&mut fd, 1, timeout) };
    }
    fn wait(&self, events: i16, timeout: i32) -> std::io::Result<()> {
        let mut fds = [
            libc::pollfd {
                fd: self.pty.as_raw_fd(),
                events,
                revents: 0,
            },
            libc::pollfd {
                fd: self.cancel.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            },
        ];
        loop {
            if unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, timeout) } >= 0 {
                if fds[1].revents != 0 {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::BrokenPipe,
                        "PTY_CLOSED",
                    ));
                }
                return Ok(());
            }
            let error = std::io::Error::last_os_error();
            if error.kind() != std::io::ErrorKind::Interrupted {
                return Err(error);
            }
        }
    }
}
#[cfg(unix)]
fn write_cancellable(
    writer: &mut dyn Write,
    mut bytes: &[u8],
    state: &State,
    io: &UnixIo,
) -> std::io::Result<()> {
    while !bytes.is_empty() {
        if state.closed.load(Ordering::Acquire)
            || state.input.lock().unwrap_or_else(|p| p.into_inner()).closed
        {
            return Err(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "PTY_CLOSED",
            ));
        }
        match writer.write(&bytes[..bytes.len().min(16 * 1024)]) {
            Ok(0) => return Err(std::io::ErrorKind::WriteZero.into()),
            Ok(n) => bytes = &bytes[n..],
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            // A bounded wait also observes child exit before JS calls close.
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                if state.leave.load(Ordering::Acquire) {
                    io.wait_writable(100);
                } else if let Err(e) = io.wait(libc::POLLOUT, 100) {
                    // Woken by a close or by `leave_output`, whose move may be
                    // called off by now: the loop's top knows a close.
                    if e.kind() != std::io::ErrorKind::BrokenPipe {
                        return Err(e);
                    }
                }
            }
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fallible::{fail_from, fail_next, fail_what, CallError, ALLOC_FAILED};

    fn transport(rx: Receiver<Vec<u8>>, state: Arc<State>) -> NativeTransport {
        NativeTransport {
            master: None,
            #[cfg(windows)]
            killer: None,
            #[cfg(windows)]
            job: None,
            #[cfg(windows)]
            stop_started: Arc::new(AtomicBool::new(false)),
            #[cfg(windows)]
            reaper_id: None,
            #[cfg(windows)]
            host: None,
            #[cfg(windows)]
            reader: None,
            wake: None,
            #[cfg(unix)]
            io: None,
            receiver: Some(rx),
            state,
            pid: 0,
            eof: false,
            decoder: NativeOutputDecoder::default(),
            carry: VecDeque::with_capacity(2),
            capped: false,
            given_up: false,
        }
    }

    /// A PTY whose reads return these pieces, then EOF.
    struct Pieces(VecDeque<Vec<u8>>);
    impl Read for Pieces {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            Ok(self.0.pop_front().map_or(0, |piece| {
                buf[..piece.len()].copy_from_slice(&piece);
                piece.len()
            }))
        }
    }

    struct Panics;
    impl Read for Panics {
        fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> {
            panic!("read went wrong")
        }
    }

    fn pieces(list: &[&[u8]]) -> Pieces {
        Pieces(list.iter().map(|piece| piece.to_vec()).collect())
    }

    /// A clock that moves on only by the waits asked of it, each taken as
    /// `step` (no real time passes), and keeps the waits asked for.
    struct FakeClock {
        now: std::cell::Cell<Instant>,
        step: Duration,
        waits: std::cell::RefCell<Vec<Duration>>,
    }

    impl FakeClock {
        fn new(step: Duration) -> Self {
            Self {
                now: std::cell::Cell::new(Instant::now()),
                step,
                // Room for every wait a test asks for: a test may refuse
                // every allocation while the reader runs.
                waits: std::cell::RefCell::new(Vec::with_capacity(16)),
            }
        }
    }

    impl RetryClock for FakeClock {
        fn now(&self) -> Instant {
            self.now.get()
        }
        fn wait(&self, wait: Duration) {
            self.waits.borrow_mut().push(wait);
            self.now.set(self.now.get() + self.step);
        }
    }

    /// `run_reader` with nothing to notify or wait for.
    fn read_all(reader: &mut dyn Read, tx: SyncSender<Vec<u8>>, state: &State, clock: &FakeClock) {
        run_reader(reader, tx, state, &|| {}, &|| Ok(()), clock);
    }

    #[test]
    fn a_hold_takes_nothing_until_its_last_reason_is_released() {
        let (tx, rx) = sync_channel(CHANNEL_READS);
        let mut t = transport(rx, Arc::new(State::new()));
        tx.send(b"out".to_vec()).unwrap();
        assert!(t.hold("flow".into()));
        assert!(t.hold("viewer:a".into()));
        assert!(t.hold("viewer:a".into()));
        assert!(t.held());
        assert!(t.drain(None).data.is_empty());
        // Another pipe's late release names a reason this one never held.
        assert!(!t.release("viewer:old".into()));
        assert!(!t.release("flow".into()));
        assert!(t.drain(None).data.is_empty());
        assert!(t.release("viewer:a".into()));
        assert!(!t.held());
        assert_eq!(t.drain(None).data, b"out");
    }

    #[test]
    fn the_exit_waits_while_the_output_is_left() {
        let (tx, rx) = sync_channel(CHANNEL_READS);
        let state = Arc::new(State::new());
        let mut t = transport(rx, state.clone());
        assert!(t.leave());
        // What was read before the reader stopped, and the start of a character.
        tx.send(b"read\xed".to_vec()).unwrap();
        drop(tx);
        *state.exited.lock().unwrap() = Some(Exit {
            code: 7,
            signal: None,
        });
        let left = t.read_chunk_raw(None).unwrap();
        assert_eq!(left.chunk.text(), "read");
        assert!(left.eof && left.child_exited);
        assert_eq!(left.exit_code, None);
        // Read on: the rest of it, then the exit.
        let (tx, rx) = sync_channel(CHANNEL_READS);
        t.receiver = Some(rx);
        t.eof = false;
        state.leave.store(false, Ordering::Release);
        tx.send(b"\x95\x9c".to_vec()).unwrap();
        drop(tx);
        let last = t.read_chunk_raw(None).unwrap();
        assert_eq!(last.chunk.text(), "\u{d55c}");
        assert_eq!(last.exit_code, Some(7));
    }

    #[test]
    fn a_pane_whose_output_is_given_up_still_tells_its_exit() {
        let (tx, rx) = sync_channel(CHANNEL_READS);
        let state = Arc::new(State::new());
        let mut t = transport(rx, state.clone());
        assert!(t.leave());
        drop(tx);
        *state.exited.lock().unwrap() = Some(Exit {
            code: 7,
            signal: None,
        });
        assert_eq!(t.drain(None).exit_code, None);
        t.give_up_output();
        assert_eq!(t.drain(None).exit_code, Some(7));
    }

    /// The terminal is full at the first write, and takes the second.
    #[cfg(unix)]
    struct FullOnce {
        writes: usize,
        closes: Option<Arc<State>>,
    }
    #[cfg(unix)]
    impl Write for FullOnce {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.writes += 1;
            if self.writes > 1 {
                return Ok(buf.len());
            }
            if let Some(state) = &self.closes {
                state.closed.store(true, Ordering::Release);
            }
            Err(std::io::ErrorKind::WouldBlock.into())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[test]
    #[cfg(unix)]
    fn a_waiting_write_outlives_a_move_called_off_but_not_a_close() {
        let (terminal, _other) = UnixStream::pair().unwrap();
        let (io, wake) = UnixIo::new(terminal.as_raw_fd()).unwrap();
        // `leave_output`'s wake, with `leave` false again by the time it is looked at.
        (&wake).write_all(&[0]).unwrap();
        let state = Arc::new(State::new());
        let mut full = FullOnce {
            writes: 0,
            closes: None,
        };
        write_cancellable(&mut full, b"input", &state, &io).unwrap();
        assert_eq!(full.writes, 2);
        let mut closing = FullOnce {
            writes: 0,
            closes: Some(state.clone()),
        };
        assert!(write_cancellable(&mut closing, b"input", &state, &io).is_err());
        assert_eq!(closing.writes, 1);
    }

    #[test]
    fn the_childs_exit_clears_every_hold_and_takes_no_new_one() {
        let (tx, rx) = sync_channel(CHANNEL_READS);
        let state = Arc::new(State::new());
        let mut t = transport(rx, state.clone());
        assert!(t.hold("flow".into()));
        assert!(t.hold("viewer:a".into()));
        tx.send(b"last".to_vec()).unwrap();
        *state.exited.lock().unwrap() = Some(Exit {
            code: 0,
            signal: None,
        });
        assert!(!t.held());
        assert_eq!(t.drain(None).data, b"last");
        assert!(!t.hold("viewer:b".into()));
        assert!(!t.held());
    }

    #[test]
    fn a_closed_transport_takes_no_hold() {
        let (_tx, rx) = sync_channel(CHANNEL_READS);
        let state = Arc::new(State::new());
        let t = transport(rx, state.clone());
        state.closed.store(true, Ordering::Release);
        assert!(!t.hold("viewer:a".into()));
        assert!(!t.held());
    }

    #[test]
    fn the_reader_counts_its_waits_on_a_full_channel_a_wait_under_way_included() {
        let (tx, rx) = sync_channel(1);
        let state = Arc::new(State::new());
        assert!(state.send(&tx, b"fits".to_vec()));
        assert_eq!(state.blocked_for(), Duration::ZERO);
        let reader = {
            let state = state.clone();
            std::thread::spawn(move || state.send(&tx, b"waits".to_vec()))
        };
        // The reader's wait starts when its thread gets to run, which a busy machine can delay
        let deadline = Instant::now() + Duration::from_secs(10);
        while state.blocked.lock().unwrap().since.is_none() {
            assert!(Instant::now() < deadline, "the reader never blocked");
            std::thread::sleep(Duration::from_millis(1));
        }
        std::thread::sleep(Duration::from_millis(60));
        let under_way = state.blocked_for();
        assert!(under_way >= Duration::from_millis(40), "{under_way:?}");
        assert_eq!(rx.recv().unwrap(), b"fits");
        assert!(reader.join().unwrap());
        let total = state.blocked_for();
        assert!(total >= under_way, "{total:?} < {under_way:?}");
        assert_eq!(state.blocked_for(), total, "no wait is under way");
        drop(rx);
    }

    #[test]
    fn a_drain_joins_its_reads_into_one_batch() {
        let (tx, rx) = sync_channel(CHANNEL_READS);
        let mut t = transport(rx, Arc::new(State::new()));
        for piece in ["one", "two", "three"] {
            tx.send(piece.as_bytes().to_vec()).unwrap();
        }
        assert_eq!(t.drain(None).data, b"onetwothree");
    }

    #[test]
    fn a_drain_joins_small_reads_by_bytes_up_to_the_batch_cap_in_order() {
        let (tx, rx) = sync_channel(CHANNEL_READS);
        let state = Arc::new(State::new());
        let mut t = transport(rx, state.clone());
        // More small reads than the old 16-read cap, and more bytes than one
        // batch. They come from their own thread, as the reader does: past
        // QUEUE_BYTES unread it waits for this drain to take some.
        let reads: Vec<Vec<u8>> = (0..CHANNEL_READS)
            .map(|n| (0..300).map(|i| ((n * 7 + i) % 251) as u8).collect())
            .collect();
        let sent: Vec<u8> = reads.concat();
        let reader = {
            let state = state.clone();
            std::thread::spawn(move || {
                for read in reads {
                    assert!(state.send(&tx, read));
                }
            })
        };
        // Wait until a full batch is unread, so the first drain can fill one.
        let deadline = Instant::now() + Duration::from_secs(10);
        while *state.queued.lock().unwrap() < BATCH_BYTES - 300 {
            assert!(Instant::now() < deadline, "the reader never queued a batch");
            std::thread::sleep(Duration::from_millis(1));
        }
        let first = t.drain(None).data;
        assert!(first.len() <= BATCH_BYTES, "{}", first.len());
        assert!(first.len() > BATCH_BYTES - READ_BYTES, "{}", first.len());
        let mut got = first;
        loop {
            let read = t.drain(None);
            got.extend_from_slice(&read.data);
            if read.eof {
                break;
            }
        }
        reader.join().unwrap();
        assert_eq!(got, sent, "every byte, in order");
        assert_eq!(*state.queued.lock().unwrap(), 0, "all taken");
    }

    #[test]
    fn a_read_says_whether_more_output_waits_behind_it() {
        let (tx, rx) = sync_channel(CHANNEL_READS);
        let state = Arc::new(State::new());
        let mut t = transport(rx, state.clone());
        assert!(state.send(&tx, b"one".to_vec()));
        assert!(state.send(&tx, b"two".to_vec()));
        assert_eq!(t.queued_output_bytes(), 6);
        let read = t.drain(None);
        assert_eq!(read.data, b"onetwo");
        assert!(!read.more, "everything sent was taken");
        assert_eq!(t.queued_output_bytes(), 0);
        // Past the batch cap: the rest waits for the next read.
        for _ in 0..QUEUE_BYTES / 300 {
            assert!(state.send(&tx, vec![b'x'; 300]));
        }
        let read = t.drain(None);
        assert!(read.data.len() <= BATCH_BYTES);
        assert!(read.more, "reads past the cap wait");
        let read = t.drain(None);
        assert!(!read.data.is_empty());
        assert!(!read.more);
        // A carried read waits too.
        t.carry.push_back(b"carried".to_vec());
        t.carry.push_front(vec![b'y'; BATCH_BYTES]);
        let read = t.drain(None);
        assert_eq!(read.data.len(), BATCH_BYTES);
        assert!(read.more, "the carried read waits");
        assert_eq!(t.drain(None).data, b"carried");
    }

    #[test]
    fn a_take_stopped_at_the_cap_reports_more_so_the_readers_end_is_seen() {
        let (tx, rx) = sync_channel(CHANNEL_READS);
        let state = Arc::new(State::new());
        let mut t = transport(rx, state.clone());
        // Exactly one batch: the take stops at the cap before it sees the end.
        for _ in 0..BATCH_BYTES / READ_BYTES {
            assert!(state.send(&tx, vec![b'z'; READ_BYTES]));
        }
        drop(tx);
        let first = t.drain(None);
        assert_eq!(first.data.len(), BATCH_BYTES);
        assert!(!first.eof);
        assert_eq!(
            *state.queued.lock().unwrap(),
            0,
            "nothing unread is counted"
        );
        assert!(first.more, "the end waits behind the cap");
        let last = t.drain(None);
        assert!(last.data.is_empty());
        assert!(last.eof);
        assert!(!last.more);
    }

    #[test]
    fn the_reader_waits_once_queue_bytes_are_unread_and_goes_on_when_a_read_takes_them() {
        let (tx, rx) = sync_channel(CHANNEL_READS);
        let state = Arc::new(State::new());
        let mut t = transport(rx, state.clone());
        for _ in 0..QUEUE_BYTES / READ_BYTES {
            assert!(state.send(&tx, vec![b'a'; READ_BYTES]));
        }
        assert_eq!(state.blocked_for(), Duration::ZERO, "the cap itself fits");
        let reader = {
            let state = state.clone();
            std::thread::spawn(move || state.send(&tx, b"over".to_vec()))
        };
        let deadline = Instant::now() + Duration::from_secs(10);
        while state.blocked.lock().unwrap().since.is_none() {
            assert!(Instant::now() < deadline, "the reader never waited");
            std::thread::sleep(Duration::from_millis(1));
        }
        assert_eq!(t.drain(None).data.len(), QUEUE_BYTES);
        assert!(reader.join().unwrap());
        assert!(state.blocked_for() > Duration::ZERO);
        assert_eq!(t.drain(None).data, b"over");
    }

    #[test]
    fn close_releases_a_reader_waiting_for_room() {
        let (tx, rx) = sync_channel(CHANNEL_READS);
        let state = Arc::new(State::new());
        let mut t = transport(rx, state.clone());
        assert!(state.send(&tx, vec![b'a'; QUEUE_BYTES]));
        let reader = {
            let state = state.clone();
            std::thread::spawn(move || state.send(&tx, b"over".to_vec()))
        };
        let deadline = Instant::now() + Duration::from_secs(10);
        while state.blocked.lock().unwrap().since.is_none() {
            assert!(Instant::now() < deadline, "the reader never waited");
            std::thread::sleep(Duration::from_millis(1));
        }
        t.close();
        assert!(!reader.join().unwrap(), "the channel is gone");
    }

    #[test]
    fn a_refused_join_carries_the_read_to_the_next_drain_without_losing_a_byte() {
        let (tx, rx) = sync_channel(CHANNEL_READS);
        let mut t = transport(rx, Arc::new(State::new()));
        for piece in ["one", "two", "three"] {
            tx.send(piece.as_bytes().to_vec()).unwrap();
        }
        {
            let _fail = fail_from(1);
            // The first read is moved, never copied: every drain makes progress.
            let read = t.drain(None);
            assert_eq!(read.data, b"one");
            assert!(!read.eof && read.error.is_none());
            assert_eq!(t.carry.len(), 1);
            assert_eq!(t.drain(None).data, b"two");
            // A paused read takes nothing, the carried read included.
            assert!(t.drain(Some(true)).data.is_empty());
        }
        drop(tx);
        let read = t.drain(None);
        assert_eq!(read.data, b"three", "the carried read comes back next");
        assert!(read.eof);
        assert!(t.carry.is_empty());
    }

    #[test]
    fn a_carried_batch_counts_its_bytes_toward_the_batch_limit() {
        let (tx, rx) = sync_channel(CHANNEL_READS);
        let mut t = transport(rx, Arc::new(State::new()));
        let reads = BATCH_BYTES / READ_BYTES;
        for n in 0..reads {
            let mut read = vec![b'a' + n as u8; READ_BYTES];
            if n == reads - 1 {
                // An invalid byte: the decode needs its replacement copy.
                read[READ_BYTES - 1] = 0xff;
            }
            tx.send(read).unwrap();
        }
        {
            // A whole batch whose decode is refused comes back as one
            // carried entry.
            let _fail = fail_what("decoded PTY output");
            assert!(t.read_chunk_raw(None).is_err());
        }
        assert_eq!(t.carry.len(), 1);
        assert_eq!(t.carry[0].len(), BATCH_BYTES);
        tx.send(b"after".to_vec()).unwrap();
        // Retried alone: no read is added to a full carried batch.
        let first = t.drain(None);
        assert_eq!(first.data.len(), BATCH_BYTES);
        assert_eq!(first.data[0], b'a');
        assert_eq!(first.data[BATCH_BYTES - 1], 0xff);
        assert_eq!(t.drain(None).data, b"after", "then the next read, in order");
        // A carried batch and a carried read past the limit together go one
        // after the other.
        t.carry.push_back(vec![b'x'; BATCH_BYTES - 10]);
        t.carry.push_back(vec![b'y'; 20]);
        assert_eq!(t.drain(None).data.len(), BATCH_BYTES - 10);
        assert_eq!(t.drain(None).data, [b'y'; 20]);
    }

    #[test]
    fn a_refused_decode_keeps_its_bytes_and_the_read_error_for_the_next_read() {
        let (tx, rx) = sync_channel(CHANNEL_READS);
        let state = Arc::new(State::new());
        let mut t = transport(rx, state.clone());
        state.record("earlier error".into());
        // An invalid byte needs the decoder's replacement copy.
        tx.send(b"bad\xff".to_vec()).unwrap();
        tx.send(b"next".to_vec()).unwrap();
        {
            let _fail = fail_from(1);
            let refused = t.read_chunk_raw(None).err().expect("the decode is refused");
            assert!(matches!(refused, CallError::Alloc(_)), "{refused:?}");
            assert!(refused.message().starts_with(ALLOC_FAILED));
        }
        assert_eq!(
            t.carry.len(),
            2,
            "the batch comes back ahead of the carried read"
        );
        let read = t.read_chunk_raw(None).unwrap();
        assert_eq!(read.chunk.bytes, "bad\u{fffd}next".as_bytes());
        assert_eq!(read.bytes_read, 8);
        assert_eq!(read.error.as_deref(), Some("earlier error"));
    }

    #[test]
    fn a_decode_refused_after_the_output_ended_keeps_the_end_for_its_bytes() {
        let (tx, rx) = sync_channel(CHANNEL_READS);
        let state = Arc::new(State::new());
        let mut t = transport(rx, state.clone());
        *state.exited.lock().unwrap() = Some(Exit {
            code: 3,
            signal: None,
        });
        tx.send(b"last\xff".to_vec()).unwrap();
        drop(tx);
        {
            let _fail = fail_from(1);
            assert!(t.read_chunk_raw(None).is_err(), "the decode is refused");
        }
        assert!(t.eof, "the reader's end was seen");
        // A paused read takes no bytes: the output has not ended for it.
        let paused = t.read_chunk_raw(Some(true)).unwrap();
        assert!(paused.chunk.bytes.is_empty());
        assert!(!paused.eof);
        assert_eq!(paused.exit_code, None);
        assert!(!t.drain(Some(true)).eof, "nor for a paused byte read");
        let read = t.read_chunk_raw(None).unwrap();
        assert_eq!(read.chunk.bytes, "last\u{fffd}".as_bytes());
        assert!(read.eof);
        assert_eq!(read.exit_code, Some(3));
    }

    #[test]
    fn a_refused_reader_copy_is_tried_again_and_no_byte_is_lost() {
        let (tx, rx) = sync_channel(CHANNEL_READS);
        let state = Arc::new(State::new());
        // Each wait moves the clock 9 s: three refusals take it to 27 s,
        // short of the 30 s give-up, and no real time passes.
        let clock = FakeClock::new(Duration::from_secs(9));
        fail_next("a PTY read", 3);
        read_all(&mut pieces(&[b"kept", b"next"]), tx, &state, &clock);
        fail_next("", 0);
        assert_eq!(
            *clock.waits.borrow(),
            [1, 2, 4].map(Duration::from_millis),
            "the wait doubles"
        );
        let read = transport(rx, state).drain(None);
        assert_eq!(read.data, b"keptnext");
        assert!(read.eof);
        assert_eq!(read.error, None, "nothing was recorded");
    }

    #[test]
    fn a_reader_copy_refused_past_the_deadline_gives_up() {
        let (tx, rx) = sync_channel(CHANNEL_READS);
        let state = Arc::new(State::new());
        // The second refusal comes 31 s after the first.
        let clock = FakeClock::new(Duration::from_secs(31));
        fail_next("a PTY read", 2);
        read_all(&mut pieces(&[b"lost", b"never"]), tx, &state, &clock);
        fail_next("", 0);
        assert_eq!(clock.waits.borrow().len(), 1);
        let read = transport(rx, state).drain(None);
        assert!(read.data.is_empty() && read.eof);
        assert_eq!(
            read.error.as_deref(),
            Some("ALLOC_FAILED: could not allocate 4 bytes for a PTY read")
        );
    }

    /// Once the shell has exited, a refused read copy is tried for the exit
    /// grace only, not READ_RETRY_FOR; a copy that succeeds within it is
    /// still delivered.
    #[cfg(unix)]
    #[test]
    fn after_the_shell_exits_a_refused_read_copy_is_retried_for_the_exit_grace_only() {
        let (tx, rx) = sync_channel(CHANNEL_READS);
        let state = Arc::new(State::new());
        state.stop_reading.store(true, Ordering::Release);
        let clock = FakeClock::new(Duration::from_millis(50));
        fail_next("a PTY read", usize::MAX);
        read_all(&mut pieces(&[b"lost"]), tx, &state, &clock);
        fail_next("", 0);
        let waited: Duration = clock.waits.borrow().len() as u32 * Duration::from_millis(50);
        assert!(waited <= EXIT_OUTPUT_GRACE, "{waited:?}");
        let read = transport(rx, state).drain(None);
        assert!(read.data.is_empty() && read.eof);
        assert_eq!(
            read.error.as_deref(),
            Some("ALLOC_FAILED: could not allocate 4 bytes for a PTY read")
        );
        // Within the grace, a copy that succeeds is delivered.
        let (tx, rx) = sync_channel(CHANNEL_READS);
        let state = Arc::new(State::new());
        state.stop_reading.store(true, Ordering::Release);
        fail_next("a PTY read", 2);
        read_all(
            &mut pieces(&[b"kept"]),
            tx,
            &state,
            &FakeClock::new(Duration::from_millis(50)),
        );
        fail_next("", 0);
        let read = transport(rx, state).drain(None);
        assert_eq!(read.data, b"kept");
        assert!(read.eof && read.error.is_none());
    }

    #[test]
    fn a_give_up_whose_message_cannot_be_built_still_reports_an_error() {
        let (tx, rx) = sync_channel(CHANNEL_READS);
        let state = Arc::new(State::new());
        let clock = FakeClock::new(READ_RETRY_FOR);
        let failed = crate::fallible::AllocFailed {
            what: "a PTY read",
            bytes: 4,
        };
        // Both made outside the refusal: the reader, and this thread's spare
        // (its first use can allocate to register its destructor).
        let mut reader = pieces(&[b"lost"]);
        crate::fallible::refill_spare();
        // The channel is disconnected after the refusal, by the last sender:
        // on macOS, std's channel allocates the mutex a disconnect takes at
        // its first use, and nothing outside std can make it earlier.
        let last_sender = tx.clone();
        crate::test_allocator::refusing(1, || {
            // This thread's spare message buffer goes first.
            drop(failed.message());
            read_all(&mut reader, tx, &state, &clock);
        });
        drop(last_sender);
        let read = transport(rx, state).drain(None);
        assert!(read.eof);
        assert_eq!(
            read.error.as_deref(),
            Some(""),
            "an empty message is still an error, unlike a clean EOF"
        );
    }

    #[test]
    fn a_reader_copy_refused_past_the_retries_ends_only_this_sessions_output_with_the_seam_error() {
        let (tx, rx) = sync_channel(CHANNEL_READS);
        let state = Arc::new(State::new());
        let mut reader = pieces(&[b"kept", &[b'x'; 64], b"never"]);
        {
            let _fail = fail_from(64);
            read_all(&mut reader, tx, &state, &FakeClock::new(READ_RETRY_FOR));
        }
        // Windows reads the pipe to EOF so ClosePseudoConsole cannot block.
        #[cfg(windows)]
        assert!(reader.0.is_empty());
        let mut t = transport(rx, state);
        let read = t.drain(None);
        assert_eq!(read.data, b"kept");
        assert!(read.eof, "the session's output ended");
        assert_eq!(
            read.error.as_deref(),
            Some("ALLOC_FAILED: could not allocate 64 bytes for a PTY read")
        );
        assert_eq!(t.drain(None).error, None, "the error is reported once");
    }

    #[test]
    fn a_reader_panic_is_the_sessions_read_error() {
        let (tx, rx) = sync_channel(CHANNEL_READS);
        let state = Arc::new(State::new());
        let notified = std::cell::Cell::new(0);
        run_reader(
            &mut Panics,
            tx,
            &state,
            &|| notified.set(notified.get() + 1),
            &|| Ok(()),
            &SystemClock,
        );
        assert!(notified.get() >= 1);
        let read = transport(rx, state).drain(None);
        assert!(read.eof);
        assert_eq!(
            read.error.as_deref(),
            Some("PTY_READER_PANIC: read went wrong")
        );
    }

    #[test]
    fn a_reader_reaching_eof_ends_the_output_without_an_error() {
        let (tx, rx) = sync_channel(CHANNEL_READS);
        let state = Arc::new(State::new());
        read_all(
            &mut pieces(&[b"a", b"b"]),
            tx,
            &state,
            &FakeClock::new(Duration::ZERO),
        );
        let read = transport(rx, state).drain(None);
        assert_eq!(read.data, b"ab");
        assert!(read.eof && read.error.is_none());
    }

    #[test]
    fn a_refused_input_copy_is_the_write_error_and_queues_nothing() {
        let mut input = Input::default();
        {
            // The copy itself.
            let _fail = fail_from(4);
            let refused = enqueue(&mut input, b"abcd").unwrap_err();
            assert_eq!(
                refused.message(),
                "ALLOC_FAILED: could not allocate 4 bytes for the PTY input queue"
            );
        }
        {
            // The queue's own growth (one Vec slot).
            let _fail = fail_from(std::mem::size_of::<Vec<u8>>());
            assert!(enqueue(&mut input, b"abcd").is_err());
        }
        assert_eq!(input.bytes, 0);
        assert!(input.queue.is_empty());
        assert!(enqueue(&mut input, b"abcd").unwrap());
        assert_eq!(input.bytes, 4);
        assert!(!enqueue(&mut input, b"").unwrap());
    }

    #[test]
    fn the_input_limit_is_checked_without_overflow() {
        let mut input = Input {
            bytes: usize::MAX,
            ..Input::default()
        };
        let refused = enqueue(&mut input, b"a").unwrap_err();
        assert!(refused.message().starts_with("PTY_BACKPRESSURE"));
        input.bytes = INPUT_LIMIT;
        assert!(enqueue(&mut input, b"a").is_err());
        input.closed = true;
        assert_eq!(
            enqueue(&mut input, b"a").unwrap_err(),
            CallError::reason("PTY_CLOSED")
        );
    }
}
