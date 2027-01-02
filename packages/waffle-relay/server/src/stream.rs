//! The stream core both carriers share: admission and dial, the success reply, and the open phase.
//!
//! One task owns one carrier stream and, once open, one target socket. After the carrier has read
//! and parsed the open header, [`serve_open`] takes the stream through two phases:
//!
//! 1. **Opening.** The effective policy admits the open and the target is dialled, within
//!    `connectTimeoutMs`, while any carrier input ends the open as a protocol error.
//! 2. **Open.** [`Pump`] relays bytes under the credit ledger until graceful close or a reset.
//!
//! What the target sent before its end reaches the client before that end does. A write the target
//! refuses ends only the upload: the pump drops it and reads the target to its end under the
//! client's credit, and only then ends the stream as a target reset. A client that only writes
//! never learns of the refusal, because it gets no credit for more. So the pump looks for the
//! target's end without credit too, and once the client has returned none for [`DRAIN`] it ends the
//! stream where it stands. The idle limit and shutdown end the stream at once.
//!
//! What the client sent before it left still counts, as long as the target takes it. A client that
//! takes no more is read up to its FIN frame, the end of its direction or [`DRAIN`] without a byte.
//! With the FIN frame the upload is whole, and the stream leaves the target its [`Rest`]. Without it
//! the target is reset.
//!
//! A [`Carrier`] supplies only what differs between WebSocket messages and WebTransport byte
//! streams: how input frames arrive, how a reply and a frame are written, and the bytes in front of
//! a DATA payload. Everything the ledger proves lives here once.
//!
//! Bounds: the target is read only with send credit, at most 64 KiB per DATA frame; at most one read
//! frame waits for the carrier and at most one outbound frame is in the carrier's write path, and
//! the next is queued only after it flushed; the upload store holds at most the server's receive
//! window, enforced on receipt.
//!
//! The target is read into one per-stream buffer that each DATA frame is split from. Once the
//! carrier drops a frame, the next read reuses its allocation, so a busy download neither
//! allocates nor zeroes memory per frame. The buffer is released whenever the target has nothing to
//! read, so an idle stream holds none.

use std::future::{Future, poll_fn};
use std::io::{self, IoSlice};
use std::net::SocketAddr;
#[cfg(target_os = "linux")]
use std::os::fd::AsRawFd;
use std::pin::Pin;
use std::sync::atomic::Ordering;
use std::task::{Context, Poll, ready};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use bytes::{BufMut, Bytes, BytesMut};
use socket2::{SockRef, TcpKeepalive};
#[cfg(target_os = "linux")]
use tokio::io::Interest;
use tokio::io::{AsyncWrite, ReadBuf};
use tokio::net::TcpStream;
use tokio::time::Sleep;
use tokio_util::sync::WaitForCancellationFutureOwned;

use crate::admission::StreamAdmission;
use crate::destination::Target;
use crate::error::TcpErrorCode;
use crate::flows::FlowCounters;
use crate::idle::Idle;
use crate::log::{self, Event, Logger, StreamEvent};
use crate::policy::{self, Authorized, OpenRequest};
use crate::protocol::{self, DRAIN, FIN_FRAME, FlowState, Frame, MAX_DATA_BYTES, OpenHeader};
use crate::server::Relay;
use crate::upload::{self, Rest, Upload};

