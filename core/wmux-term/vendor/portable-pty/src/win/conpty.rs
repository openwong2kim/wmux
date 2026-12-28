use crate::cmdbuilder::CommandBuilder;
use crate::win::psuedocon::PsuedoCon;
use crate::{Child, MasterPty, PtyPair, PtySize, PtySystem, SlavePty};
use anyhow::Error;
use filedescriptor::{AsRawFileDescriptor, FileDescriptor, OwnedHandle, Pipe};
use std::os::windows::io::RawHandle;
use std::path::Path;
use std::sync::{Arc, Mutex};
use winapi::um::wincon::COORD;

#[derive(Default)]
pub struct ConPtySystem { pub dll_path: Option<std::path::PathBuf> }

impl PtySystem for ConPtySystem {
    fn openpty(&self, size: PtySize) -> anyhow::Result<PtyPair> {
        let stdin = Pipe::new()?;
        let stdout = Pipe::new()?;

        let con = PsuedoCon::new(
            COORD {
                X: size.cols as i16,
                Y: size.rows as i16,
            },
            stdin.read,
            stdout.write,
            self.dll_path.as_deref(),
        )?;

        let (writer, input) = Writer::new(stdin.write);
        let master = ConPtyMasterPty {
            inner: Arc::new(Mutex::new(Inner {
                con,
                readable: stdout.read,
                writable: Some(writer),
                input,
                size,
            })),
        };

        let slave = ConPtySlavePty {
            inner: master.inner.clone(),
        };

        Ok(PtyPair {
            master: Box::new(master),
            slave: Box::new(slave),
        })
    }
}

struct Inner {
    con: PsuedoCon,
    readable: FileDescriptor,
    writable: Option<Writer>,
    /// The writer's pipe by its value, None once the writer was dropped.
    input: Arc<Mutex<Option<usize>>>,
    size: PtySize,
}

/// The only write end of the input pipe: dropping it is the end of input.
struct Writer {
    pipe: FileDescriptor,
    input: Arc<Mutex<Option<usize>>>,
}

impl Writer {
    fn new(pipe: FileDescriptor) -> (Self, Arc<Mutex<Option<usize>>>) {
        let input = Arc::new(Mutex::new(Some(pipe.as_raw_file_descriptor() as usize)));
        (Self { pipe, input: input.clone() }, input)
    }
}

impl Drop for Writer {
    // The pipe closes after this, so not while `with_handles` names it.
    fn drop(&mut self) {
        *self.input.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }
}

impl std::io::Write for Writer {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> { self.pipe.write(bytes) }
    fn flush(&mut self) -> std::io::Result<()> { self.pipe.flush() }
}

impl Inner {
    pub fn resize(
        &mut self,
        num_rows: u16,
        num_cols: u16,
        pixel_width: u16,
        pixel_height: u16,
    ) -> Result<(), Error> {
        self.con.resize(COORD {
            X: num_cols as i16,
            Y: num_rows as i16,
        })?;
        self.size = PtySize {
            rows: num_rows,
            cols: num_cols,
            pixel_width,
            pixel_height,
        };
        Ok(())
    }
}

#[derive(Clone)]
pub struct ConPtyMasterPty {
    inner: Arc<Mutex<Inner>>,
}

pub struct ConPtySlavePty {
    inner: Arc<Mutex<Inner>>,
}

/// What a running pseudoconsole needs to go on in another process: its control
/// pipe, its console host and the two ends of its text. `T` is a raw handle of
/// this process, or an owned copy.
pub struct ConPtyHandles<T> {
    pub control: T,
    pub host: T,
    pub output: T,
    pub input: T,
}

impl ConPtyMasterPty {
    pub fn clear(&self) { self.inner.lock().unwrap().con.clear(); }

    /// Run `f` with this pane's handles, which stay open until it returns: a
    /// writer dropped meanwhile waits. None with the in-box ConPTY, or once the
    /// writer was dropped.
    pub fn with_handles<R>(&self, f: impl FnOnce(ConPtyHandles<RawHandle>) -> R) -> Option<R> {
        let inner = self.inner.lock().ok()?;
        let input = inner.input.lock().ok()?;
        let open = (*input)?;
        let (control, host) = inner.con.handles()?;
        Some(f(ConPtyHandles {
            control: control as _,
            host: host as _,
            output: inner.readable.as_raw_file_descriptor(),
            input: open as _,
        }))
    }

    /// Go on with a pane whose handles (`with_handles`) were copied into this
    /// process. Its shell runs already, so there is no slave side.
    pub fn adopt(handles: ConPtyHandles<OwnedHandle>, size: PtySize, dll: &Path) -> anyhow::Result<Self> {
        let con = PsuedoCon::adopt(handles.control, handles.host, dll)?;
        let (writer, input) = Writer::new(FileDescriptor::new(handles.input));
        Ok(Self {
            inner: Arc::new(Mutex::new(Inner {
                con,
                readable: FileDescriptor::new(handles.output),
                writable: Some(writer),
                input,
                size,
            })),
        })
    }
}

impl MasterPty for ConPtyMasterPty {
    fn clear(&self) { self.inner.lock().unwrap().con.clear(); }
    fn set_parent_window(&self, hwnd: isize) -> bool {
        self.inner
            .lock()
            .map(|inner| inner.con.reparent(hwnd as winapi::shared::windef::HWND))
            .unwrap_or(false)
    }
    fn resize(&self, size: PtySize) -> anyhow::Result<()> {
        let mut inner = self.inner.lock().unwrap();
        inner.resize(size.rows, size.cols, size.pixel_width, size.pixel_height)
    }

    fn get_size(&self) -> Result<PtySize, Error> {
        let inner = self.inner.lock().unwrap();
        Ok(inner.size.clone())
    }

    fn try_clone_reader(&self) -> anyhow::Result<Box<dyn std::io::Read + Send>> {
        Ok(Box::new(self.inner.lock().unwrap().readable.try_clone()?))
    }

    fn take_writer(&self) -> anyhow::Result<Box<dyn std::io::Write + Send>> {
        Ok(Box::new(
            self.inner
                .lock()
                .unwrap()
                .writable
                .take()
                .ok_or_else(|| anyhow::anyhow!("writer already taken"))?,
        ))
    }
}

impl SlavePty for ConPtySlavePty {
    fn spawn_command(&self, cmd: CommandBuilder) -> anyhow::Result<Box<dyn Child + Send + Sync>> {
        let inner = self.inner.lock().unwrap();
        let child = inner.con.spawn_command(cmd)?;
        Ok(Box::new(child))
    }
}
