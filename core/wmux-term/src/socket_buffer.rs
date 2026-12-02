//! A stream socket's kernel send buffer (SO_SNDBUF), for the daemon's unix
//! sockets.
//!
//! macOS gives a local stream socket an 8 KiB send buffer
//! (net.local.stream.sendspace), and on a local stream socket the sender's
//! buffer alone bounds how much the kernel takes in one write: a larger
//! receive buffer on the peer does not change it. A reply of several hundred
//! KB then leaves the daemon 8 KiB per writable event, one event per
//! event-loop turn, and under heavy output every turn is long. Linux starts at
//! net.core.wmem_default (about 208 KiB) and caps a raise at
//! net.core.wmem_max.

use std::io;
use std::os::fd::RawFd;

/// Asks the kernel for a send buffer of `bytes` on `fd` and returns the size it
/// reports afterwards. The kernel may round or cap the request (macOS at
/// kern.ipc.maxsockbuf; Linux at net.core.wmem_max and reports twice what it
/// keeps), so the returned size is what holds, not the request. A buffer
/// already at least `bytes` is left alone, so the call never shrinks one.
pub fn raise_send_buffer(fd: RawFd, bytes: usize) -> io::Result<usize> {
    let current = send_buffer(fd)?;
    if current >= bytes {
        return Ok(current);
    }
    let want = libc::c_int::try_from(bytes).map_err(|_| {
        io::Error::new(io::ErrorKind::InvalidInput, "send buffer size out of range")
    })?;
    // SAFETY: `want` lives across the call and its size is passed with it; a
    // descriptor that is not a socket fails with ENOTSOCK, a closed one with EBADF.
    let rc = unsafe {
        libc::setsockopt(
            fd,
            libc::SOL_SOCKET,
            libc::SO_SNDBUF,
            (&want as *const libc::c_int).cast(),
            std::mem::size_of::<libc::c_int>() as libc::socklen_t,
        )
    };
    if rc != 0 {
        return Err(io::Error::last_os_error());
    }
    send_buffer(fd)
}

fn send_buffer(fd: RawFd) -> io::Result<usize> {
    let mut value: libc::c_int = 0;
    let mut len = std::mem::size_of::<libc::c_int>() as libc::socklen_t;
    // SAFETY: `value` and `len` outlive the call, and `len` holds `value`'s size.
    let rc = unsafe {
        libc::getsockopt(
            fd,
            libc::SOL_SOCKET,
            libc::SO_SNDBUF,
            (&mut value as *mut libc::c_int).cast(),
            &mut len,
        )
    };
    if rc != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(usize::try_from(value).unwrap_or(0))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::os::fd::AsRawFd;
    use std::os::unix::net::UnixStream;

    /// Bytes a non-blocking write takes before the kernel says EAGAIN, with
    /// the peer never reading.
    fn accepted_without_reader(stream: &mut UnixStream) -> usize {
        stream.set_nonblocking(true).unwrap();
        let chunk = vec![b'x'; 64 * 1024];
        let mut total = 0;
        loop {
            match stream.write(&chunk) {
                Ok(n) => total += n,
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => return total,
                Err(e) => panic!("write failed: {e}"),
            }
        }
    }

    #[test]
    fn a_raised_buffer_takes_a_large_reply_in_one_go() {
        let (mut sender, _receiver) = UnixStream::pair().unwrap();
        let stock = send_buffer(sender.as_raw_fd()).unwrap();
        let target = 1 << 20;
        let got = raise_send_buffer(sender.as_raw_fd(), target).unwrap();
        assert!(got >= stock, "raised {got} below stock {stock}");
        // Linux caps an unprivileged raise at wmem_max, which may sit below
        // the request; macOS grants it in full.
        #[cfg(target_os = "macos")]
        assert!(got >= target, "macOS granted {got} of {target}");
        let taken = accepted_without_reader(&mut sender);
        #[cfg(target_os = "macos")]
        assert!(
            taken >= 700 * 1024,
            "took {taken} bytes with a {got}-byte buffer"
        );
        assert!(taken > 0);
    }

    #[test]
    fn a_buffer_already_large_enough_is_not_shrunk() {
        let (sender, _receiver) = UnixStream::pair().unwrap();
        let stock = send_buffer(sender.as_raw_fd()).unwrap();
        assert_eq!(raise_send_buffer(sender.as_raw_fd(), 1).unwrap(), stock);
    }

    #[test]
    fn a_descriptor_that_is_not_a_socket_is_an_error() {
        let file = std::fs::File::open("/dev/null").unwrap();
        assert!(raise_send_buffer(file.as_raw_fd(), 1 << 20).is_err());
    }
}