/// How a stream ended, once it took an admission.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum End {
    /// Both FINs, all data credited: the graceful close.
    Fin,
    /// The client closed first; the carrier completes its close.
    PeerClosed(&'static str),
    /// The relay ends the stream with a relay code: 1 target reset, 2 idle timeout, 3 relay limit,
    /// 4 shutdown. WebSocket closes with 4000 plus the code; WebTransport resets with it.
    Reset(u16, &'static str),
    /// A protocol violation or a late header: WebSocket closes with 1008, WebTransport resets with
    /// the relay-limit code 3.
    Protocol(&'static str),
    /// The carrier is gone; there is nothing left to send.
    Lost,
}

impl End {
    pub fn reason(self) -> &'static str {
        match self {
            End::Fin => "fin",
            End::PeerClosed(reason) | End::Reset(_, reason) | End::Protocol(reason) => reason,
            End::Lost => "carrier-loss",
        }
    }

    /// Whether the client ended the stream or kept it waiting, and not the target or the relay.
    fn client_ended(self) -> bool {
        matches!(
            self,
            DRAIN_EXPIRED | End::PeerClosed(_) | End::Protocol(_) | End::Lost
        )
    }
}

pub const TARGET_RESET: End = End::Reset(1, "target-reset");
pub const IDLE_TIMEOUT: End = End::Reset(2, "idle-timeout");
pub const DRAIN_EXPIRED: End = End::Reset(3, "drain-expired");
pub const SHUTDOWN: End = End::Reset(4, "shutdown");
pub const PROTOCOL: End = End::Protocol("protocol");
pub const HEADER_TIMEOUT: End = End::Protocol("header-timeout");

pub enum Outcome {
    /// The open is refused with a reply.
    Refused(TcpErrorCode),
    Ended(End),
}

/// One carrier stream as the shared core drives it.
pub trait Carrier {
    const KIND: log::Carrier;
    /// The bytes in front of a DATA payload: the type byte, and on WebTransport its length.
    const DATA_PREFIX: usize;

    /// Writes the DATA prefix into the first [`Self::DATA_PREFIX`] bytes of `frame`.
    fn seal_data(frame: &mut [u8]);

    /// The code a close event logs as `resetCode` for `end`.
    fn reset_code(end: End) -> Option<u16>;

    /// Reads input while the open is in progress. Keepalives are consumed and allowed (`Pending`);
    /// anything else ends the open, and `Ready` says how.
    fn poll_opening_input(&mut self, cx: &mut Context<'_>) -> Poll<End>;

    /// Hands the next input to `inbox`. `Ready(Ok)` after some input was handled, `Pending` when
    /// none is ready, `Ready(Err)` when the input ends the stream.
    fn poll_input(&mut self, cx: &mut Context<'_>, inbox: &mut Inbox) -> Poll<Result<(), End>>;

    /// `Ready` once the client has given up the relay's output direction while the stream is open,
    /// whether or not the relay has output to send. A carrier whose input already reports it, as
    /// WebSocket's does, keeps the default.
    fn poll_abandoned(&mut self, _cx: &mut Context<'_>) -> Poll<End> {
        Poll::Pending
    }

    /// Ready to take one reply or frame.
    fn poll_ready(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), End>>;

    /// Queues the open reply's JSON text.
    fn start_reply(&mut self, reply: String) -> Result<(), End>;

    /// Queues one encoded frame: CREDIT, FIN, or a DATA frame sealed by [`Self::seal_data`]. The
    /// carrier drops the frame once it has copied or written it, which frees a DATA frame's
    /// allocation for the stream's next target read.
    fn start_frame(&mut self, frame: Bytes) -> Result<(), End>;

    /// Writes out what was queued.
    fn poll_flush(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), End>>;
}

/// What the stream learned, for its terminal log event, and the admissions it holds until its
/// carrier has closed.
pub struct Record {
    pub id: u64,
    pub carrier: log::Carrier,
    /// The global stream slot reserved before the header, until the open hands it to the policy.
    pub reservation: Option<StreamAdmission>,
    /// An admitted open: its global and subject admissions.
    pub authorized: Option<Authorized>,
    pub started: Instant,
    pub sub: Option<String>,
    pub destination: Option<Target>,
    pub sent: u64,
    pub received: u64,
    /// The client left a whole upload before the target had taken it.
    rest: Option<Rest>,
}

impl Record {
    pub fn new(id: u64, carrier: log::Carrier, reservation: StreamAdmission) -> Record {
        Record {
            id,
            carrier,
            reservation: Some(reservation),
            authorized: None,
            started: Instant::now(),
            sub: None,
            destination: None,
            sent: 0,
            received: 0,
            rest: None,
        }
    }

    pub fn event(&self, reason: Option<&'static str>, reset_code: Option<u16>) -> StreamEvent {
        StreamEvent {
            id: self.id,
            sub: self
                .sub
                .clone()
                .unwrap_or_else(|| "unauthenticated".to_owned()),
            destination: self.destination.clone(),
            carrier: self.carrier,
            sent_bytes: self.sent,
            received_bytes: self.received,
            duration_ms: self.started.elapsed().as_millis() as u64,
            reason,
            reset_code,
            udp: None,
        }
    }

    pub fn denied(&self, code: TcpErrorCode) -> Event {
        Event::Denied(log::Denied {
            id: self.id,
            sub: self.sub.clone(),
            destination: self.destination.clone(),
            carrier: self.carrier,
            reason: code.as_str(),
            duration_ms: self.started.elapsed().as_millis() as u64,
        })
    }

    /// Ends a stream whose carrier has closed: its one close event, then its admissions. What is
    /// left of its upload is delivered first, in a task that holds neither carrier nor session.
    pub fn close(mut self, end: End, reset_code: Option<u16>, relay: &Relay, logger: &Logger) {
        let Some(rest) = self.rest.take() else {
            logger.emit(Event::Close(self.event(Some(end.reason()), reset_code)));
            return;
        };
        let (shutdown, logger) = (relay.shutdown.clone(), logger.clone());
        relay.spawn(async move {
            let end = rest.deliver(shutdown).await.err().unwrap_or(end);
            logger.emit(Event::Close(self.event(Some(end.reason()), reset_code)));
        });
    }
}

/// Takes a parsed open from admission to its end. `authenticated` runs once the success reply is
/// handed to the carrier.
pub async fn serve_open<C: Carrier>(
    carrier: &mut C,
    relay: &Relay,
    logger: &Logger,
    record: &mut Record,
    header: OpenHeader,
    authenticated: impl FnOnce(),
) -> Outcome {
    let Some(reservation) = record.reservation.take() else {
        return Outcome::Ended(End::Lost);
    };
    let (authorized, target) = match open(carrier, relay, &header, record, reservation).await {
        Ok(opened) => opened,
        Err(outcome) => return outcome,
    };
    let (deadline, peer) = (authorized.deadline, authorized.peer);
    // From here the record holds the admissions, so every exit keeps them until the carrier has
    // closed: each carrier drops the record only after its stream.
    record.authorized = Some(authorized);
    // Input that arrived while the dial finished is still opening-phase input.
    if let Err(end) = no_opening_input(carrier) {
        return Outcome::Ended(end);
    }
    if policy::remaining(deadline).is_none() {
        return Outcome::Refused(TcpErrorCode::TargetTimeout);
    }
    let reply = protocol::open_reply(peer, relay.policy.limits.window_bytes);
    let handoff = within(|| policy::remaining(deadline), hand_reply(carrier, reply));
    // A reply write that stalls still ends with the shutdown close.
    let handed = tokio::select! {
        biased;
        () = relay.shutdown.cancelled() => return Outcome::Ended(SHUTDOWN),
        handed = handoff => handed,
    };
    match handed {
        Some(Ok(())) => {}
        Some(Err(end)) => return Outcome::Ended(end),
        None => return Outcome::Ended(End::Lost),
    }
    authenticated();
    let flow = relay.flows.register(record.id);
    logger.emit(Event::Open(record.event(None, None)));
    let state = FlowState::new(relay.policy.limits.window_bytes, header.window);
    let mut pump = Pump::new(carrier, target, state, &flow.counters, relay);
    let end = pump.run().await;
    record.sent = pump.inbox.state.handed;
    record.received = pump.inbox.state.received;
    // Without a rest the target closes now; the admissions are released after the carrier closes.
    record.rest = pump
        .rest(end)
        .map(|(target, upload)| Rest::new(target, upload, flow, &relay.policy.limits));
    Outcome::Ended(end)
}

/// Reads whatever the carrier has ready without waiting. Before the success reply is handed over,
/// only keepalives are allowed.
pub fn no_opening_input<C: Carrier>(carrier: &mut C) -> Result<(), End> {
    let mut cx = Context::from_waker(futures_util::task::noop_waker_ref());
    match carrier.poll_opening_input(&mut cx) {
        Poll::Ready(end) => Err(end),
        Poll::Pending => Ok(()),
    }
}

/// Writes the success reply out. Until it is fully written the client cannot have read it, so
/// carrier input is still opening-phase input, including while the write waits for the client to
/// read: anything but a keepalive ends the open. Once the write finishes, the client may answer at
/// once, so input after that belongs to the open stream and is left for the pump.
pub async fn hand_reply<C: Carrier>(carrier: &mut C, reply: String) -> Result<(), End> {
    let mut reply = Some(reply);
    poll_fn(|cx| {
        if let Poll::Ready(end) = carrier.poll_opening_input(cx) {
            return Poll::Ready(Err(end));
        }
        if let Some(text) = reply.take() {
            if carrier.poll_ready(cx)?.is_pending() {
                reply = Some(text);
                return Poll::Pending;
            }
            carrier.start_reply(text)?;
        }
        carrier.poll_flush(cx)
    })
    .await
}

/// Admits the open and dials the target within `connectTimeoutMs`, while watching the carrier.
/// The budget is the one [`Policy::authorize`](crate::policy::Policy::authorize) starts: resolution
/// ends at its deadline, and [`Authorized::remaining`] bounds the dial.
async fn open<C: Carrier>(
    carrier: &mut C,
    relay: &Relay,
    header: &OpenHeader,
    record: &mut Record,
    reservation: StreamAdmission,
) -> Result<(Authorized, TcpStream), Outcome> {
    let mut learned = None;
    let mut opening = Box::pin(admit_and_dial(relay, header, reservation, &mut learned));
    // Carrier input comes before a ready dial: a client sends nothing until the reply.
    let result = tokio::select! {
        biased;
        () = relay.shutdown.cancelled() => Err(Outcome::Ended(SHUTDOWN)),
        end = poll_fn(|cx| carrier.poll_opening_input(cx)) => Err(Outcome::Ended(end)),
        result = &mut opening => result.map_err(Outcome::Refused),
    };
    // Dropping the opening future releases its admissions and closes a pending dial.
    drop(opening);
    if let Some((sub, destination)) = learned {
        record.sub = Some(sub);
        record.destination = destination;
    }
    result
}

type Learned = Option<(String, Option<Target>)>;

async fn admit_and_dial(
    relay: &Relay,
    header: &OpenHeader,
    reservation: StreamAdmission,
    learned: &mut Learned,
) -> Result<(Authorized, TcpStream), TcpErrorCode> {
    let request = OpenRequest {
        token: &header.token,
        host: &header.host,
        port: header.port,
        names: &header.names,
        now_seconds: unix_seconds(),
        now_ms: relay.monotonic_ms(),
    };
    let authorized = relay
        .policy
        .authorize(reservation, &relay.admissions, &relay.resolver, &request)
        .await;
    let authorized = match authorized {
        Ok(authorized) => authorized,
        Err(denied) => {
            *learned = denied.subject.map(|sub| (sub, denied.destination));
            return Err(denied.code);
        }
    };
    *learned = Some((
        authorized.subject.clone(),
        Some(authorized.destination.clone()),
    ));
    let target = within(
        || authorized.remaining(),
        dial(authorized.peer, relay.policy.limits.window_bytes),
    )
    .await
    .ok_or(TcpErrorCode::TargetTimeout)??;
    Ok((authorized, target))
}

/// Runs `work` within the open's remaining budget. `None` when the budget had run out before it
/// started or by the time it finished: a timer and a ready result can be polled in either order, so
/// a result at or after the deadline is late and is dropped unused.
pub async fn within<T>(
    remaining: impl Fn() -> Option<Duration>,
    work: impl Future<Output = T>,
) -> Option<T> {
    let left = remaining()?;
    let done = tokio::time::timeout(left, work).await.ok()?;
    remaining().map(|_| done)
}

/// Dials the one admitted numeric peer and configures its target socket.
async fn dial(peer: SocketAddr, receive_window: u32) -> Result<TcpStream, TcpErrorCode> {
    let target = TcpStream::connect(peer)
        .await
        .map_err(|error| TcpErrorCode::from_dial(&error))?;
    upload::resets_when_dropped(&target).map_err(|error| TcpErrorCode::from_dial(&error))?;
    let _ = target.set_nodelay(true);
    let keepalive = TcpKeepalive::new().with_time(Duration::from_secs(60));
    let socket = SockRef::from(&target);
    let _ = socket.set_tcp_keepalive(&keepalive);
    #[cfg(target_os = "linux")]
    socket
        .set_tcp_notsent_lowat(receive_window / 2)
        .map_err(|error| TcpErrorCode::from_dial(&error))?;
    #[cfg(not(target_os = "linux"))]
    let _ = receive_window;
    Ok(target)
}

#[cfg(target_os = "linux")]
fn poll_target_writable(target: &TcpStream, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
    loop {
        ready!(target.poll_write_ready(cx))?;
        // Tokio keeps a writable event cached after a successful write. Check the current
        // socket state before returning credit. A full queue arms the kernel's next wakeup,
        // and WouldBlock clears the cached Tokio event.
        match target.try_io(Interest::WRITABLE, || check_target_writable(target)) {
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
                ) => {}
            result => return Poll::Ready(result),
        }
    }
}

#[cfg(target_os = "linux")]
fn check_target_writable(target: &TcpStream) -> io::Result<()> {
    let mut fd = libc::pollfd {
        fd: target.as_raw_fd(),
        events: libc::POLLOUT,
        revents: 0,
    };
    // Linux can report POLLOUT alongside a terminal event after a reset.
    let terminal = libc::POLLERR | libc::POLLHUP | libc::POLLNVAL;
    // SAFETY: fd points to one initialized pollfd and the borrowed socket keeps its fd live.
    match unsafe { libc::poll(&mut fd, 1, 0) } {
        0 => Err(io::ErrorKind::WouldBlock.into()),
        1 if fd.revents & terminal == 0 && fd.revents & libc::POLLOUT != 0 => Ok(()),
        1 => Err(io::ErrorKind::BrokenPipe.into()),
        _ => Err(io::Error::last_os_error()),
    }
}

fn unix_seconds() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs() as i64)
        .unwrap_or_default()
}

