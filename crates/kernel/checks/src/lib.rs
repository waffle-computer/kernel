//! For tests only: a second module on the tables that the kernel's module works on, made of the same ground. A late part of the
//! kernel, such as `/proc`, can be a module like this one.
#![no_std]

use abi::layout::{Errno, FileType, ProcessState, caller};
use abi::{Answer, Refusal, Reply};
use ground::edit::{Edit, Names, edit};
use ground::ids::{HandleId, InodeId, Node, Owner, Slot};
use ground::lock::{self, Locked, Outside};
use ground::say;
use ground::tables::area::Area;
use ground::tables::global;
use ground::tables::store::{Mode, head};
use ground::text::Text;
use ground::word::{Named, Own, Word};

/// What the lock leaves to the module around it. No call here takes files from messages, so there is never one to close.
#[unsafe(no_mangle)]
fn finish_dropped(_: Locked) {
    ground::trap()
}
/// This module closes no file, so whoever stops in one of its calls has left none half closed.
#[unsafe(no_mangle)]
fn finish_interrupted(_: Locked, _: Owner) {}

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

/// The start of a call that takes the lock.
#[inline(always)]
#[expect(clippy::disallowed_methods, reason = "this is the start of the call")]
fn begin(worker: u32) -> (Owner, Outside) {
    (Owner::at(worker), Outside::at_the_start())
}
/// Repairs what the Worker `gone` left half done, and gives its lock back. Answers how many words were put back, or a number that
/// is no count when the lock is somebody else's.
///
/// # Safety
///
/// The caller must ensure that the Worker `gone` has stopped for good. A test ends it first, as a page does.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn take_over(worker: u32, gone: u32) -> i32 {
    const NOT_THEIRS: i32 = i32::MIN;
    let (worker, mut outside) = begin(worker);
    // SAFETY: by the contract of this function `gone` has stopped. `worker` is at the start of its call, so without the lock.
    unsafe { lock::take_over(&mut outside, worker, Owner::at(gone)) }.unwrap_or(NOT_THEIRS)
}
/// Changes a word that nothing else uses and stops before it is finished, with the lock taken: what a Worker leaves that is ended
/// there.
#[unsafe(no_mangle)]
pub extern "C" fn stop_half_way(worker: u32, value: i32) -> Answer {
    let (worker, mut outside) = begin(worker);
    // `move`, because the compiler doesn't inline what never comes back, and would pass `value` over a stack.
    lock::with(&mut outside, worker, move |locked| -> Result<(), Refusal> {
        locked.set(global::demand(), value);
        ground::trap()
    })
    .into()
}
/// Two words that only change together.
#[repr(C)]
pub struct Pair {
    first: Word<i32>,
    second: Word<i32>,
}
/// What the last change of one Worker has found there, and how many of its changes have got so far.
#[repr(C)]
pub struct Seen {
    first: Own<i32>,
    second: Own<i32>,
    times: Own<i32>,
}
/// Adds one to both words. The first one says something else in between, so it is written down twice, and only what it said before
/// that may come back.
#[inline(always)]
fn add_one_to_both(locked: Locked, pair: &Pair, first: i32, second: i32) {
    locked.set(&pair.first, first.wrapping_sub(1));
    locked.set(&pair.first, first.wrapping_add(1));
    locked.set(&pair.second, second.wrapping_add(1));
}
/// The same change as [`change_pair`], and then it is refused, so nothing may be left of it.
///
/// # Safety
///
/// The caller must ensure that a `Pair` begins at this address in the tables, and that nothing else uses its words.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn refuse_pair(worker: u32, pair: u32) -> Answer {
    let (worker, mut outside) = begin(worker);
    // SAFETY: by the contract of this function it is there, and any bits are a value of its words.
    let pair = unsafe { &*(pair as *const Pair) };
    lock::with(&mut outside, worker, move |locked| -> Result<(), Refusal> {
        add_one_to_both(locked, pair, pair.first.get(), pair.second.get());
        Err(Errno::EINVAL.into())
    })
    .into()
}
/// Adds one to both words of a pair, as one change. A simulator ends its caller at any step, or lets others go on there.
///
/// # Safety
///
/// The caller must ensure that a `Pair` and a `Seen` of its own begin at these addresses in the tables, and that nothing else uses
/// these words.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn change_pair(worker: u32, pair: u32, seen: u32) -> Answer {
    let (worker, mut outside) = begin(worker);
    // SAFETY: by the contract of this function both are there, and any bits are a value of their words.
    let (pair, seen) = unsafe { (&*(pair as *const Pair), &*(seen as *const Seen)) };
    lock::with(&mut outside, worker, move |locked| -> Result<(), Refusal> {
        let (first, second) = begins(pair, seen);
        add_one_to_both(locked, pair, first, second);
        Ok(())
    })
    .into()
}
/// Notes what a change finds, and that there is one more.
#[inline(always)]
fn begins(pair: &Pair, seen: &Seen) -> (i32, i32) {
    let (first, second) = (pair.first.get(), pair.second.get());
    seen.first.put(first);
    seen.second.put(second);
    seen.times.put(seen.times.get().wrapping_add(1));
    (first, second)
}
/// Names that come, as the disk Worker brings them: readers without the lock see an odd number meanwhile. It changes no word of the
/// pair, and notes what it finds there as [`change_pair`] does.
///
/// # Safety
///
/// As for [`change_pair`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn change_names(worker: u32, pair: u32, seen: u32) -> Answer {
    let (worker, mut outside) = begin(worker);
    // SAFETY: by the contract of this function both are there, and any bits are a value of their words.
    let (pair, seen) = unsafe { (&*(pair as *const Pair), &*(seen as *const Seen)) };
    edit(&mut outside, worker, move |edit| {
        begins(pair, seen);
        edit.open_names(Names::Come, InodeId::ROOT, InodeId::ROOT);
        Ok::<(), Refusal>(())
    })
    .into()
}
/// The same change as [`change_pair`], and in it the Worker closes two files that it has open for itself. 0 stands for none. A file
/// that has no name is left to be freed after it.
///
/// # Safety
///
/// As for [`change_pair`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn change_pair_and_close(
    worker: u32,
    pair: u32,
    seen: u32,
    one: i32,
    other: i32,
) -> Answer {
    let (worker, mut outside) = begin(worker);
    // SAFETY: by the contract of this function both are there, and any bits are a value of their words.
    let (pair, seen) = unsafe { (&*(pair as *const Pair), &*(seen as *const Seen)) };
    lock::with(&mut outside, worker, move |locked| -> Result<(), Refusal> {
        let (first, second) = begins(pair, seen);
        close(locked, HandleId::from_word(one));
        add_one_to_both(locked, pair, first, second);
        close(locked, HandleId::from_word(other));
        Ok(())
    })
    .into()
}
/// As the kernel does it for a program that a Worker has started. But nobody who watches the file hears of it, and a file is only
/// freed when it was unlinked, not when its names have left memory.
fn close(me: Locked, handle: Option<HandleId>) {
    let Some(handle) = handle else { return };
    let row = handle.row();
    if let Some(Node::Stored(inode)) = row.node().get() {
        let file = inode.row();
        me.add(file.opens(), -1);
        if file.opens().is(0) && file.links().is(0) {
            me.set(file.next_dying(), head().dying().get());
            me.set(head().dying(), Some(inode));
        }
    }
    me.set(row.node(), None);
    me.set(row.next(), head().handle_free().get());
    me.set(head().handle_free(), Some(handle));
}
/// Begins the change of [`change_pair`] and stops in the middle of it, with the lock, as a call that breaks down.
///
/// # Safety
///
/// As for [`change_pair`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn break_pair(worker: u32, pair: u32, seen: u32) -> Answer {
    let (worker, mut outside) = begin(worker);
    // SAFETY: by the contract of this function both are there, and any bits are a value of their words.
    let (pair, seen) = unsafe { (&*(pair as *const Pair), &*(seen as *const Seen)) };
    // `move` for the same reason as in [`stop_half_way`].
    lock::with(&mut outside, worker, move |locked| -> Result<(), Refusal> {
        let (first, _) = begins(pair, seen);
        locked.set(&pair.first, first.wrapping_add(1));
        ground::trap()
    })
    .into()
}
/// Copies words of the tables to where this Worker looks for them, all in one moment: nobody changes them meanwhile.
///
/// # Safety
///
/// The caller must ensure that so many words begin at `from` and at `into` in the tables, and that only this Worker uses those at
/// `into`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn copy_words(worker: u32, from: u32, into: u32, words: u32) -> Answer {
    let (worker, mut outside) = begin(worker);
    let (from, into) = (from as *const Word<i32>, into as *const Own<i32>);
    lock::with(&mut outside, worker, move |_| -> Result<(), Refusal> {
        for index in 0..words as usize {
            // SAFETY: by the contract of this function both are there, and any bits are a value of these words.
            let (from, into) = unsafe { (&*from.add(index), &*into.add(index)) };
            into.put(from.get());
        }
        Ok(())
    })
    .into()
}
/// How [`two_steps`] ends its second step. The test has the same numbers.
mod ending {
    pub const WHOLE: u32 = 0;
    pub const REFUSED: u32 = 1;
}
/// Gives the uppermost directory the rights `first`, and in a second step of the same change `second`. That step is done, refused,
/// or the Worker ends in it with the lock.
#[unsafe(no_mangle)]
pub extern "C" fn two_steps(worker: u32, first: u32, second: u32, how: u32) -> Answer {
    let (worker, mut outside) = begin(worker);
    edit(&mut outside, worker, move |edit| {
        change_root(edit, first);
        edit.savepoint();
        change_root(edit, second);
        match how {
            ending::WHOLE => Ok(()),
            ending::REFUSED => Err(Refusal::Errno(Errno::EXDEV)),
            _ => ground::trap(),
        }
    })
    .into()
}
/// The mistake that [`Edit::savepoint`] is there for: a function for any change calls the savepoint that knows nothing of readers.
#[unsafe(no_mangle)]
pub extern "C" fn step_while_open(worker: u32, first: u32) -> Answer {
    let (worker, mut outside) = begin(worker);
    edit(&mut outside, worker, move |edit| {
        change_root(edit, first);
        end_step(*edit);
        Err::<(), Refusal>(Errno::EXDEV.into())
    })
    .into()
}
#[inline(always)]
fn end_step(locked: Locked) {
    locked.savepoint();
}
#[inline(always)]
fn change_root(edit: Edit, permissions: u32) {
    edit.open_names(Names::Move, InodeId::ROOT, InodeId::ROOT);
    edit.set(
        InodeId::ROOT.row().mode(),
        Mode::new(FileType::Dir, permissions),
    );
    edit.is_for_disk();
}
/// Every process as a line on the stage, all from one moment. Answers how many bytes.
#[unsafe(no_mangle)]
pub extern "C" fn processes(caller: u32) -> Reply {
    let (worker, mut outside) = begin(caller >> caller::SLOT_BITS);
    lock::with(&mut outside, worker, |locked| {
        let text = Text::begin(worker);
        write_all(locked, text);
        Ok::<u32, Refusal>(text.bytes())
    })
    .into()
}
/// As the one in `core/src/calls.rs`, for the answer of `processes`.
#[unsafe(no_mangle)]
pub extern "C" fn keep_more(more: u32) {
    Area::own().more().put(more);
}
/// A text whose two parts say that they are longer than any can be. Answers how long all of it is.
#[unsafe(no_mangle)]
pub extern "C" fn endless_text(worker: u32, first: u32, second: u32) -> u32 {
    let text = Text::begin(Owner::at(worker));
    text.part(u64::MAX, first);
    text.part(u64::MAX, second);
    text.bytes()
}
fn write_all(_: Locked, text: Text) {
    for slot in Slot::first(Slot::MOST) {
        let row = slot.row();
        if row.state().is(ProcessState::Free) {
            continue;
        }
        say!(text, "process ");
        text.number(row.pid().get().0 as u64);
        if let Some(parent) = row.parent().get() {
            say!(text, " of the parent in row ");
            text.number(parent.index() as u64);
        }
        text.byte(b'\n');
    }
}
