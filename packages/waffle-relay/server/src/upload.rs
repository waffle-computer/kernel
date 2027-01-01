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

use std::future::{pending, poll_fn};
use std::io::{self, IoSlice};
use std::net::Shutdown;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use socket2::SockRef;
use tokio::net::TcpStream;
use tokio::task::coop::consume_budget;
use tokio::time::sleep;
use tokio_util::sync::CancellationToken;

use crate::flows::{FlowCounters, Registration};
use crate::idle::{Idle, unacknowledged};
use crate::policy::Limits;
use crate::stream::{End, IDLE_TIMEOUT, SHUTDOWN, TARGET_RESET};

/// The time between two looks at what the target's kernel has. No event tells it.
const LOOK: Duration = Duration::from_millis(100);
/// What one read takes of the replies that nobody hears.
const REPLY_BYTES: usize = 8 * 1024;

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
    /// Ends the rest once the target takes nothing of it.
    idle: Idle,
    /// What the target lacked when the client left. [`Idle`] counts from there, so what the target
    /// takes while the client's connection still closes counts too.
    lacked: u64,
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
        flow.counters.hold(upload.as_ref().map_or(0, Upload::len));
        flow.counters.server_buffered.store(0, Ordering::Relaxed);
        Rest {
            lacked: unacknowledged(&target).unwrap_or_default(),
            target,
            upload,
            flow,
            idle: Idle::new(Duration::from_millis(u64::from(idle_ms))),
        }
    }

    /// Delivers the rest and the FIN behind it, and waits until the target's kernel has both. On an
    /// error that comes before the FIN the target's connection is reset. After one behind it the
    /// kernel goes on alone.
    pub async fn deliver(self, shutdown: CancellationToken) -> Result<(), End> {
        let (target, counters, mut idle) = (&self.target, &self.flow.counters, self.idle);
        let handed = AtomicU64::new(self.lacked);
        let delivery = async {
            if let Some(upload) = self.upload {
                write_out(target, upload, counters, &handed).await?;
                closes_in_order(target).map_err(|_| TARGET_RESET)?;
            }
            landed(target).await
        };
        let silence = poll_fn(|cx| idle.poll_over(cx, target, handed.load(Ordering::Relaxed)));
        tokio::select! {
            biased;
            () = shutdown.cancelled() => Err(SHUTDOWN),
            delivered = delivery => delivered,
            () = silence => Err(IDLE_TIMEOUT),
            // Last, for it may use up the turn, and no timer fires then.
            reset = discard(target) => Err(reset),
        }
    }
}

/// Writes the whole store and the FIN behind it, and counts both in `handed`.
async fn write_out(
    target: &TcpStream,
    mut upload: Upload,
    counters: &FlowCounters,
    handed: &AtomicU64,
) -> Result<(), End> {
    while !upload.is_empty() {
        target.writable().await.map_err(|_| TARGET_RESET)?;
        let (first, second) = upload.slices();
        let slices = [IoSlice::new(first), IoSlice::new(second)];
        let written = match target.try_write_vectored(&slices) {
            Ok(written) => written,
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => continue,
            Err(_) => return Err(TARGET_RESET),
        };
        upload.consume(written);
        counters.hold(upload.len());
        handed.fetch_add(written as u64, Ordering::Relaxed);
    }
    let finished = SockRef::from(target).shutdown(Shutdown::Write);
    finished.map_err(|_| TARGET_RESET)?;
    handed.fetch_add(1, Ordering::Relaxed);
    Ok(())
}

/// Reads what the target still says, for a target that waits for that would take nothing more.
/// Returns only if the target resets.
async fn discard(target: &TcpStream) -> End {
    let mut replies = vec![0; REPLY_BYTES];
    loop {
        // A target that always has more to say leaves the worker to other streams too.
        consume_budget().await;
        if target.readable().await.is_err() {
            return TARGET_RESET;
        }
        match target.try_read(&mut replies) {
            Ok(0) => pending().await,
            Ok(_) => {}
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
            Err(_) => return TARGET_RESET,
        }
    }
}

/// Waits until the target's kernel has every byte and the FIN. On Linux only: elsewhere the relay
/// closes the socket at once, as any program does.
pub async fn landed(target: &TcpStream) -> Result<(), End> {
    while unacknowledged(target).map_err(|_| TARGET_RESET)? > 0 {
        // Behind the target's own FIN no read tells of a reset.
        if !matches!(target.take_error(), Ok(None)) {
            return Err(TARGET_RESET);
        }
        sleep(LOOK).await;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::pin::pin;
    use std::task::Poll;

    use tokio::io::AsyncWriteExt;
    use tokio::net::TcpListener;
    use tokio::task::coop::has_budget_remaining;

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

    #[tokio::test]
    async fn a_target_that_has_more_to_say_waits_for_the_next_turn() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let target = TcpStream::connect(address).await.unwrap();
        let (mut program, _) = listener.accept().await.unwrap();
        program.write_all(&[7; 2 * REPLY_BYTES]).await.unwrap();
        target.readable().await.unwrap();
        while has_budget_remaining() {
            consume_budget().await;
        }
        let mut discarding = pin!(discard(&target));
        let waits = poll_fn(|cx| Poll::Ready(discarding.as_mut().poll(cx).is_pending())).await;
        assert!(waits);
        assert_eq!(target.try_read(&mut [0]).unwrap(), 1);
    }
}