/// The receive half of the ledger, as a carrier feeds it. A DATA frame's whole declared length is
/// charged before any of its payload is stored, so a carrier can store a frame in pieces.
pub struct Inbox {
    pub state: FlowState,
    upload: Upload,
    /// Once the target takes no more: the payload it refused, which is charged and dropped.
    refused: Option<u64>,
    /// Payload arrived since the pump last looked, which resets the idle timer.
    active: bool,
    /// Credit arrived since the pump last looked.
    credited: bool,
}

impl Inbox {
    fn new(state: FlowState) -> Inbox {
        Inbox {
            upload: Upload::new(state.receive_window as usize),
            refused: None,
            state,
            active: false,
            credited: false,
        }
    }

    /// One whole frame, as a WebSocket binary message carries it.
    pub fn frame(&mut self, message: &[u8]) -> Result<(), End> {
        match protocol::parse_frame(message).map_err(|_| PROTOCOL)? {
            Frame::Data(payload) => {
                self.data_start(payload.len())?;
                self.data(payload);
                Ok(())
            }
            Frame::Fin => self.fin(),
            Frame::Credit(credit) => self.credit(credit),
        }
    }

    /// Charges a DATA frame's declared length against the receive credit.
    pub fn data_start(&mut self, len: usize) -> Result<(), End> {
        self.state.receive_data(len).map_err(|_| PROTOCOL)
    }

