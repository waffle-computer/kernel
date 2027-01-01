use super::*;
use crate::policy::{Limits, Policy};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpSocket;

const WINDOW: u32 = 64 * 1024;
static PAYLOAD: [u8; WINDOW as usize] = [7; WINDOW as usize];

/// A client that keeps what the relay sends it, and returns credit for it once it `reads`: for
/// everything at once, or with a `rest` for [`SLOW_READ`] bytes after each [`SLOW_REST`].
#[derive(Default)]
struct UploadClient {
    answer: Vec<u8>,
    fin: bool,
    reads: bool,
    rest: Option<Pin<Box<Sleep>>>,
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
    let policy = Policy::new(&[3; 32], Vec::new(), None, Limits::default(), Vec::new()).unwrap();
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
        assert_eq!(pump.inbox.upload.len, 0);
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
        pump.idle = Some(Box::pin(tokio::time::sleep(Duration::ZERO)));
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
