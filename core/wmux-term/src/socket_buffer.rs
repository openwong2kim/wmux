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

/// Asks the kernel for a send buffer of at least `bytes` on `fd` and returns
/// the size it reports afterwards. The kernel may cap the request (macOS at
/// kern.ipc.maxsockbuf, refusing a larger one; Linux at net.core.wmem_max,
/// reporting twice what it keeps), so the returned size is what holds, not the
/// request.
///
/// It never lowers a buffer:
/// - a buffer already at least `bytes` is left alone;
/// - on Linux a set always replaces the buffer with twice the capped request,
///   even when that is less than the socket had (a wmem_max lowered below
///   wmem_default), so the set is skipped when that grant would not be larger,
///   or when wmem_max cannot be read;
/// - should a kernel still report less after the set, the old size is asked
///   for again.
pub fn raise_send_buffer(fd: RawFd, bytes: usize) -> io::Result<usize> {
    let current = send_buffer(fd)?;
    if current >= bytes {
        return Ok(current);
    }
    if !cap_lets_it_grow(current, bytes) {
        return Ok(current);
    }
    set_send_buffer(fd, bytes)?;
    let after = send_buffer(fd)?;
    if after < current {
        set_send_buffer(fd, request_for_reported(current))?;
        return send_buffer(fd);
    }
    Ok(after)
}

/// What Linux grants for a request of `bytes` under `wmem_max`, as getsockopt
/// reports it: the request capped at wmem_max, doubled (net/core/sock.c,
/// SO_SNDBUF). Whether that is larger than the `current` report.
#[cfg(any(test, target_os = "linux"))]
fn linux_grant_grows(current: usize, bytes: usize, wmem_max: usize) -> bool {
    bytes.min(wmem_max).saturating_mul(2) > current
}

/// Whether the kernel's cap lets a set of `bytes` grow a `current` buffer.
/// Only Linux is known to replace a buffer with less; elsewhere a set either
/// takes the request or fails without a change. A Linux whose wmem_max cannot
/// be read is left alone: its stock buffer is already about 208 KiB.
#[cfg(target_os = "linux")]
fn cap_lets_it_grow(current: usize, bytes: usize) -> bool {
    linux_wmem_max().is_some_and(|cap| linux_grant_grows(current, bytes, cap))
}

#[cfg(not(target_os = "linux"))]
fn cap_lets_it_grow(_current: usize, _bytes: usize) -> bool {
    true
}

#[cfg(target_os = "linux")]
fn linux_wmem_max() -> Option<usize> {
    std::fs::read_to_string("/proc/sys/net/core/wmem_max")
        .ok()?
        .trim()
        .parse()
        .ok()
}

/// The request that asks again for a size getsockopt reported: Linux doubles
/// what it is given, other kernels keep it as given.
fn request_for_reported(reported: usize) -> usize {
    if cfg!(target_os = "linux") {
        reported / 2
    } else {
        reported
    }
}

fn set_send_buffer(fd: RawFd, bytes: usize) -> io::Result<()> {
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
    Ok(())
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

    /// The clamp itself needs a lowered net.core.wmem_max, a root-only sysctl
    /// no CI runner may change, so the decision is checked here instead.
    #[test]
    fn linux_skips_a_set_its_cap_would_turn_into_a_shrink() {
        let stock = 212_992;
        // A wmem_max lowered to 64 KiB: a 1 MiB request would leave 128 KiB.
        assert!(!linux_grant_grows(stock, 1 << 20, 65_536));
        // The stock cap equals the stock buffer: no growth either.
        assert!(!linux_grant_grows(stock, 1 << 20, 212_992 / 2));
        // A raised cap lets the request through.
        assert!(linux_grant_grows(stock, 1 << 20, 4 << 20));
        // A cap between half and all of the request still grows past stock.
        assert!(linux_grant_grows(stock, 1 << 20, 200_000));
    }

    #[test]
    fn a_descriptor_that_is_not_a_socket_is_an_error() {
        let file = std::fs::File::open("/dev/null").unwrap();
        assert!(raise_send_buffer(file.as_raw_fd(), 1 << 20).is_err());
    }
}
