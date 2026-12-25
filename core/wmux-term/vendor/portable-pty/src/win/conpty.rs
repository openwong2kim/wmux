use crate::cmdbuilder::CommandBuilder;
use crate::win::psuedocon::PsuedoCon;
use crate::{Child, MasterPty, PtyPair, PtySize, PtySystem, SlavePty};
use anyhow::Error;
use filedescriptor::{AsRawFileDescriptor, FileDescriptor, OwnedHandle, Pipe};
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

        let master = ConPtyMasterPty {
            inner: Arc::new(Mutex::new(Inner {
                con,
                readable: stdout.read,
                writable: Some(stdin.write.try_clone()?),
                input: stdin.write,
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
    writable: Option<FileDescriptor>,
    /// The input pipe itself, kept for `handles` once the writer is taken.
    input: FileDescriptor,
    size: PtySize,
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

    /// This pane's handles, open while it is; None with the in-box ConPTY.
    pub fn handles(&self) -> Option<ConPtyHandles<std::os::windows::io::RawHandle>> {
        let inner = self.inner.lock().ok()?;
        let (control, host) = inner.con.handles()?;
        Some(ConPtyHandles {
            control: control as _,
            host: host as _,
            output: inner.readable.as_raw_file_descriptor(),
            input: inner.input.as_raw_file_descriptor(),
        })
    }

    /// Go on with a pane whose handles (`handles`) were copied into this
    /// process. Its shell runs already, so there is no slave side.
    pub fn adopt(handles: ConPtyHandles<OwnedHandle>, size: PtySize, dll: &Path) -> anyhow::Result<Self> {
        let con = PsuedoCon::adopt(handles.control, handles.host, dll)?;
        let input = FileDescriptor::new(handles.input);
        Ok(Self {
            inner: Arc::new(Mutex::new(Inner {
                con,
                readable: FileDescriptor::new(handles.output),
                writable: Some(input.try_clone()?),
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