    /// Stores payload of a frame [`Self::data_start`] charged.
    pub fn data(&mut self, payload: &[u8]) {
        self.active = true;
        match &mut self.refused {
            Some(refused) => *refused += payload.len() as u64,
            None => self.upload.append(payload),
        }
    }

    /// Frees the store. What it held, and what still arrives, is never credited.
    fn close_upload(&mut self) {
        self.refused = Some(self.upload.len() as u64);
        self.upload = Upload::new(0);
    }

    pub fn fin(&mut self) -> Result<(), End> {
        self.state.receive_fin().map_err(|_| PROTOCOL)
    }

    pub fn credit(&mut self, credit: u32) -> Result<(), End> {
        self.credited = true;
        self.state.apply_credit(credit).map_err(|_| PROTOCOL)
    }

    /// Upload bytes admitted for the target and not written yet.
    fn held(&self) -> u64 {
        match self.refused {
            Some(_) => 0,
            None => self.state.queued(),
        }
    }
}

/// The target's half of its connection, as far as the relay has read it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Reading {
    Open,
    Fin,
    Reset,
}

/// The relay's half of the target connection.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Writing {
    Open,
    /// The whole upload was written, then the relay's FIN.
    Shut,
    /// The target takes no more. `after_fin` when its own half had ended before it reset.
    Reset {
        after_fin: bool,
    },
}

enum Step {
    Inbound(Result<(), End>),
    Flushed,
    CarrierFailed(End),
    TargetWrote(usize),
    UploadShut,
    TargetRead(Bytes),
    TargetEof,
    TargetReadFailed,
    TargetWriteFailed(io::Error),
    Idle,
    DrainExpired,
    Shutdown,
}

