//! `signalfd`: signals that a program reads. They wait where they wait for a handler, so whoever takes one takes it from there, and
//! no handler hears of it.
use crate::calls::{Caller, begin, changed};
use crate::held::{Step, opened};
use crate::masks::{Claimed, take_next};
use crate::signals::UNCATCHABLE;
use crate::waits::{tell_watchers, wait_if_it_may, wake_waiters};
use abi::child::became;
use abi::layout::{Errno, FileKind, object_flag, signal_record, wire};
use abi::{Answer, Refusal, Stop};
use ground::bytes::Bytes;
use ground::free::Fresh;
use ground::ids::{SignalFileId, Slot};
use ground::lock::{self, Locked, Outside};
use ground::packed::Packed;
use ground::tables::area::STAGE_BYTES;
use ground::tables::events::SignalFile;
use ground::tables::global;
use ground::tables::processes::{Signal, SignalSet};
use ground::word::Named;

const BYTES: u32 = signal_record::BYTES;
// All signals together have room on the stage.
const _: () = assert!(SignalSet::ALL.bits().count_ones() * BYTES <= STAGE_BYTES);

/// Whether one of its signals waits for this thread. It may block them or not.
#[inline(always)]
pub fn has_any(file: SignalFileId, thread: Slot) -> bool {
    let row = thread.row();
    let shared = row.home().get().row().shared().get();
    let waiting = row.pending().get().and(shared);
    !waiting.within(file.row().mask().get()).is_empty()
}

/// This signal waits from now on, and an `epoll` that watches a file for it may have to tell that. Whoever reads the file is woken with
/// the process. Most systems never have such a file, and then this looks at no row.
#[inline(always)]
pub fn tell_sent(me: Locked, signal: Signal) {
    let high = global::signal_file_high().get();
    if high != 0 {
        tell_files(me, signal, high);
    }
}
#[inline(never)]
fn tell_files(me: Locked, signal: Signal, high: u32) {
    for file in SignalFileId::first(high) {
        let row = file.row();
        if row.is_used().get() && row.mask().get().has(signal) {
            tell_watchers(me, row.wait());
        }
    }
}

/// A new file for these signals.
#[inline(always)]
pub fn make(me: Locked, signals: u32) -> Result<SignalFileId, Errno> {
    let free = SignalFileId::first(SignalFileId::MOST).find_map(|file| Fresh::of(me.quiet(), file));
    let new = free.ok_or(Errno::ENFILE)?;
    new.clear(me.quiet());
    me.fill(new.field(SignalFile::mask), readable(signals));
    // The mark never goes back. As the first free row is taken, it says how many files there were at one time.
    let high = global::signal_file_high();
    let after = new.id().index() + 1;
    if after > high.get() {
        me.set(high, after);
    }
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

/// A record on the stage for each signal that waits, those of the thread itself first, as many as have room in `bytes`.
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
            return Err(changed(locked.quiet(), row).into());
        }
        if bytes < BYTES {
            return Err(Errno::EINVAL.into());
        }
        let signals = row.signals().get();
        if !has_any(signals, me.slot) {
            // A signal wakes its process also when it is blocked, so this needs no list. The list is for a change of the mask.
            let seen = wait_if_it_may(locked, me, file, signals.row().wait())?;
            return Err(Stop::NotYet(seen));
        }
        let mut done = 0;
        while bytes - done >= BYTES {
            let Some(claimed) = take_next(locked, me, signals.row().mask().get()) else {
                break;
            };
            tell(me, me.area().stage().part(done, BYTES), claimed);
            done += BYTES;
        }
        Ok(done)
    });
    Packed::new(answer)
}
#[inline(always)]
fn tell(me: Caller, record: &Bytes, claimed: Claimed) {
    let process = me.process;
    record.clear();
    record.put_word(signal_record::SIGNO, claimed.signal.word() as u32);
    if claimed.is_from_thread() {
        record.put_word(signal_record::CODE, wire::FROM_THREAD as u32);
        record.put_word(signal_record::PID, process.pid().get().0 as u32);
    } else if claimed.signal == Signal::CHLD {
        // The child of which the process was told last.
        let (code, status) = became(process.child_status().get().number());
        record.put_word(signal_record::CODE, code as u32);
        record.put_word(signal_record::PID, process.child_pid().get().0 as u32);
        record.put_word(signal_record::STATUS, status as u32);
    }
}
