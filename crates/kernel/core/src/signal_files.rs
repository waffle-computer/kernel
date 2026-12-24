//! `signalfd` and `sigtimedwait`: signals that a program reads or waits for. They wait where they wait for a handler, so whoever
//! takes one takes it from there.
use crate::calls::{Caller, begin};
use crate::held::{Step, opened};
use crate::signals::UNCATCHABLE;
use crate::waits::{wait_alone, wait_if_it_may, wake_waiters};
use abi::child::became;
use abi::layout::{ChildCode, Errno, FileKind, object_flag, signal_record, wire};
use abi::{Answer, Refusal, Reply, Stop};
use ground::bytes::Bytes;
use ground::free::Fresh;
use ground::ids::{SignalFileId, Slot};
use ground::lock::{self, Locked, Outside};
use ground::packed::Packed;
use ground::tables::area::STAGE_BYTES;
use ground::tables::events::SignalFile;
use ground::tables::processes::{Process, Signal, SignalSet};
use ground::word::Named;

const BYTES: u32 = signal_record::BYTES;
// All signals together have room on the stage.
const _: () = assert!(SignalSet::ALL.bits().count_ones() * BYTES <= STAGE_BYTES);

/// The signals that wait for a thread, whether it blocks them or not.
#[inline(always)]
fn waiting_for(thread: &Process) -> SignalSet {
    let shared = thread.home().get().row().shared().get();
    thread.pending().get().and(shared)
}
/// Of those, the ones that the file is for.
#[inline(always)]
fn waiting(file: SignalFileId, thread: Slot) -> SignalSet {
    waiting_for(thread.row()).within(file.row().mask().get())
}
#[inline(always)]
pub fn has_any(file: SignalFileId, thread: Slot) -> bool {
    !waiting(file, thread).is_empty()
}
/// The program has been told of a signal, so no handler hears of it. Answers whether it was sent to this thread alone.
#[inline(always)]
fn take(me: Locked, thread: &Process, signal: Signal) -> bool {
    let is_own = thread.pending().get().has(signal);
    let from = if is_own {
        thread.pending()
    } else {
        thread.home().get().row().shared()
    };
    me.set(from, from.get().without(SignalSet::of(signal)));
    is_own
}

/// A new file for these signals.
#[inline(always)]
pub fn make(me: Locked, signals: u32) -> Result<SignalFileId, Errno> {
    let free = SignalFileId::first(SignalFileId::MOST).find_map(|file| Fresh::of(me.quiet(), file));
    let new = free.ok_or(Errno::ENFILE)?;
    new.clear(me.quiet());
    me.fill(new.field(SignalFile::mask), readable(signals));
    me.set(new.id().row().is_used(), true);
    Ok(new.id())
}
#[inline(always)]
fn readable(signals: u32) -> SignalSet {
    SignalSet::from_bits(signals).without(UNCATCHABLE)
}
/// The file is for other signals from now on.
#[unsafe(no_mangle)]
pub extern "C" fn read_signals(caller: u32, fd: i32, signals: u32, flags: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        if flags & !(object_flag::CLOEXEC | object_flag::NONBLOCK) != 0 {
            return Err(Errno::EINVAL.into());
        }
        let row = me.descriptor(fd).ok_or(Errno::EBADF)?.file().row();
        if !row.kind().is(FileKind::Signal) {
            return Err(Errno::EINVAL.into());
        }
        let file = row.signals().get().row();
        locked.set(file.mask(), readable(signals));
        wake_waiters(locked, file.wait());
        Ok::<_, Refusal>(())
    })
    .into()
}

/// A record on the stage for each signal that waits, the lowest first, as many as have room in `bytes`.
#[inline(never)]
pub fn read(
    outside: &mut Outside,
    caller: u32,
    fd: i32,
    bytes: u32,
    step: Step,
) -> Packed<Result<u32, Stop>> {
    let me = Caller::of(caller);
    let answer = lock::with(outside, me.worker, |locked| {
        let file = opened(me, fd, step)?;
        let row = file.row();
        if !row.kind().is(FileKind::Signal) {
            return Err(Refusal::NotHere.into());
        }
        if bytes < BYTES {
            return Err(Errno::EINVAL.into());
        }
        let signals = row.signals().get();
        let mut left = waiting(signals, me.slot);
        if left.is_empty() {
            // A signal wakes its process also when it is blocked, so this needs no list. The list is for a change of the mask.
            let seen = wait_if_it_may(locked, me, file, signals.row().wait())?;
            return Err(Stop::NotYet(seen));
        }
        let mut done = 0;
        while let Some(signal) = left.lowest().filter(|_| bytes - done >= BYTES) {
            left = left.without(SignalSet::of(signal));
            take(locked, me.thread, signal);
            tell(me, me.area().stage().part(done, BYTES), signal);
            done += BYTES;
        }
        Ok(done)
    });
    Packed::new(answer)
}
#[inline(always)]
fn tell(me: Caller, record: &Bytes, signal: Signal) {
    record.clear();
    record.put_word(signal_record::SIGNO, signal.word() as u32);
    if signal == Signal::CHLD {
        let child = Sender::of_child(me);
        record.put_word(signal_record::CODE, child.code as u32);
        record.put_word(signal_record::PID, child.pid as u32);
        record.put_word(signal_record::STATUS, child.status as u32);
    }
}

/// Who sent a signal, as far as that is known.
#[derive(Clone, Copy)]
struct Sender {
    code: i32,
    pid: i32,
    status: i32,
}
impl Sender {
    const UNKNOWN: Sender = Sender {
        code: ChildCode::Sent as i32,
        pid: 0,
        status: 0,
    };
    /// The child of which the process was told last.
    #[inline(always)]
    fn of_child(me: Caller) -> Sender {
        let (code, status) = became(me.process.child_status().get().number());
        Sender {
            code: code as i32,
            pid: me.process.child_pid().get().0,
            status,
        }
    }
}
/// Takes the lowest signal of a set, whether it is blocked or has a handler, and waits for one. Who sent it is on the stage then,
/// in three words: code, process and status. Only a call that is late gets 0.
#[unsafe(no_mangle)]
pub extern "C" fn take_signal(caller: u32, signals: u32, how: u32) -> Reply {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me.worker, |locked| {
        let waiting = waiting_for(me.thread).within(readable(signals));
        let Some(signal) = waiting.lowest() else {
            if Step(how).is_late() {
                return Ok(0);
            }
            // Every signal wakes whoever may take it.
            return Err(Stop::NotYet(wait_alone(me.slot)));
        };
        let is_own = take(locked, me.thread, signal);
        let sender = sender_of(me, signal, is_own);
        let stage = me.area().staged(0);
        stage.put_word(0, sender.code as u32);
        stage.put_word(4, sender.pid as u32);
        stage.put_word(8, sender.status as u32);
        Ok(signal.word() as u32)
    })
    .into()
}
#[inline(always)]
fn sender_of(me: Caller, signal: Signal, is_own: bool) -> Sender {
    if signal == Signal::CHLD {
        return Sender::of_child(me);
    }
    if is_own && me.has_threads() {
        return Sender {
            code: wire::FROM_THREAD,
            pid: me.process.pid().get().0,
            status: 0,
        };
    }
    Sender::UNKNOWN
}
