//! The bytes of an upload between the client and the target, and the part of them that outlives
//! the client.
//!
//! The client's FIN frame proves that an upload is whole. Whatever the relay holds by then goes to
//! the target, also when the client is gone: the stream ends and leaves a [`Rest`], which a task of
//! its own delivers. In every other case the target's connection is reset, so a target never takes
//! a part for the whole. That is the default of every target socket ([`resets_when_dropped`]), until
//! the last byte and the FIN are handed to the kernel ([`closes_in_order`]).
//!
//! Even then the relay keeps the socket until the target's kernel has everything ([`landed`]). A
//! reply that lies unread at the close, or comes after it, makes Linux reset the connection and drop
//! what it still has to send.

use std::future::pending;
use std::io::{self, IoSlice};
#[cfg(target_os = "linux")]
use std::os::fd::AsRawFd;
use std::sync::atomic::Ordering;
use std::time::Duration;

use socket2::SockRef;
use tokio::io::{AsyncWriteExt, copy, sink};
use tokio::net::TcpStream;
use tokio::net::tcp::{ReadHalf, WriteHalf};
use tokio::time::{Instant, sleep, timeout};
use tokio_util::sync::CancellationToken;

use crate::flows::Registration;
use crate::policy::Limits;
use crate::stream::{End, IDLE_TIMEOUT, SHUTDOWN, TARGET_RESET};

/// The time between two looks at what the target's kernel has. No event tells it.
const LOOK: Duration = Duration::from_millis(100);

/// Makes the kernel reset the connection when its socket is dropped, however that happens.
pub fn resets_when_dropped(target: &TcpStream) -> io::Result<()> {
    SockRef::from(target).set_linger(Some(Duration::ZERO))
}

/// Lets the kernel deliver what it holds after the socket is dropped, then the FIN.
pub fn closes_in_order(target: &TcpStream) -> io::Result<()> {
    SockRef::from(target).set_linger(None)
}

/// The upload store: at most one receive window, allocated on the first DATA frame.
pub struct Upload {
    bytes: Vec<u8>,
    capacity: usize,
    start: usize,
    len: usize,
}

impl Upload {
    pub fn new(capacity: usize) -> Upload {
        Upload {
            bytes: Vec::new(),
            capacity,
            start: 0,
            len: 0,
        }
    }

    pub fn len(&self) -> usize {
        self.len
    }

    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    /// The credit ledger has already proved `data` fits.
    pub fn append(&mut self, data: &[u8]) {
        if self.bytes.is_empty() {
            self.bytes = vec![0; self.capacity];
        }
        let end = (self.start + self.len) % self.capacity;
        let first = data.len().min(self.capacity - end);
        self.bytes[end..end + first].copy_from_slice(&data[..first]);
        self.bytes[..data.len() - first].copy_from_slice(&data[first..]);
        self.len += data.len();
    }

    pub fn slices(&self) -> (&[u8], &[u8]) {
        let first = self.len.min(self.capacity - self.start);
        (
            &self.bytes[self.start..self.start + first],
            &self.bytes[..self.len - first],
        )
    }

    pub fn consume(&mut self, bytes: usize) {
        self.start = (self.start + bytes) % self.capacity;
        self.len -= bytes;
    }
}

/// A whole upload whose client is gone: what the target's kernel does not have yet.
pub struct Rest {
    target: TcpStream,
    /// What the relay holds of it. `None` behind the FIN, when only the relay's kernel holds some.
    upload: Option<Upload>,
    /// Keeps the stream in the diagnostics.
    flow: Registration,
    /// How long the target may take nothing.
    idle: Duration,
}

impl Rest {
    pub fn new(
        target: TcpStream,
        upload: Option<Upload>,
        flow: Registration,
        limits: &Limits,
    ) -> Rest {
        // No limit is for a client that may come back to its connection. Nobody comes back here.
        let idle_ms = match limits.idle_timeout_ms {
            0 => Limits::default().idle_timeout_ms,
            limit => limit,
        };
        Rest {
            target,
            upload,
            flow,
            idle: Duration::from_millis(u64::from(idle_ms)),
        }
    }

