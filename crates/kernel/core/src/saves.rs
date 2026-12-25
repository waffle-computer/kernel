//! `fsync`, `fdatasync` and `sync`. The disk Worker saves everything together, so each of these waits until it has saved what there was
//! when the call began, whatever file that is in.
use crate::calls::{Behind, Caller, begin};
use crate::waits::wait_on;
use abi::layout::{DiskState, Errno, store};
use abi::{LongAnswer, Numbered, Refusal, Reply, Stop};
use ground::lock::{self, Outside, Quiet};
use ground::tables::global;
use ground::tables::store::head;

/// Asks for that with an open file. The answer is 0 when there is nothing to wait for, and otherwise what [`saved`] has to hear.
#[unsafe(no_mangle)]
pub extern "C" fn save(caller: u32, fd: i32) -> LongAnswer {
    let (me, mut outside) = begin(caller);
    has_a_place(me, fd)
        .and_then(|()| ask(&mut outside, me))
        .into()
}
/// Asks for it without one. The answer is as that of [`save`].
#[unsafe(no_mangle)]
pub extern "C" fn save_all(caller: u32) -> LongAnswer {
    let (me, mut outside) = begin(caller);
    ask(&mut outside, me).into()
}
/// Waits until the disk Worker has done what `ticket` stands for.
#[unsafe(no_mangle)]
pub extern "C" fn saved(caller: u32, ticket: i32) -> Reply {
    let (me, mut outside) = begin(caller);
    wait_for(&mut outside, me, ticket).into()
}

/// Whether the file could be on a disk.
#[inline(always)]
fn has_a_place(me: Caller, fd: i32) -> Result<(), Refusal> {
    let file = me.file(fd)?;
    match Behind::of(file.kind().get()) {
        Behind::Store => Ok(()),
        Behind::Pipe(_) | Behind::Fifo | Behind::Terminal | Behind::Tty | Behind::Master => {
            Err(Errno::EINVAL.into())
        }
        Behind::Event | Behind::Timer | Behind::Signals | Behind::Epoll | Behind::Elsewhere => {
            Err(Refusal::NotHere)
        }
    }
}
#[inline(always)]
fn ask(outside: &mut Outside, me: Caller) -> Result<u64, Refusal> {
    const NOTHING: u64 = 0;
    let head = head();
    if head.is_disk_gone().load() {
        return Err(Errno::EIO.into());
    }
    if !head.is_durable().get() {
        return Ok(NOTHING);
    }
    let is_saved = lock::with(outside, me.worker, |locked| {
        Ok::<bool, Refusal>(is_all_saved(locked.quiet()))
    })?;
    if is_saved {
        return Ok(NOTHING);
    }
    // One ticket too many does no harm, and the disk Worker looks for what there is to do whenever it is awake.
    let ticket = head.sync_want().without_lock().add_one();
    head.disk_state().without_lock().store(DiskState::Awake);
    head.disk_wake().without_lock().wake();
    Ok(ticket as u32 as u64)
}
/// A name that the last save could not write is in no list any more, and then only the error says so.
#[inline(always)]
fn is_all_saved(_: Quiet) -> bool {
    let head = head();
    head.sync_errno().is(0)
        && head.is_committing().is(false)
        && head.is_marked().get()
        && head.dirty_inodes().is(store::END)
        && head.dirty_entries().is(store::END)
        && head.dirty_pages().is(store::END)
}
#[inline(always)]
fn wait_for(outside: &mut Outside, me: Caller, ticket: i32) -> Result<u32, Stop> {
    if !is_done(ticket) {
        let seen = lock::with(outside, me.worker, |locked| {
            Ok::<_, Refusal>(wait_on(locked, me.slot, global::disk_wait()))
        })?;
        // It may have been done before it could see who waits, and then it wakes nobody.
        if !is_done(ticket) {
            return Err(Stop::NotYet(seen));
        }
    }
    outcome()?;
    Ok(0)
}
#[inline(always)]
fn is_done(ticket: i32) -> bool {
    let head = head();
    head.is_disk_gone().load() || head.sync_done().load().wrapping_sub(ticket) >= 0
}
#[inline(always)]
fn outcome() -> Result<(), Refusal> {
    let head = head();
    if head.is_disk_gone().load() {
        return Err(Errno::EIO.into());
    }
    match head.sync_errno().load() {
        0 => Ok(()),
        number => Err(Errno::from_number(number).unwrap_or(Errno::EIO).into()),
    }
}
