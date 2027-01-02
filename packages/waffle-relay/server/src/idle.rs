//! The idle limit: how long a stream stays while nothing happens on it.
//!
//! The relay itself moves the client's bytes and the target's replies. Whether the target takes an
//! upload, only its kernel tells, by what it acknowledges, and no event comes with that. So
//! [`Idle`] looks a few times within the limit, and not at every write.

use std::io;
#[cfg(target_os = "linux")]
use std::os::fd::AsRawFd;
use std::pin::Pin;
use std::task::{Context, Poll, ready};
use std::time::Duration;

use tokio::net::TcpStream;
use tokio::time::{Instant, Sleep, sleep};

/// Looks within one limit. A stream may stay longer than the limit by the time between two of them.
const LOOKS: u32 = 8;

pub struct Idle {
    limit: Duration,
    /// When something happened last, as far as the relay knows.
    since: Instant,
    /// How much of the upload the target had at the last look.
    taken: u64,
    look: Pin<Box<Sleep>>,
}

impl Idle {
    pub fn new(limit: Duration) -> Idle {
        Idle {
            limit,
            since: Instant::now(),
            taken: 0,
            look: Box::pin(sleep(limit / LOOKS)),
        }
    }

    /// The relay has moved bytes.
    pub fn active(&mut self) {
        self.since = Instant::now();
    }

    /// Ready once nothing has happened for the limit. `handed` is how much of the upload the
    /// relay's kernel has got so far, the FIN counted as one byte.
    pub fn poll_over(&mut self, cx: &mut Context<'_>, target: &TcpStream, handed: u64) -> Poll<()> {
        loop {
            ready!(self.look.as_mut().poll(cx));
            let now = Instant::now();
            // A socket that cannot tell takes nothing more.
            let waiting = unacknowledged(target).unwrap_or(u64::MAX);
            let taken = handed.saturating_sub(waiting);
            if taken > self.taken {
                (self.taken, self.since) = (taken, now);
            }
            let end = self.since + self.limit;
            if now >= end {
                return Poll::Ready(());
            }
            self.look.as_mut().reset(end.min(now + self.limit / LOOKS));
        }
    }
}

/// The bytes that the target's kernel has not acknowledged, the FIN counted as one.
#[cfg(target_os = "linux")]
pub fn unacknowledged(target: &impl AsRawFd) -> io::Result<u64> {
    let mut waiting: libc::c_int = 0;
    // SAFETY: the caller keeps the socket open, and `waiting` is a writable C int.
    match unsafe { libc::ioctl(target.as_raw_fd(), libc::TIOCOUTQ, &raw mut waiting) } {
        0 => Ok(u64::try_from(waiting).unwrap_or_default()),
        _ => Err(io::Error::last_os_error()),
    }
}

/// Only Linux is asked. Elsewhere the target counts as having what the relay's kernel has.
#[cfg(not(target_os = "linux"))]
pub fn unacknowledged(_: &TcpStream) -> io::Result<u64> {
    Ok(0)
}