/// The open phase of one stream, driven by one poll function so every wait is cancel-safe and the
/// stream holds exactly the state the ledger allows.
pub struct Pump<'a, C: Carrier> {
    carrier: &'a mut C,
    target: TcpStream,
    pub inbox: Inbox,
    // Bytes already written at the head of the upload store, still holding receive credit.
    target_written: usize,
    /// A sealed DATA frame read from the target and not yet handed to the carrier.
    pending: Option<Bytes>,
    /// What the next target read fills: empty while the target is quiet, otherwise one DATA frame's
    /// capacity, shared with the last frame split from it until the carrier drops that frame.
    read_buffer: BytesMut,
    flushing: bool,
    reading: Reading,
    writing: Writing,
    target_read: u64,
    turn: usize,
    /// `None` when the policy sets no limit.
    idle: Option<Idle>,
    drain: Option<Pin<Box<Sleep>>>,
    /// The client takes no more, and how the stream ends once what it sent is read.
    left: Option<End>,
    shutdown: Pin<Box<WaitForCancellationFutureOwned>>,
    counters: &'a FlowCounters,
}

impl<'a, C: Carrier> Pump<'a, C> {
    pub fn new(
        carrier: &'a mut C,
        target: TcpStream,
        state: FlowState,
        counters: &'a FlowCounters,
        relay: &Relay,
    ) -> Pump<'a, C> {
        let idle_ms = relay.policy.limits.idle_timeout_ms;
        let idle = (idle_ms > 0).then(|| Idle::new(Duration::from_millis(u64::from(idle_ms))));
        Pump {
            carrier,
            target,
            inbox: Inbox::new(state),
            target_written: 0,
            pending: None,
            read_buffer: BytesMut::new(),
            flushing: false,
            reading: Reading::Open,
            writing: Writing::Open,
            target_read: 0,
            turn: 0,
            idle,
            drain: None,
            left: None,
            shutdown: Box::pin(relay.shutdown.clone().cancelled_owned()),
            counters,
        }
    }

    pub async fn run(&mut self) -> End {
        self.publish();
        loop {
            let step = poll_fn(|cx| self.poll_step(cx)).await;
            if let Err(end) = self.handle(step) {
                return end;
            }
            self.publish();
            if let Some(end) = self.ended() {
                return end;
            }
        }
    }

    /// How the stream ended, once the last frame has left the relay. After a reset, whatever the
    /// target sent before it was read and handed on first.
    fn ended(&self) -> Option<End> {
        if self.flushing || self.has_frame() {
            return None;
        }
        match (self.reading, self.writing) {
            (Reading::Reset, _) | (Reading::Fin, Writing::Reset { .. }) => Some(TARGET_RESET),
            (Reading::Fin, Writing::Shut) if self.inbox.state.drained() => Some(End::Fin),
            _ => None,
        }
    }

    fn poll_step(&mut self, cx: &mut Context<'_>) -> Poll<Step> {
        if self.shutdown.as_mut().poll(cx).is_ready() {
            return Poll::Ready(Step::Shutdown);
        }
        if poll_timer(&mut self.drain, cx) {
            return Poll::Ready(Step::DrainExpired);
        }
        let handed = self.handed_to_kernel();
        if let Some(idle) = self.idle.as_mut()
            && idle.poll_over(cx, &self.target, handed).is_ready()
        {
            return Poll::Ready(Step::Idle);
        }
        if self.left.is_some() {
            return self.poll_left(cx);
        }
        if let Poll::Ready(end) = self.carrier.poll_abandoned(cx) {
            return Poll::Ready(Step::CarrierFailed(end));
        }
        // Rotate the starting source so a busy direction never starves the other.
        self.turn = (self.turn + 1) % 4;
        for index in 0..4 {
            let step = match (self.turn + index) % 4 {
                0 => self.poll_outbound(cx),
                1 => self
                    .carrier
                    .poll_input(cx, &mut self.inbox)
                    .map(Step::Inbound),
                2 => self.poll_target_write(cx),
                _ => self.poll_target_read(cx),
            };
            if step.is_ready() {
                return step;
            }
        }
        Poll::Pending
    }

    /// Without a client that takes anything, only its upload goes on.
    fn poll_left(&mut self, cx: &mut Context<'_>) -> Poll<Step> {
        let wrote = self.poll_target_write(cx);
        if wrote.is_ready() {
            return wrote;
        }
        self.carrier
            .poll_input(cx, &mut self.inbox)
            .map(Step::Inbound)
    }

    /// Hands the next frame to the carrier once the previous one flushed: credit first, then the
    /// pending DATA frame, then FIN after the target's EOF.
    fn poll_outbound(&mut self, cx: &mut Context<'_>) -> Poll<Step> {
        if !self.flushing {
            if !self.has_frame() {
                return Poll::Pending;
            }
            if let Err(end) = ready!(self.carrier.poll_ready(cx)) {
                return Poll::Ready(Step::CarrierFailed(end));
            }
            let frame = self.take_frame();
            if let Err(end) = self.carrier.start_frame(frame) {
                return Poll::Ready(Step::CarrierFailed(end));
            }
            self.flushing = true;
        }
        let flushed = ready!(self.carrier.poll_flush(cx));
        self.flushing = false;
        Poll::Ready(match flushed {
            Ok(()) => Step::Flushed,
            Err(end) => Step::CarrierFailed(end),
        })
    }

    fn has_frame(&self) -> bool {
        let state = &self.inbox.state;
        state.due_credit() > 0 || self.pending.is_some() || self.owes_fin()
    }

    /// The target's FIN was read and its frame is not handed yet.
    fn owes_fin(&self) -> bool {
        self.reading == Reading::Fin && !self.inbox.state.local_fin
    }

    /// Takes the next frame and records its handoff in the ledger.
    fn take_frame(&mut self) -> Bytes {
        let credit = self.inbox.state.due_credit();
        if credit > 0 {
            self.inbox.state.hand_credit(credit);
            return Bytes::copy_from_slice(&protocol::credit_frame(credit));
        }
        if let Some(frame) = self.pending.take() {
            self.inbox.state.hand_data(frame.len() - C::DATA_PREFIX);
            self.activity();
            return frame;
        }
        self.inbox.state.local_fin = true;
        self.start_drain();
        Bytes::from_static(&FIN_FRAME)
    }

    /// Writes queued upload bytes, then half-closes the target after the client's FIN.
    fn poll_target_write(&mut self, cx: &mut Context<'_>) -> Poll<Step> {
        if self.writing != Writing::Open {
            return Poll::Pending;
        }
        if self.target_written > 0 {
            return self.poll_written(cx, self.target_written);
        }
        if self.inbox.upload.is_empty() {
            if !self.inbox.state.remote_fin {
                return Poll::Pending;
            }
            let shut = ready!(Pin::new(&mut self.target).poll_shutdown(cx));
            return Poll::Ready(shut.map_or_else(Step::TargetWriteFailed, |()| Step::UploadShut));
        }
        loop {
            if let Err(error) = ready!(self.target.poll_write_ready(cx)) {
                return Poll::Ready(Step::TargetWriteFailed(error));
            }
            let (first, second) = self.inbox.upload.slices();
            let slices = [IoSlice::new(first), IoSlice::new(second)];
            match self.target.try_write_vectored(&slices) {
                Ok(written) => return self.poll_written(cx, written),
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
                Err(error) => return Poll::Ready(Step::TargetWriteFailed(error)),
            }
        }
    }

    fn poll_written(&mut self, _cx: &mut Context<'_>, written: usize) -> Poll<Step> {
        #[cfg(target_os = "linux")]
        match poll_target_writable(&self.target, _cx) {
            Poll::Pending => {
                self.target_written = written;
                return Poll::Pending;
            }
            Poll::Ready(Err(error)) => return Poll::Ready(Step::TargetWriteFailed(error)),
            Poll::Ready(Ok(())) => {}
        }
        self.target_written = 0;
        Poll::Ready(Step::TargetWrote(written))
    }

    /// Reads from the target only with send credit, at most the credit and 64 KiB, and only when
    /// no read is waiting for the carrier.
    fn poll_target_read(&mut self, cx: &mut Context<'_>) -> Poll<Step> {
        let credit = self.inbox.state.send_credit();
        if self.pending.is_some() {
            return Poll::Pending;
        }
        if self.reading != Reading::Open || credit == 0 {
            // No read can follow until credit returns: a stalled stream keeps no read buffer.
            self.read_buffer = BytesMut::new();
            return self.poll_target_end(cx);
        }
        let limit = credit.min(MAX_DATA_BYTES as u64) as usize;
        loop {
            match self.target.poll_read_ready(cx) {
                Poll::Ready(Ok(())) => {}
                Poll::Ready(Err(_)) => return Poll::Ready(Step::TargetReadFailed),
                Poll::Pending => {
                    // Nothing to read: an idle stream keeps no read buffer.
                    self.read_buffer = BytesMut::new();
                    return Poll::Pending;
                }
            }
            // Reclaims the last frame's allocation once the carrier has dropped it; allocates
            // without zeroing otherwise. No frame exceeds the client's window, so neither does
            // the buffer.
            self.read_buffer
                .reserve(C::DATA_PREFIX + self.frame_capacity());
            self.read_buffer.put_bytes(0, C::DATA_PREFIX);
            let read = self
                .target
                .try_read_buf(&mut (&mut self.read_buffer).limit(limit));
            match read {
                Ok(0) => {
                    // The target sends nothing more: the stream needs no read buffer.
                    self.read_buffer = BytesMut::new();
                    return Poll::Ready(Step::TargetEof);
                }
                Ok(_) => {
                    C::seal_data(&mut self.read_buffer);
                    return Poll::Ready(Step::TargetRead(self.read_buffer.split().freeze()));
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => self.read_buffer.clear(),
                Err(_) => return Poll::Ready(Step::TargetReadFailed),
            }
        }
    }

    /// Looks for the target's end without credit, and so without taking payload. Only a refused
    /// write calls for it. Nothing more arrives behind one, so payload that is there waits for the
    /// client's credit and not for the target.
    fn poll_target_end(&mut self, cx: &mut Context<'_>) -> Poll<Step> {
        if self.reading != Reading::Open || !self.refused() {
            return Poll::Pending;
        }
        match ready!(self.target.poll_peek(cx, &mut ReadBuf::new(&mut [0]))) {
            Ok(0) => Poll::Ready(Step::TargetEof),
            Ok(_) => Poll::Pending,
            Err(_) => Poll::Ready(Step::TargetReadFailed),
        }
    }

    fn refused(&self) -> bool {
        matches!(self.writing, Writing::Reset { .. })
    }

    /// The target takes no more, whether a read or a write told it.
    fn target_reset(&self) -> bool {
        self.refused() || self.reading == Reading::Reset
    }

    /// The largest DATA payload this stream can send: 64 KiB, or the client's whole send window
    /// when that is smaller.
    fn frame_capacity(&self) -> usize {
        MAX_DATA_BYTES.min(self.inbox.state.send_window as usize)
    }

    fn handle(&mut self, step: Step) -> Result<(), End> {
        match step {
            Step::Inbound(received) => {
                received?;
                self.restart_timers();
                if let Some(end) = self.left {
                    return self.client_left(end);
                }
                Ok(())
            }
            Step::Flushed => Ok(()),
            Step::CarrierFailed(end) => self.client_left(end),
            Step::TargetWrote(written) => {
                self.inbox.upload.consume(written);
                self.inbox.state.consume(written);
                Ok(())
            }
            Step::UploadShut => {
                self.writing = Writing::Shut;
                // Should this fail, the target hears a reset and not a wrong end.
                let _ = upload::closes_in_order(&self.target);
                Ok(())
            }
            Step::TargetRead(frame) => {
                self.target_read += (frame.len() - C::DATA_PREFIX) as u64;
                self.pending = Some(frame);
                Ok(())
            }
            Step::TargetEof => {
                self.reading = self.end_of_file();
                Ok(())
            }
            Step::TargetReadFailed => {
                self.reading = Reading::Reset;
                Ok(())
            }
            Step::TargetWriteFailed(error) => {
                self.upload_failed(error);
                self.left.map_or(Ok(()), |end| self.client_left(end))
            }
            Step::Idle => Err(IDLE_TIMEOUT),
            Step::DrainExpired => Err(self.silent_client()),
            Step::Shutdown => Err(SHUTDOWN),
        }
    }

    /// The client takes no more. The stream ends with `end` once nothing that may still come could
    /// reach the target: behind the client's FIN frame, or when the target takes no more.
    fn client_left(&mut self, end: End) -> Result<(), End> {
        if self.inbox.state.remote_fin || self.target_reset() {
            return Err(end);
        }
        self.left = Some(end);
        self.restart_drain();
        Ok(())
    }

    /// How the stream ends when its client owes something and is silent for [`DRAIN`]: the rest of
    /// its upload once it left, credit for the answer to a refused upload, or its close behind both
    /// FINs.
    fn silent_client(&self) -> End {
        if let Some(end) = self.left {
            return end;
        }
        if self.refused() {
            return TARGET_RESET;
        }
        DRAIN_EXPIRED
    }

    /// The target's connection and what the relay still holds of a whole upload, if `end` leaves the
    /// target any. Otherwise the connection closes here, with a reset unless the upload's own FIN is
    /// out.
    fn rest(mut self, end: End) -> Option<(TcpStream, Option<Upload>)> {
        if !self.inbox.state.remote_fin || !end.client_ended() || self.target_reset() {
            return None;
        }
        if self.writing == Writing::Shut {
            return Some((self.target, None));
        }
        // The kernel has these already.
        self.inbox.upload.consume(self.target_written);
        Some((self.target, Some(self.inbox.upload)))
    }

    /// What the end of the target's bytes means. A socket reports its reset once. When a write has
    /// taken that report, the reads behind it end with a plain end of file.
    fn end_of_file(&self) -> Reading {
        match self.writing {
            Writing::Reset { after_fin: false } => Reading::Reset,
            _ => Reading::Fin,
        }
    }

    /// Gives up the upload and leaves the target's half to be read to its end. A reset behind the
    /// target's own FIN is a broken pipe; any other is not. The socket's own report, when the
    /// failed call left it there, says more than the call's error. From here on the client has
    /// [`DRAIN`] to return credit, and again after each credit.
    fn upload_failed(&mut self, error: io::Error) {
        let cause = self.target.take_error().ok().flatten().unwrap_or(error);
        self.writing = Writing::Reset {
            after_fin: cause.kind() == io::ErrorKind::BrokenPipe,
        };
        self.target_written = 0;
        self.inbox.close_upload();
        self.restart_drain();
    }

    /// What input does to the timers: payload is activity, and after a refusal each credit gives the
    /// client the drain time again.
    fn restart_timers(&mut self) {
        if std::mem::take(&mut self.inbox.active) {
            self.activity();
        }
        if std::mem::take(&mut self.inbox.credited) && self.refused() {
            self.restart_drain();
        }
        self.start_drain();
    }

    fn activity(&mut self) {
        if let Some(idle) = self.idle.as_mut() {
            idle.active();
        }
    }

    /// How much of the upload the relay's kernel has got so far, its FIN counted as one byte.
    fn handed_to_kernel(&self) -> u64 {
        let fin = u64::from(self.writing == Writing::Shut);
        self.inbox.state.consumed + self.target_written as u64 + fin
    }

    /// The drain deadline starts once both FINs are handed.
    fn start_drain(&mut self) {
        let state = &self.inbox.state;
        if self.drain.is_none() && state.local_fin && state.remote_fin {
            self.restart_drain();
        }
    }

    fn restart_drain(&mut self) {
        self.drain = Some(Box::pin(tokio::time::sleep(DRAIN)));
    }

    fn publish(&self) {
        let counters = self.counters;
        let state = &self.inbox.state;
        let set = |counter: &std::sync::atomic::AtomicU64, value: u64| {
            counter.store(value, Ordering::Relaxed);
        };
        set(&counters.to_target, self.inbox.held());
        set(&counters.refused, self.inbox.refused.unwrap_or(0));
        set(&counters.to_client, state.handed - state.credit_applied);
        let buffered = self
            .pending
            .as_ref()
            .map_or(0, |frame| frame.len() - C::DATA_PREFIX);
        set(&counters.server_buffered, buffered as u64);
        set(&counters.target_read, self.target_read);
        set(&counters.payload_handed, state.handed);
        set(&counters.credit_handed, state.credit_handed);
        set(&counters.credit_applied, state.credit_applied);
    }
}