    /// Delivers the rest and the FIN behind it, and waits until the target's kernel has both. On an
    /// error that comes before the FIN the target's connection is reset. After one behind it the
    /// kernel goes on alone.
    pub async fn deliver(mut self, shutdown: CancellationToken) -> Result<(), End> {
        let (mut replies, mut target) = self.target.split();
        let delivery = async {
            if let Some(mut upload) = self.upload.take() {
                write_out(&mut target, &mut upload, &self.flow, self.idle).await?;
                closes_in_order(target.as_ref()).map_err(|_| TARGET_RESET)?;
            }
            landed(target.as_ref(), self.idle).await
        };
        tokio::select! {
            biased;
            () = shutdown.cancelled() => Err(SHUTDOWN),
            delivered = delivery => delivered,
            reset = discard(&mut replies) => Err(reset),
        }
    }
}

/// Reads what the target still says, for a target that waits for that would take nothing more.
/// Returns only if the target resets.
async fn discard(replies: &mut ReadHalf<'_>) -> End {
    match copy(replies, &mut sink()).await {
        Ok(_) => pending().await,
        Err(_) => TARGET_RESET,
    }
}

/// Waits until the target's kernel has every byte and the FIN, as long as it takes some within
/// `idle`.
async fn landed(target: &TcpStream, idle: Duration) -> Result<(), End> {
    let (mut least, mut since) = (libc::c_int::MAX, Instant::now());
    loop {
        let left = unacknowledged(target).map_err(|_| TARGET_RESET)?;
        if left == 0 {
            return Ok(());
        }
        // Behind the target's own FIN no read tells of a reset.
        if !matches!(target.take_error(), Ok(None)) {
            return Err(TARGET_RESET);
        }
        if left < least {
            (least, since) = (left, Instant::now());
        }
        if since.elapsed() >= idle {
            return Err(IDLE_TIMEOUT);
        }
        sleep(LOOK).await;
    }
}

/// The bytes the target's kernel has not acknowledged, its FIN counted as one.
#[cfg(target_os = "linux")]
fn unacknowledged(target: &TcpStream) -> io::Result<libc::c_int> {
    let mut left = 0;
    // SAFETY: the borrowed socket keeps its fd live, and `left` is a writable C int.
    match unsafe { libc::ioctl(target.as_raw_fd(), libc::TIOCOUTQ, &raw mut left) } {
        0 => Ok(left),
        _ => Err(io::Error::last_os_error()),
    }
}

/// Only Linux is asked. Elsewhere the socket closes at once, as any program's does.
#[cfg(not(target_os = "linux"))]
fn unacknowledged(_: &TcpStream) -> io::Result<libc::c_int> {
    Ok(0)
}

/// Writes the whole store and the FIN, as long as the target takes some of it within `idle`.
async fn write_out(
    target: &mut WriteHalf<'_>,
    upload: &mut Upload,
    flow: &Registration,
    idle: Duration,
) -> Result<(), End> {
    while !upload.is_empty() {
        let (first, second) = upload.slices();
        let slices = [IoSlice::new(first), IoSlice::new(second)];
        let written = timeout(idle, target.write_vectored(&slices))
            .await
            .map_err(|_| IDLE_TIMEOUT)?
            .map_err(|_| TARGET_RESET)?;
        upload.consume(written);
        let left = upload.len() as u64;
        flow.counters.to_target.store(left, Ordering::Relaxed);
    }
    target.shutdown().await.map_err(|_| TARGET_RESET)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn upload_store_wraps() {
        let mut upload = Upload::new(8);
        upload.append(&[1, 2, 3, 4, 5, 6]);
        upload.consume(5);
        upload.append(&[7, 8, 9, 10, 11]);
        let (first, second) = upload.slices();
        assert_eq!([first, second].concat(), vec![6, 7, 8, 9, 10, 11]);
        upload.consume(6);
        assert!(upload.is_empty());
    }
}
