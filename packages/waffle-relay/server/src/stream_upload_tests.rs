use super::*;
use crate::idle::unacknowledged;
use crate::policy::{Limits, Policy};
use std::os::fd::{BorrowedFd, RawFd};
use std::pin::pin;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpSocket;
use tokio::task::coop::consume_budget;

const WINDOW: u32 = 64 * 1024;
static PAYLOAD: [u8; WINDOW as usize] = [7; WINDOW as usize];

/// A client that keeps what the relay sends it, and returns credit for it once it `reads`: for
/// everything at once, or with a `rest` for [`SLOW_READ`] bytes after each [`SLOW_REST`]. Once it is
/// `gone` it takes nothing more.
#[derive(Default)]
struct UploadClient {
    answer: Vec<u8>,
    fin: bool,
    reads: bool,
    rest: Option<Pin<Box<Sleep>>>,
    gone: bool,
}

const SLOW_READ: u64 = 4096;
/// Almost the drain time.
const SLOW_REST: Duration = Duration::from_secs(4);

impl Carrier for UploadClient {
    const KIND: log::Carrier = log::Carrier::WebSocket;
    const DATA_PREFIX: usize = 1;

    fn seal_data(frame: &mut [u8]) {
        frame[0] = 0;
    }

    fn reset_code(_: End) -> Option<u16> {
        unreachable!("the test drives the pump directly")
    }

    fn poll_opening_input(&mut self, _: &mut Context<'_>) -> Poll<End> {
        unreachable!("the test starts after open")
    }

    fn start_reply(&mut self, _: String) -> Result<(), End> {
        unreachable!("the test starts after open")
    }

    fn poll_input(&mut self, cx: &mut Context<'_>, inbox: &mut Inbox) -> Poll<Result<(), End>> {
        let unread = inbox.state.handed - inbox.state.credit_applied;
        if !self.reads || unread == 0 {
            return Poll::Pending;
        }
        let Some(rest) = self.rest.as_mut() else {
            return Poll::Ready(inbox.credit(unread as u32));
        };
        ready!(rest.as_mut().poll(cx));
        rest.set(tokio::time::sleep(SLOW_REST));
        Poll::Ready(inbox.credit(unread.min(SLOW_READ) as u32))
    }

    fn poll_abandoned(&mut self, _: &mut Context<'_>) -> Poll<End> {
        if self.gone {
            return Poll::Ready(End::Lost);
        }
        Poll::Pending
    }

    fn poll_ready(&mut self, _: &mut Context<'_>) -> Poll<Result<(), End>> {
        Poll::Ready(Ok(()))
    }

    fn start_frame(&mut self, frame: Bytes) -> Result<(), End> {
        let frame = protocol::parse_frame(&frame).unwrap();
        // Credit for the upload may follow the FIN. Nothing else does.
        if matches!(frame, Frame::Credit(_)) {
            return Ok(());
        }
        assert!(!self.fin, "data or a second FIN behind the FIN");
        match frame {
            Frame::Data(payload) => self.answer.extend_from_slice(payload),
            _ => self.fin = true,
        }
        Ok(())
    }

    fn poll_flush(&mut self, _: &mut Context<'_>) -> Poll<Result<(), End>> {
        Poll::Ready(Ok(()))
    }
}

fn unsent(target: &TcpStream) -> u64 {
    let mut bytes: libc::c_int = 0;
    // SAFETY: the live TCP fd supports SIOCOUTQNSD and bytes is a writable C int.
    let result = unsafe { libc::ioctl(target.as_raw_fd(), libc::SIOCOUTQNSD as _, &mut bytes) };
    assert_eq!(result, 0, "{}", io::Error::last_os_error());
    u64::try_from(bytes).unwrap()
}

fn poll_saturated(pump: &mut Pump<'_, UploadClient>, cx: &mut Context<'_>) -> Poll<()> {
    let window = u64::from(WINDOW);
    loop {
        // An eager client immediately spends all its remaining credit.
        let available = pump.inbox.state.receive_credit() as usize;
        if available > 0 {
            pump.inbox.data_start(available).unwrap();
            pump.inbox.data(&PAYLOAD[..available]);
        }
        let credit_before = pump.inbox.state.credit_handed;
        let step = pump.poll_step(cx);
        let queued = unsent(&pump.target);
        assert!(queued <= 2 * window, "unsent target bytes: {queued}");
        assert!(pump.inbox.state.queued() <= window);
        if pump.inbox.state.credit_handed > credit_before {
            assert!(
                check_target_writable(&pump.target).is_ok(),
                "returned credit while {queued} target bytes were unsent and the socket was blocked"
            );
        }
        match step {
            Poll::Ready(step) => pump.handle(step).unwrap(),
            Poll::Pending if queued >= window / 4 => return Poll::Ready(()),
            Poll::Pending => return Poll::Pending,
        }
    }
}

async fn slow_target() -> (TcpStream, TcpStream) {
    let listener = TcpSocket::new_v4().unwrap();
    // Set the receive buffer before the handshake so the target stalls without reading.
    listener.set_recv_buffer_size(4096).unwrap();
    listener.bind("127.0.0.1:0".parse().unwrap()).unwrap();
    let listener = listener.listen(1).unwrap();
    let target = dial(listener.local_addr().unwrap(), WINDOW).await.unwrap();
    let (reader, _) = listener.accept().await.unwrap();
    // Isolate the unsent limit from the size of the kernel's general send buffer.
    SockRef::from(&target)
        .set_send_buffer_size(1 << 20)
        .unwrap();
    (target, reader)
}

fn test_relay() -> Relay {
    limited_relay(Limits::default())
}

fn limited_relay(limits: Limits) -> Relay {
    let policy = Policy::new(&[3; 32], Vec::new(), None, limits, Vec::new()).unwrap();
    Relay::for_tests(policy)
}