#[cfg(test)]
pub fn tests_inbox(state: FlowState) -> Inbox {
    Inbox::new(state)
}

#[cfg(test)]
pub fn tests_upload(inbox: &Inbox) -> Vec<u8> {
    let (first, second) = inbox.upload.slices();
    [first, second].concat()
}

fn poll_timer(timer: &mut Option<Pin<Box<Sleep>>>, cx: &mut Context<'_>) -> bool {
    timer
        .as_mut()
        .is_some_and(|sleep| sleep.as_mut().poll(cx).is_ready())
}

#[cfg(all(test, target_os = "linux"))]
#[path = "stream_upload_tests.rs"]
mod upload_tests;

#[cfg(test)]
#[path = "stream_download_tests.rs"]
mod download_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::admission::Admissions;
    use crate::policy::{DestinationEntry, Limits, Policy};
    use crate::resolver::{Answer, Family, Resolve};
    use serde_json::json;

    /// Never consulted: the destination below has a numeric connect override.
    struct NoLookups;

    impl Resolve for NoLookups {
        async fn lookup(&self, _: &str, _: Family) -> Answer {
            unreachable!("a numeric override skips resolution")
        }
    }

    /// An open admitted at time zero of a paused clock, with a one-second budget.
    async fn admitted(policy: &Policy, admissions: &Admissions) -> Authorized {
        let token =
            crate::token::mint(&policy.key, &json!({ "exp": 200, "sub": "s" }), 100).unwrap();
        let request = OpenRequest {
            token: &token,
            host: "db.example",
            port: Some(5432),
            names: &[],
            now_seconds: 100,
            now_ms: 0,
        };
        let stream = admissions.reserve().unwrap();
        policy
            .authorize(stream, admissions, &NoLookups, &request)
            .await
            .unwrap()
    }

    /// A dial whose connection is ready only once `after` has passed, raced against the budget the
    /// way `admit_and_dial` races it.
    async fn dial_ready_after(after: Duration) -> Option<&'static str> {
        let target = |host: &str| Target {
            host: host.into(),
            port: 5432,
        };
        let entry = DestinationEntry {
            target: target("db.example"),
            connect: Some(target("192.0.2.10")),
            allow_mail: false,
            udp: false,
        };
        let limits = Limits {
            connect_timeout_ms: 1000,
            ..Limits::default()
        };
        let policy = Policy::new(&[3; 32], vec![entry], None, limits, Vec::new()).unwrap();
        let admissions = Admissions::new(&policy.limits);
        let authorized = admitted(&policy, &admissions).await;
        let (connect, connected) = tokio::sync::oneshot::channel::<()>();
        let dial = within(|| authorized.remaining(), async {
            connected.await.unwrap();
            "connection"
        });
        tokio::pin!(dial);
        tokio::select! {
            biased;
            _ = &mut dial => panic!("the gated dial cannot finish yet"),
            () = tokio::task::yield_now() => {}
        }
        // The clock reaches `after`, and the connection becomes ready before the next poll.
        tokio::time::advance(after).await;
        connect.send(()).unwrap();
        dial.await
    }

    #[tokio::test(start_paused = true)]
    async fn a_dial_completing_at_the_deadline_is_late() {
        assert_eq!(
            dial_ready_after(Duration::from_millis(999)).await,
            Some("connection")
        );
        assert_eq!(dial_ready_after(Duration::from_millis(1000)).await, None);
    }

    #[test]
    fn a_data_frame_is_charged_whole_before_its_pieces_are_stored() {
        let mut inbox = Inbox::new(FlowState::new(16_384, 16_384));
        inbox.data_start(10).unwrap();
        inbox.data(&[1; 4]);
        inbox.data(&[2; 6]);
        assert_eq!(inbox.state.received, 10);
        assert_eq!(inbox.upload.len(), 10);
        // Past the window, the declared length alone is the violation.
        assert_eq!(inbox.data_start(16_384 - 9), Err(PROTOCOL));
        assert_eq!(inbox.frame(&[1]), Ok(()));
        assert_eq!(inbox.frame(&[1]), Err(PROTOCOL), "a duplicate FIN");
    }

    #[test]
    fn ends_log_their_reason() {
        assert_eq!(DRAIN_EXPIRED.reason(), "drain-expired");
        assert_eq!(HEADER_TIMEOUT.reason(), "header-timeout");
        assert_eq!(End::Lost.reason(), "carrier-loss");
        assert_eq!(End::Fin.reason(), "fin");
    }
}