#[tokio::test]
async fn slow_target_bounds_unsent_upload_and_withholds_credit() {
    tokio::time::timeout(Duration::from_secs(15), async {
        let (target, mut reader) = slow_target().await;
        let relay = test_relay();
        let counters = FlowCounters::default();
        let mut client = UploadClient::default();
        let mut pump = Pump::new(
            &mut client,
            target,
            FlowState::new(WINDOW, WINDOW),
            &counters,
            &relay,
        );
        poll_fn(|cx| poll_saturated(&mut pump, cx)).await;
        let received = pump.inbox.state.received;
        assert_eq!(pump.inbox.state.receive_credit(), 0);
        assert_eq!(received - pump.inbox.state.credit_handed, u64::from(WINDOW));

        pump.inbox.fin().unwrap();
        reader.shutdown().await.unwrap();
        let mut contents = Vec::new();
        let (end, read) = tokio::join!(pump.run(), reader.read_to_end(&mut contents));
        assert_eq!(end, End::Fin);
        assert_eq!(read.unwrap() as u64, received);
        assert!(contents.iter().all(|&byte| byte == PAYLOAD[0]));
        assert_eq!(counters.credit_handed.load(Ordering::Relaxed), received);
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn target_reset_does_not_credit_a_held_upload() {
    tokio::time::timeout(Duration::from_secs(15), async {
        let (target, mut reader) = slow_target().await;
        let relay = test_relay();
        let counters = FlowCounters::default();
        let mut client = UploadClient::default();
        let mut pump = Pump::new(
            &mut client,
            target,
            FlowState::new(WINDOW, WINDOW),
            &counters,
            &relay,
        );

        reader.shutdown().await.unwrap();
        let eof = poll_fn(|cx| pump.poll_target_read(cx)).await;
        assert!(matches!(eof, Step::TargetEof));
        pump.handle(eof).unwrap();
        poll_fn(|cx| poll_saturated(&mut pump, cx)).await;
        assert!(pump.target_written >= (WINDOW / 4) as usize);
        let credit_before = pump.inbox.state.credit_handed;

        pump.inbox.fin().unwrap();
        SockRef::from(&reader)
            .set_linger(Some(Duration::ZERO))
            .unwrap();
        drop(reader);
        pump.target.writable().await.unwrap();

        // Visit the held write first, then the carrier before the next target write.
        pump.turn = 2;
        let end = pump.run().await;
        assert_eq!(end, TARGET_RESET);
        assert_eq!(
            pump.inbox.state.credit_handed, credit_before,
            "returned upload credit after the target reset"
        );
    })
    .await
    .unwrap();
}

/// The target resets its connection, and the relay's socket has heard of it.
async fn reset(target: &TcpStream, reader: TcpStream) {
    SockRef::from(&reader)
        .set_linger(Some(Duration::ZERO))
        .unwrap();
    drop(reader);
    let broken = |error: io::Error| error.kind() == io::ErrorKind::BrokenPipe;
    while !check_target_writable(target).is_err_and(broken) {
        tokio::task::yield_now().await;
    }
    target.ready(Interest::WRITABLE).await.unwrap();
}

#[derive(Clone, Copy)]
enum Doing {
    Reading,
    /// The target's buffers are full, and the relay holds a whole window of the upload.
    Uploading,
}

/// How the target ends its connection behind the answer.
#[derive(Clone, Copy)]
enum Behind {
    Reset,
    FinThenReset,
}

const ANSWER: &[u8] = b"too large";

/// The target answers and resets, with both in the relay's socket before the relay looks again.
/// `turn` is where the pump's rotation stands. Returns the end and what the client got before it.
async fn answered(client_is: Doing, behind: Behind, turn: usize) -> (End, Vec<u8>, bool) {
    let (target, mut reader) = slow_target().await;
    let relay = test_relay();
    let counters = FlowCounters::default();
    let mut client = UploadClient::default();
    let state = FlowState::new(WINDOW, WINDOW);
    let mut pump = Pump::new(&mut client, target, state, &counters, &relay);
    if matches!(client_is, Doing::Uploading) {
        poll_fn(|cx| poll_saturated(&mut pump, cx)).await;
    }
    let credited = pump.inbox.state.credit_handed;
    reader.write_all(ANSWER).await.unwrap();
    if matches!(behind, Behind::FinThenReset) {
        reader.shutdown().await.unwrap();
    }
    reset(&pump.target, reader).await;
    pump.turn = turn;
    let end = pump.run().await;
    assert_eq!(pump.inbox.state.credit_handed, credited);
    drop(pump);
    (end, client.answer, client.fin)
}

/// The same answer for every place where the pump's rotation can stand.
async fn answered_in_every_turn(client_is: Doing, behind: Behind, fin: bool) {
    for turn in 0..4 {
        let answer = answered(client_is, behind, turn);
        let answer = tokio::time::timeout(Duration::from_secs(15), answer).await;
        assert_eq!(
            answer.unwrap(),
            (TARGET_RESET, ANSWER.to_vec(), fin),
            "turn {turn}"
        );
    }
}

#[tokio::test]
async fn an_answer_before_a_reset_reaches_a_client_that_only_reads() {
    answered_in_every_turn(Doing::Reading, Behind::Reset, false).await;
}

#[tokio::test]
async fn an_answer_before_a_reset_reaches_a_client_that_uploads() {
    answered_in_every_turn(Doing::Uploading, Behind::Reset, false).await;
}

#[tokio::test]
async fn an_answer_and_its_fin_before_a_reset_reach_a_client_that_uploads() {
    answered_in_every_turn(Doing::Uploading, Behind::FinThenReset, true).await;
}

/// Less than [`LONG`], so the relay cannot read the whole answer before the client reads.
const SMALL_WINDOW: u32 = 16 * 1024;
const LONG: usize = 40_000;

/// The target sends `length` bytes, at least a [`SMALL_WINDOW`], and resets. The client reads
/// nothing and uploads the first byte of a frame of `announced`, which the target refuses.
async fn refused_before_the_client_reads(
    pump: &mut Pump<'_, UploadClient>,
    mut reader: TcpStream,
    length: usize,
    announced: usize,
) {
    reader.write_all(&PAYLOAD[..length]).await.unwrap();
    while pump.target_read < u64::from(SMALL_WINDOW) {
        let step = poll_fn(|cx| pump.poll_step(cx)).await;
        pump.handle(step).unwrap();
    }
    reset(&pump.target, reader).await;
    pump.inbox.data_start(announced).unwrap();
    pump.inbox.data(&PAYLOAD[..1]);
    while pump.writing == Writing::Open {
        let step = poll_fn(|cx| pump.poll_step(cx)).await;
        pump.handle(step).unwrap();
    }
    assert_eq!(pump.ended(), None);
}

#[tokio::test]
async fn an_answer_before_a_reset_waits_for_the_clients_credit() {
    tokio::time::timeout(Duration::from_secs(15), async {
        let (target, reader) = slow_target().await;
        let relay = test_relay();
        let counters = FlowCounters::default();
        let mut client = UploadClient::default();
        let state = FlowState::new(WINDOW, SMALL_WINDOW);
        let mut pump = Pump::new(&mut client, target, state, &counters, &relay);
        refused_before_the_client_reads(&mut pump, reader, LONG, 1).await;
        // An upload that is still on its way is charged and dropped.
        pump.inbox.data_start(PAYLOAD.len() - 1).unwrap();
        pump.inbox.data(&PAYLOAD[1..]);
        pump.publish();
        assert_eq!(pump.inbox.upload.len(), 0);
        assert_eq!(counters.to_target.load(Ordering::Relaxed), 0);
        assert_eq!(counters.refused.load(Ordering::Relaxed), u64::from(WINDOW));
        assert_eq!(pump.inbox.state.receive_credit(), 0);
        pump.carrier.reads = true;
        assert_eq!(pump.run().await, TARGET_RESET);
        assert_eq!(pump.inbox.state.credit_handed, 0);
        drop(pump);
        assert_eq!(client.answer.len(), LONG);
        assert!(!client.fin);
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn an_answer_the_client_never_reads_ends_at_the_idle_limit() {
    tokio::time::timeout(Duration::from_secs(15), async {
        let (target, reader) = slow_target().await;
        let relay = test_relay();
        let counters = FlowCounters::default();
        let mut client = UploadClient::default();
        let state = FlowState::new(WINDOW, SMALL_WINDOW);
        let mut pump = Pump::new(&mut client, target, state, &counters, &relay);
        refused_before_the_client_reads(&mut pump, reader, LONG, 1).await;
        pump.idle = Some(Idle::new(Duration::ZERO));
        assert_eq!(pump.run().await, IDLE_TIMEOUT);
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn an_answer_of_exactly_the_clients_window_ends_without_its_credit() {
    tokio::time::timeout(Duration::from_secs(15), async {
        let (target, reader) = slow_target().await;
        let relay = test_relay();
        let counters = FlowCounters::default();
        let mut client = UploadClient::default();
        let state = FlowState::new(WINDOW, SMALL_WINDOW);
        let mut pump = Pump::new(&mut client, target, state, &counters, &relay);
        refused_before_the_client_reads(&mut pump, reader, SMALL_WINDOW as usize, 1).await;
        // Only the end of the target's bytes may end the stream here.
        pump.drain = None;
        assert_eq!(pump.run().await, TARGET_RESET);
        drop(pump);
        assert_eq!(client.answer.len(), SMALL_WINDOW as usize);
    })
    .await
    .unwrap();
}

/// Ends a refused upload whose answer needs the client's credit, on a clock that passes at once
/// while everybody waits. Returns the end and how much of the answer the client got.
async fn refused_with_a_long_answer(mut client: UploadClient) -> (End, usize) {
    let (target, reader) = slow_target().await;
    let relay = test_relay();
    let counters = FlowCounters::default();
    let reads = std::mem::take(&mut client.reads);
    let state = FlowState::new(WINDOW, SMALL_WINDOW);
    let mut pump = Pump::new(&mut client, target, state, &counters, &relay);
    refused_before_the_client_reads(&mut pump, reader, LONG, 1).await;
    pump.carrier.reads = reads;
    tokio::time::pause();
    let end = tokio::time::timeout(Duration::from_secs(60), pump.run()).await;
    drop(pump);
    (end.unwrap(), client.answer.len())
}

#[tokio::test]
async fn a_client_that_only_writes_is_cut_off_behind_its_window() {
    let client = UploadClient::default();
    assert_eq!(
        refused_with_a_long_answer(client).await,
        (TARGET_RESET, SMALL_WINDOW as usize)
    );
}

#[tokio::test]
async fn a_slow_reader_gets_the_whole_answer_to_a_refused_upload() {
    let client = UploadClient {
        reads: true,
        rest: Some(Box::pin(tokio::time::sleep(SLOW_REST))),
        ..UploadClient::default()
    };
    // The reads behind the first window take several times the drain time.
    assert!(SLOW_REST * ((LONG as u32 - SMALL_WINDOW) / SLOW_READ as u32) > 3 * DRAIN);
    assert_eq!(
        refused_with_a_long_answer(client).await,
        (TARGET_RESET, LONG)
    );
}

#[tokio::test]
async fn refused_bytes_are_those_that_arrived_and_not_those_announced() {
    const FRAME: usize = 16 * 1024;
    tokio::time::timeout(Duration::from_secs(15), async {
        let (target, reader) = slow_target().await;
        let relay = test_relay();
        let counters = FlowCounters::default();
        let mut client = UploadClient::default();
        let state = FlowState::new(WINDOW, SMALL_WINDOW);
        let mut pump = Pump::new(&mut client, target, state, &counters, &relay);
        let reported = |pump: &Pump<'_, UploadClient>| {
            pump.publish();
            (
                counters.to_target.load(Ordering::Relaxed),
                counters.refused.load(Ordering::Relaxed),
                pump.inbox.state.receive_credit() as usize,
            )
        };
        let window = WINDOW as usize;

        // The refusal comes inside a frame of which one byte has arrived.
        refused_before_the_client_reads(&mut pump, reader, LONG, FRAME).await;
        assert_eq!(reported(&pump), (0, 1, window - FRAME));
        pump.inbox.data(&PAYLOAD[1..FRAME]);
        assert_eq!(reported(&pump), (0, FRAME as u64, window - FRAME));
        // The next frame starts behind the refusal.
        pump.inbox.data_start(FRAME).unwrap();
        pump.inbox.data(&PAYLOAD[..1]);
        assert_eq!(reported(&pump), (0, FRAME as u64 + 1, window - 2 * FRAME));
        assert_eq!(pump.inbox.state.credit_handed, 0);
    })
    .await
    .unwrap();
}

/// How a target's connection ended, behind how many bytes of the upload.
#[derive(Debug, PartialEq, Eq)]
struct Taken {
    bytes: usize,
    end: Result<(), io::ErrorKind>,
}

/// What a target sees that reads only now.
async fn take(reader: &mut TcpStream) -> Taken {
    let mut contents = Vec::new();
    let end = reader.read_to_end(&mut contents).await;
    assert!(contents.iter().all(|&byte| byte == PAYLOAD[0]));
    Taken {
        bytes: contents.len(),
        end: end.map(drop).map_err(|error| error.kind()),
    }
}

const RESET: Result<(), io::ErrorKind> = Err(io::ErrorKind::ConnectionReset);

const IDLE: Duration = Duration::from_secs(1);

fn idle_relay() -> Relay {
    limited_relay(Limits {
        idle_timeout_ms: IDLE.as_millis() as u32,
        ..Limits::default()
    })
}

/// The relay looks a few times within the limit, so an end may come a little late.
fn assert_near(waited: Duration, limit: Duration) {
    assert!(waited.abs_diff(limit) < limit / 4, "{waited:?}");
}

/// A whole upload whose client left while the target's buffers and the relay were full.
struct Left {
    rest: Rest,
    /// The relay's socket, which the rest holds.
    socket: RawFd,
    reader: TcpStream,
    /// The bytes the client sent.
    sent: usize,
}

async fn left(relay: &Relay) -> Left {
    let (target, reader) = slow_target().await;
    let flow = relay.flows.register(1);
    let mut client = UploadClient::default();
    let state = FlowState::new(WINDOW, WINDOW);
    let mut pump = Pump::new(&mut client, target, state, &flow.counters, relay);
    poll_fn(|cx| poll_saturated(&mut pump, cx)).await;
    assert!(
        pump.target_written > 0,
        "the store holds bytes the kernel has"
    );
    let sent = pump.inbox.state.received as usize;
    pump.inbox.fin().unwrap();
    pump.carrier.gone = true;
    let end = pump.run().await;
    assert_eq!(end, End::Lost);
    let held = pump.inbox.upload.len() - pump.target_written;
    let (target, upload) = pump.rest(end).expect("a rest");
    let socket = target.as_raw_fd();
    // A reply that the client did not take.
    flow.counters.server_buffered.store(1, Ordering::Relaxed);
    let rest = Rest::new(target, upload, flow, &relay.policy.limits);
    let now = &relay.flows.snapshot()[0];
    assert_eq!(now.to_target_bytes, held as u64);
    assert_eq!(now.server_buffered_bytes, 0);
    Left {
        rest,
        socket,
        reader,
        sent,
    }
}

#[tokio::test]
async fn a_target_takes_the_whole_upload_of_a_client_that_left() {
    tokio::time::timeout(Duration::from_secs(15), async {
        let relay = test_relay();
        let Left {
            rest,
            mut reader,
            sent,
            ..
        } = left(&relay).await;
        assert_eq!(relay.flows.snapshot().len(), 1);
        let (delivered, taken) =
            tokio::join!(rest.deliver(relay.shutdown.clone()), take(&mut reader));
        assert_eq!(delivered, Ok(()));
        assert_eq!(
            taken,
            Taken {
                bytes: sent,
                end: Ok(())
            }
        );
        assert!(relay.flows.snapshot().is_empty());
    })
    .await
    .unwrap();
}

/// More than the sockets between the target and the relay hold.
const LONG_ANSWER: usize = 16 << 20;

#[tokio::test]
async fn a_target_that_answers_before_it_reads_takes_the_whole_rest() {
    tokio::time::timeout(Duration::from_secs(60), async {
        let relay = test_relay();
        let Left {
            rest,
            mut reader,
            sent,
            ..
        } = left(&relay).await;
        let answers_first = async {
            reader.write_all(&vec![1; LONG_ANSWER]).await.unwrap();
            take(&mut reader).await
        };
        let (delivered, taken) = tokio::join!(rest.deliver(relay.shutdown.clone()), answers_first);
        assert_eq!(delivered, Ok(()));
        assert_eq!(
            taken,
            Taken {
                bytes: sent,
                end: Ok(())
            }
        );
    })
    .await
    .unwrap();
}

/// No limit for connected clients is the default limit for a rest: nobody comes back to end it.
#[tokio::test]
async fn a_rest_the_target_does_not_take_is_reset_at_the_idle_limit() {
    let default = Limits::default().idle_timeout_ms;
    for (idle_timeout_ms, limit) in [(1000, 1000), (0, default)] {
        let relay = limited_relay(Limits {
            idle_timeout_ms,
            ..Limits::default()
        });
        let Left {
            rest,
            mut reader,
            sent,
            ..
        } = left(&relay).await;
        tokio::time::pause();
        let started = tokio::time::Instant::now();
        let delivered = rest.deliver(relay.shutdown.clone()).await;
        let waited = started.elapsed();
        tokio::time::resume();
        assert_eq!(delivered, Err(IDLE_TIMEOUT));
        assert_near(waited, Duration::from_millis(limit.into()));
        let taken = take(&mut reader).await;
        assert_eq!(taken.end, RESET);
        assert!(taken.bytes < sent);
    }
}

#[tokio::test]
async fn a_relay_that_stops_resets_the_target_of_a_rest() {
    let relay = test_relay();
    let Left {
        rest,
        mut reader,
        sent,
        ..
    } = left(&relay).await;
    relay.shutdown.cancel();
    assert_eq!(rest.deliver(relay.shutdown.clone()).await, Err(SHUTDOWN));
    let taken = take(&mut reader).await;
    assert_eq!(taken.end, RESET);
    assert!(taken.bytes < sent);
}

/// The client takes no more, and only then its last bytes arrive.
#[tokio::test]
async fn a_client_that_takes_no_more_is_read_to_its_fin() {
    let (target, mut reader) = slow_target().await;
    let relay = test_relay();
    let flow = relay.flows.register(1);
    let mut client = UploadClient {
        gone: true,
        ..UploadClient::default()
    };
    let state = FlowState::new(WINDOW, WINDOW);
    let mut pump = Pump::new(&mut client, target, state, &flow.counters, &relay);
    let step = poll_fn(|cx| pump.poll_step(cx)).await;
    assert_eq!(pump.handle(step), Ok(()));
    pump.inbox.data_start(ANSWER.len()).unwrap();
    pump.inbox.data(&PAYLOAD[..ANSWER.len()]);
    assert_eq!(pump.handle(Step::Inbound(Ok(()))), Ok(()));
    pump.inbox.fin().unwrap();
    assert_eq!(pump.handle(Step::Inbound(Ok(()))), Err(End::Lost));
    let (target, upload) = pump.rest(End::Lost).expect("a rest");
    let rest = Rest::new(target, upload, flow, &relay.policy.limits);
    assert_eq!(rest.deliver(relay.shutdown.clone()).await, Ok(()));
    let taken = take(&mut reader).await;
    assert_eq!(
        taken,
        Taken {
            bytes: ANSWER.len(),
            end: Ok(())
        }
    );
}

#[tokio::test]
async fn a_client_that_leaves_before_its_fin_resets_the_target() {
    let (target, mut reader) = slow_target().await;
    let relay = test_relay();
    let counters = FlowCounters::default();
    let mut client = UploadClient::default();
    let state = FlowState::new(WINDOW, WINDOW);
    let mut pump = Pump::new(&mut client, target, state, &counters, &relay);
    poll_fn(|cx| poll_saturated(&mut pump, cx)).await;
    pump.carrier.gone = true;
    // Nothing more comes, so the relay waits for the FIN as long as it waits for any client.
    tokio::time::pause();
    let end = pump.run().await;
    tokio::time::resume();
    assert_eq!(end, End::Lost);
    assert!(pump.rest(end).is_none());
    assert_eq!(take(&mut reader).await.end, RESET);
}

/// More than a slow target's buffer, and less than the relay lets its own kernel hold unsent.
const KERNEL_HOLDS: usize = 20_000;

/// A whole upload whose client left when the relay had handed all of it and the FIN to the kernel.
async fn left_to_the_kernel(relay: &Relay, bytes: usize) -> Left {
    let (target, reader) = slow_target().await;
    let flow = relay.flows.register(1);
    let mut client = UploadClient::default();
    let state = FlowState::new(WINDOW, WINDOW);
    let mut pump = Pump::new(&mut client, target, state, &flow.counters, relay);
    pump.inbox.data_start(bytes).unwrap();
    pump.inbox.data(&PAYLOAD[..bytes]);
    pump.inbox.fin().unwrap();
    while pump.writing == Writing::Open {
        let step = poll_fn(|cx| pump.poll_step(cx)).await;
        pump.handle(step).unwrap();
    }
    pump.carrier.gone = true;
    let end = pump.run().await;
    assert_eq!(end, End::Lost);
    let (target, upload) = pump.rest(end).expect("a rest");
    assert!(upload.is_none(), "the relay itself holds nothing");
    Left {
        socket: target.as_raw_fd(),
        rest: Rest::new(target, upload, flow, &relay.policy.limits),
        reader,
        sent: bytes,
    }
}

/// Linux drops what it still has to send if the relay closes the socket with the reply unread.
#[tokio::test]
async fn a_target_that_replies_before_it_reads_takes_what_the_kernel_holds() {
    tokio::time::timeout(Duration::from_secs(15), async {
        let relay = test_relay();
        let Left {
            rest,
            mut reader,
            sent,
            ..
        } = left_to_the_kernel(&relay, KERNEL_HOLDS).await;
        reader.write_all(ANSWER).await.unwrap();
        let (delivered, taken) =
            tokio::join!(rest.deliver(relay.shutdown.clone()), take(&mut reader));
        assert_eq!(delivered, Ok(()));
        assert_eq!(
            taken,
            Taken {
                bytes: sent,
                end: Ok(())
            }
        );
        assert!(relay.flows.snapshot().is_empty());
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn what_the_kernel_holds_keeps_the_stream_to_the_idle_limit() {
    let relay = idle_relay();
    let Left { rest, reader, .. } = left_to_the_kernel(&relay, KERNEL_HOLDS).await;
    tokio::time::pause();
    let started = tokio::time::Instant::now();
    let delivered = rest.deliver(relay.shutdown.clone()).await;
    let waited = started.elapsed();
    tokio::time::resume();
    assert_eq!(delivered, Err(IDLE_TIMEOUT));
    assert_near(waited, IDLE);
    drop(reader);
}

#[tokio::test]
async fn a_relay_that_stops_leaves_its_kernel_what_that_holds() {
    let relay = test_relay();
    let Left {
        rest,
        mut reader,
        sent,
        ..
    } = left_to_the_kernel(&relay, KERNEL_HOLDS).await;
    relay.shutdown.cancel();
    assert_eq!(rest.deliver(relay.shutdown.clone()).await, Err(SHUTDOWN));
    assert_eq!(
        take(&mut reader).await,
        Taken {
            bytes: sent,
            end: Ok(())
        }
    );
}

/// Waits until the relay lets its kernel finish the upload alone, which it does behind the FIN.
async fn finished(socket: RawFd) {
    // SAFETY: the rest keeps the socket open meanwhile.
    let socket = unsafe { BorrowedFd::borrow_raw(socket) };
    while SockRef::from(&socket).linger().unwrap().is_some() {
        tokio::task::yield_now().await;
    }
}

/// Here the rest itself has handed its kernel the last bytes and the FIN when the relay stops.
#[tokio::test]
async fn a_relay_that_stops_behind_the_fin_of_a_rest_leaves_its_kernel_what_that_holds() {
    tokio::time::timeout(Duration::from_secs(15), async {
        let (target, mut reader) = slow_target().await;
        let socket = target.as_raw_fd();
        let relay = test_relay();
        let mut upload = Upload::new(WINDOW as usize);
        upload.append(&PAYLOAD[..KERNEL_HOLDS]);
        let flow = relay.flows.register(1);
        let rest = Rest::new(target, Some(upload), flow, &relay.policy.limits);
        let stops = async {
            finished(socket).await;
            relay.shutdown.cancel();
        };
        let (delivered, ()) = tokio::join!(rest.deliver(relay.shutdown.clone()), stops);
        assert_eq!(delivered, Err(SHUTDOWN));
        assert_eq!(
            take(&mut reader).await,
            Taken {
                bytes: KERNEL_HOLDS,
                end: Ok(())
            }
        );
    })
    .await
    .unwrap();
}

fn give_up(reader: TcpStream) {
    SockRef::from(&reader)
        .set_linger(Some(Duration::ZERO))
        .unwrap();
    drop(reader);
}

#[tokio::test]
async fn a_target_that_resets_ends_what_the_kernel_holds() {
    tokio::time::timeout(Duration::from_secs(15), async {
        let relay = test_relay();
        let Left { rest, reader, .. } = left_to_the_kernel(&relay, KERNEL_HOLDS).await;
        give_up(reader);
        let delivered = rest.deliver(relay.shutdown.clone()).await;
        assert_eq!(delivered, Err(TARGET_RESET));
    })
    .await
    .unwrap();
}

/// Behind the target's own FIN no read tells of its reset.
#[tokio::test]
async fn a_reset_behind_the_targets_end_ends_what_the_kernel_holds() {
    tokio::time::timeout(Duration::from_secs(15), async {
        let (mut target, mut reader) = slow_target().await;
        target.write_all(&PAYLOAD[..KERNEL_HOLDS]).await.unwrap();
        target.shutdown().await.unwrap();
        reader.shutdown().await.unwrap();
        give_up(reader);
        assert_eq!(upload::landed(&target).await, Err(TARGET_RESET));
    })
    .await
    .unwrap();
}

/// Nobody hears the answer any more, so it keeps the stream only until the target has the upload.
#[tokio::test]
async fn an_answer_without_an_end_does_not_keep_the_stream() {
    tokio::time::timeout(Duration::from_secs(15), async {
        let relay = test_relay();
        let Left {
            rest, mut reader, ..
        } = left_to_the_kernel(&relay, ANSWER.len()).await;
        let answer = async { while reader.write_all(&PAYLOAD).await.is_ok() {} };
        let (delivered, ()) = tokio::join!(rest.deliver(relay.shutdown.clone()), answer);
        assert_eq!(delivered, Ok(()));
    })
    .await
    .unwrap();
}

/// The idle limit and the relay's own end leave no rest, though the upload is whole.
#[tokio::test]
async fn an_end_the_client_did_not_choose_resets_the_target() {
    for end in [IDLE_TIMEOUT, SHUTDOWN] {
        let (target, mut reader) = slow_target().await;
        let relay = test_relay();
        let counters = FlowCounters::default();
        let mut client = UploadClient::default();
        let state = FlowState::new(WINDOW, WINDOW);
        let mut pump = Pump::new(&mut client, target, state, &counters, &relay);
        poll_fn(|cx| poll_saturated(&mut pump, cx)).await;
        pump.inbox.fin().unwrap();
        assert!(pump.rest(end).is_none());
        assert_eq!(take(&mut reader).await.end, RESET);
    }
}

/// How long a target waits for the relay, on a clock that never stands.
const HANG_CAP: Duration = Duration::from_secs(15);

/// Reads a little at a time, until `enough`.
async fn sip(reader: &mut TcpStream, enough: impl Fn() -> bool) -> usize {
    let started = std::time::Instant::now();
    let mut read = 0;
    let mut some = [0; 512];
    while !enough() {
        assert!(started.elapsed() < HANG_CAP, "read {read} bytes and waits");
        match reader.try_read(&mut some) {
            Ok(bytes) => {
                assert!(some[..bytes].iter().all(|&byte| byte == PAYLOAD[0]));
                read += bytes;
            }
            Err(error) => assert_eq!(error.kind(), io::ErrorKind::WouldBlock),
        }
        tokio::task::yield_now().await;
    }
    read
}

/// The time between two sips: less than the idle limit.
const PAUSE: Duration = Duration::from_millis(600);

/// This many pauses take several idle limits, and less than a client has for its close.
const PAUSES: u32 = 5;

/// A target that takes little for several idle limits, but something within each. The little makes
/// no room for a write of the relay. The clock has to stand, and goes on afterwards.
async fn take_little(reader: &mut TcpStream, socket: RawFd) -> usize {
    let waiting = || unacknowledged(&socket).unwrap();
    let mut bytes = 0;
    for _ in 0..PAUSES {
        tokio::time::sleep(PAUSE).await;
        let before = waiting();
        bytes += sip(reader, || waiting() < before).await;
    }
    tokio::time::resume();
    bytes
}

/// A target that takes little for several idle limits, and then everything.
async fn take_slowly(mut reader: TcpStream, socket: RawFd) -> Taken {
    let bytes = take_little(&mut reader, socket).await;
    let last = tokio::time::timeout(HANG_CAP, take(&mut reader)).await;
    let last = last.expect("an end of the target's connection");
    Taken {
        bytes: bytes + last.bytes,
        end: last.end,
    }
}

#[tokio::test]
async fn a_target_that_takes_a_rest_slowly_outlasts_the_idle_limit() {
    let relay = idle_relay();
    let Left {
        rest,
        socket,
        reader,
        sent,
    } = left(&relay).await;
    tokio::time::pause();
    let (delivered, taken) = tokio::join!(
        rest.deliver(relay.shutdown.clone()),
        take_slowly(reader, socket)
    );
    assert_eq!(delivered, Ok(()));
    assert_eq!(
        taken,
        Taken {
            bytes: sent,
            end: Ok(())
        }
    );
}

/// A silent client may take longer for its close than the idle limit. The rest waits for that, and
/// the target does not.
#[tokio::test]
async fn what_a_target_takes_during_the_clients_close_counts() {
    let relay = idle_relay();
    let Left {
        rest,
        socket,
        mut reader,
        sent,
    } = left(&relay).await;
    tokio::time::pause();
    let during = take_little(&mut reader, socket).await;
    let (delivered, last) = tokio::join!(rest.deliver(relay.shutdown.clone()), take(&mut reader));
    assert_eq!(delivered, Ok(()));
    assert_eq!(
        last,
        Taken {
            bytes: sent - during,
            end: Ok(())
        }
    );
}

/// Spends the turn that the worker gives this task, and says how much it was.
fn spend(cx: &mut Context<'_>, most: u32) -> u32 {
    let mut spent = 0;
    while spent < most && pin!(consume_budget()).poll(cx).is_ready() {
        spent += 1;
    }
    spent
}

/// Reading replies can use up every turn. Here each turn has one unit left and a reply to read, and
/// the limit gets the unit.
#[tokio::test]
async fn a_target_that_talks_and_takes_nothing_is_reset_at_the_idle_limit() {
    let relay = idle_relay();
    let Left {
        rest, mut reader, ..
    } = left(&relay).await;
    // Enough for more turns than the test takes.
    reader.write_all(&PAYLOAD).await.unwrap();
    tokio::task::yield_now().await;
    let turn = poll_fn(|cx| Poll::Ready(spend(cx, u32::MAX))).await;
    let mut delivery = pin!(rest.deliver(relay.shutdown.clone()));
    tokio::time::pause();
    let mut polled = Poll::Pending;
    // The target's kernel may still acknowledge something in the first ones.
    for _ in 0..5 {
        tokio::time::advance(2 * IDLE).await;
        tokio::task::yield_now().await;
        polled = poll_fn(|cx| {
            spend(cx, turn - 1);
            Poll::Ready(delivery.as_mut().poll(cx))
        })
        .await;
        if polled.is_ready() {
            break;
        }
    }
    assert_eq!(polled, Poll::Ready(Err(IDLE_TIMEOUT)));
}

/// Here each sip makes room for a write, so as much waits for the target after it as before.
#[tokio::test]
async fn a_target_that_takes_a_long_rest_slowly_outlasts_the_idle_limit() {
    const LONG_REST: usize = 4 * WINDOW as usize;
    let (target, mut reader) = slow_target().await;
    let relay = idle_relay();
    let mut upload = Upload::new(LONG_REST);
    upload.append(&vec![PAYLOAD[0]; LONG_REST]);
    let flow = relay.flows.register(1);
    let rest = Rest::new(target, Some(upload), flow, &relay.policy.limits);
    let held = || relay.flows.snapshot()[0].to_target_bytes;
    let taking = async {
        let mut bytes = 0;
        while held() > 0 {
            tokio::time::sleep(PAUSE).await;
            let before = held();
            bytes += sip(&mut reader, || held() < before).await;
        }
        tokio::time::resume();
        let last = take(&mut reader).await;
        assert_eq!(last.end, Ok(()));
        bytes + last.bytes
    };
    tokio::time::pause();
    let started = tokio::time::Instant::now();
    let (delivered, taken) = tokio::join!(rest.deliver(relay.shutdown.clone()), taking);
    assert_eq!(delivered, Ok(()));
    assert_eq!(taken, LONG_REST);
    assert!(started.elapsed() > 2 * IDLE);
}

#[tokio::test]
async fn a_target_that_takes_slowly_keeps_a_connected_client_from_idling() {
    let (target, reader) = slow_target().await;
    let socket = target.as_raw_fd();
    let relay = idle_relay();
    let counters = FlowCounters::default();
    let mut client = UploadClient::default();
    let state = FlowState::new(WINDOW, WINDOW);
    let mut pump = Pump::new(&mut client, target, state, &counters, &relay);
    poll_fn(|cx| poll_saturated(&mut pump, cx)).await;
    let sent = pump.inbox.state.received as usize;
    pump.inbox.fin().unwrap();
    tokio::time::pause();
    let (end, taken) = tokio::join!(pump.run(), take_slowly(reader, socket));
    assert_eq!(end, End::Fin);
    assert_eq!(
        taken,
        Taken {
            bytes: sent,
            end: Ok(())
        }
    );
}

/// The client sends into the relay's store while the target takes nothing.
#[tokio::test]
async fn a_client_that_sends_slowly_keeps_its_stream_from_idling() {
    let (target, _reader) = slow_target().await;
    target.writable().await.unwrap();
    while target.try_write(&PAYLOAD).is_ok() {}
    let relay = idle_relay();
    let counters = FlowCounters::default();
    let mut client = UploadClient::default();
    let state = FlowState::new(WINDOW, WINDOW);
    let mut pump = Pump::new(&mut client, target, state, &counters, &relay);
    tokio::time::pause();
    for _ in 0..PAUSES {
        pump.inbox.data_start(1).unwrap();
        pump.inbox.data(&PAYLOAD[..1]);
        pump.handle(Step::Inbound(Ok(()))).unwrap();
        let ended = tokio::time::timeout(PAUSE, pump.run()).await;
        assert!(ended.is_err(), "{ended:?}");
    }
    assert_eq!(pump.inbox.upload.len(), PAUSES as usize);
    assert_eq!(pump.run().await, IDLE_TIMEOUT);
}

/// The client has credit for all of it and returns none, so only the answers themselves count.
#[tokio::test]
async fn a_target_that_answers_slowly_keeps_its_stream_from_idling() {
    let (target, mut reader) = slow_target().await;
    let relay = idle_relay();
    let counters = FlowCounters::default();
    let mut client = UploadClient::default();
    let state = FlowState::new(WINDOW, WINDOW);
    let mut pump = Pump::new(&mut client, target, state, &counters, &relay);
    tokio::time::pause();
    for answers in 1..=u64::from(PAUSES) {
        reader.write_all(&PAYLOAD[..1]).await.unwrap();
        // The clock stands as long as something else is to do.
        let arrives = async {
            while counters.payload_handed.load(Ordering::Relaxed) < answers {
                tokio::task::yield_now().await;
            }
        };
        tokio::select! {
            end = pump.run() => panic!("{end:?}"),
            () = arrives => {}
        }
        let ended = tokio::time::timeout(PAUSE, pump.run()).await;
        assert!(ended.is_err(), "{ended:?}");
    }
    assert_eq!(pump.run().await, IDLE_TIMEOUT);
    assert_eq!(client.answer.len(), PAUSES as usize);
}

/// Both FINs are out, and the client does not close. Its upload is whole all the same.
#[tokio::test]
async fn a_client_that_keeps_its_finished_stream_open_leaves_a_rest() {
    let (target, mut reader) = slow_target().await;
    let relay = test_relay();
    let flow = relay.flows.register(1);
    let mut client = UploadClient::default();
    let state = FlowState::new(WINDOW, WINDOW);
    let mut pump = Pump::new(&mut client, target, state, &flow.counters, &relay);
    poll_fn(|cx| poll_saturated(&mut pump, cx)).await;
    let sent = pump.inbox.state.received as usize;
    pump.inbox.fin().unwrap();
    reader.shutdown().await.unwrap();
    while !pump.inbox.state.local_fin {
        let step = poll_fn(|cx| pump.poll_step(cx)).await;
        pump.handle(step).unwrap();
    }
    tokio::time::pause();
    let end = pump.run().await;
    tokio::time::resume();
    assert_eq!(end, DRAIN_EXPIRED);
    let (target, upload) = pump.rest(end).expect("a rest");
    let rest = Rest::new(target, upload, flow, &relay.policy.limits);
    let (delivered, taken) = tokio::join!(rest.deliver(relay.shutdown.clone()), take(&mut reader));
    assert_eq!(delivered, Ok(()));
    assert_eq!(
        taken,
        Taken {
            bytes: sent,
            end: Ok(())
        }
    );
}

/// The target had its bytes long before the limit, so they do not count again at the end of it.
#[tokio::test]
async fn a_stream_that_falls_silent_ends_after_one_idle_limit() {
    let (target, _reader) = slow_target().await;
    let socket = target.as_raw_fd();
    let relay = idle_relay();
    let counters = FlowCounters::default();
    let mut client = UploadClient::default();
    let state = FlowState::new(WINDOW, WINDOW);
    let mut pump = Pump::new(&mut client, target, state, &counters, &relay);
    pump.inbox.data_start(1).unwrap();
    pump.inbox.data(&PAYLOAD[..1]);
    let step = poll_fn(|cx| pump.poll_step(cx)).await;
    assert!(matches!(step, Step::TargetWrote(1)));
    pump.handle(step).unwrap();
    while unacknowledged(&socket).unwrap() > 0 {
        tokio::task::yield_now().await;
    }
    tokio::time::pause();
    let started = tokio::time::Instant::now();
    assert_eq!(pump.run().await, IDLE_TIMEOUT);
    assert_near(started.elapsed(), IDLE);
}

/// Nobody waits for the answer any more, and what the client still sends cannot reach the target.
#[tokio::test]
async fn a_client_that_leaves_behind_a_refused_upload_ends_the_stream_at_once() {
    let (target, reader) = slow_target().await;
    let relay = test_relay();
    let counters = FlowCounters::default();
    let mut client = UploadClient::default();
    let state = FlowState::new(WINDOW, SMALL_WINDOW);
    let mut pump = Pump::new(&mut client, target, state, &counters, &relay);
    refused_before_the_client_reads(&mut pump, reader, LONG, 1).await;
    pump.carrier.gone = true;
    let step = poll_fn(|cx| pump.poll_step(cx)).await;
    assert_eq!(pump.handle(step), Err(End::Lost));
    pump.inbox.fin().unwrap();
    assert!(pump.rest(End::Lost).is_none());
}

#[tokio::test]
async fn a_target_that_refuses_the_last_bytes_of_a_client_that_left_ends_the_stream_at_once() {
    let (target, reader) = slow_target().await;
    let relay = test_relay();
    let counters = FlowCounters::default();
    let mut client = UploadClient {
        gone: true,
        ..UploadClient::default()
    };
    let state = FlowState::new(WINDOW, WINDOW);
    let mut pump = Pump::new(&mut client, target, state, &counters, &relay);
    let step = poll_fn(|cx| pump.poll_step(cx)).await;
    assert_eq!(pump.handle(step), Ok(()));
    reset(&pump.target, reader).await;
    pump.inbox.data_start(1).unwrap();
    pump.inbox.data(&PAYLOAD[..1]);
    assert_eq!(pump.handle(Step::Inbound(Ok(()))), Ok(()));
    let step = poll_fn(|cx| pump.poll_step(cx)).await;
    assert_eq!(pump.handle(step), Err(End::Lost));
}
