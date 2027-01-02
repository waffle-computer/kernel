//! Pages that stay in memory because somebody has asked the disk Worker for them and had no turn since. Without that they could be gone
//! before the thread runs, as often as it asks.
//!
//! For each thread it is the first page that it has asked for: with that it gets on. Only a write that needs both of its ends keeps all
//! that it has asked for. They are anybody's again with the next question of the thread, also one for a save, and when its call is over or
//! waits for the page of the browser, also because a handler begins, the program stops or the thread ends. When there is no room but for
//! them, a question of somebody else stays open, and whoever ends this wakes the disk Worker again. The save of a mapped file looks for room
//! again and again meanwhile. So no thread may keep pages while it waits for what somebody else has asked, or for a save, also when they
//! come only during that wait.
//!
//! What the disk Worker has answered to somebody who lists a directory stays by the same rules, see `answers`.
//!
//! A step of the page can end while its question is still open. What the disk brings then stays until the page asks for something else. So the
//! save doesn't rely on others alone: what finds no room for a while ends, and says that there is none.
use super::WORD;
use crate::calls::Caller;
use crate::inodes::is_kept;
use crate::needs::wake_disk;
use crate::pages::{small_step, word_of};
use crate::signals::rows_in_use;
use abi::layout::{FileType, LoadState, store};
use ground::bytes::Bytes;
use ground::ids::{InodeId, Owner, PageId, Slot};
use ground::lock::{Locked, Quiet};
use ground::tables::files::WaitSite;
use ground::tables::global;
use ground::tables::processes::Lives;
use ground::tables::store::{Load, Place, head};

/// What the disk brings for this call stays from now on. `site` says whether that is one page or all of them. The page doesn't need
/// this, and couldn't wait for the lock to take it back. A program that has been stopped just before may stay so for hours, and nobody
/// can wait for its turn. When it goes on, it asks once more if the page has left.
#[inline(always)]
pub fn keep_pages(locked: Locked, me: Caller, site: WaitSite) {
    if me.worker != Owner::PAGE && me.process.stopped().is(None) {
        locked.set(me.thread.wait_list(), site);
    }
}
/// The thread has had its turn, or gets none any more. What the disk has answered was for its last call alone.
#[inline(always)]
pub fn answer_over(slot: Slot) {
    // In this order. The disk Worker says that it waits, and then looks once more for what stays.
    if give_up_answer(slot) {
        wake_for_room();
    }
}
/// The pages that stay for this thread, before it waits for something else in the same call. When the disk could bring nothing, none
/// stay, and the page hears that from this answer when it makes its call again. So that one is left alone.
#[inline(always)]
pub fn pages_unneeded(slot: Slot) {
    if slot.load().errno().is(0) {
        answer_over(slot);
    }
}
/// The same for a thread whose wait ends, if it was for the disk. Its Worker may have been lost after it gave up its answer or asked for
/// something else, and before it woke the disk Worker. So this does it whatever the thread has now.
#[inline(always)]
pub fn pages_over(slot: Slot, site: WaitSite) {
    if site == WaitSite::of(global::disk_wait()) || site == WaitSite::PAGES_TOGETHER {
        give_up_answer(slot);
        wake_for_room();
    }
}
/// Whether there was one.
#[inline(always)]
fn give_up_answer(slot: Slot) -> bool {
    let state = slot.load().state().without_lock();
    state.replace(LoadState::Done, LoadState::None)
}
#[inline(always)]
fn wake_for_room() {
    if head().is_room_awaited().load() {
        wake_disk();
    }
}

/// All pages that stay while the lock is taken, as a bit for each page in memory.
#[derive(Clone, Copy)]
pub struct PagesKept {
    are_some: bool,
    bits: &'static Bytes,
}
impl PagesKept {
    /// `bits` has room for all pages, and nobody else uses it as long.
    #[inline(always)]
    pub fn now(quiet: Quiet, bits: &'static Bytes) -> PagesKept {
        let mut are_some = false;
        for slot in rows_in_use(quiet) {
            let count = kept_for(slot);
            if count == 0 {
                continue;
            }
            if !are_some {
                (0..=head().page_high().get() / u32::BITS)
                    .for_each(|at| bits.put_word(at * WORD, 0));
            }
            are_some = true;
            mark(bits, slot.load(), count);
        }
        PagesKept { are_some, bits }
    }
    #[inline(always)]
    pub fn has(self, page: PageId) -> bool {
        let (at, bit) = bit_of(page);
        self.are_some && self.bits.word(at) & bit != 0
    }
}
/// Those of the `count` pages from the first one of this question on that are in memory.
#[inline(never)]
fn mark(bits: &Bytes, row: &Load, count: u32) {
    // By now the row of the file can have anything, also a directory.
    let Some(file) = row.inode().get().map(InodeId::row) else {
        return;
    };
    if !file.mode().get().is(FileType::File) {
        return;
    }
    let first = row.first().get();
    for index in first..first.saturating_add(count) {
        if let Some(Place::In(page)) = word_of(file, index).map(|word| word.get()) {
            let (at, bit) = bit_of(page);
            bits.put_word(at, bits.word(at) | bit);
        }
    }
}
#[inline(always)]
fn bit_of(page: PageId) -> (u32, u32) {
    let number = page.number();
    (number / u32::BITS * WORD, 1 << (number % u32::BITS))
}
/// How many pages stay for this thread from the first one on that it has asked for. 0 when the disk Worker has brought nothing for its
/// call, or that is over.
#[inline(always)]
fn kept_for(slot: Slot) -> u32 {
    let load = slot.load();
    if load.state().load() != Some(LoadState::Done) || !load.errno().is(0) {
        return 0;
    }
    let count = load.count().get().max(1);
    let site = slot.row().wait_list().get();
    if site == WaitSite::of(global::disk_wait()) {
        return 1;
    }
    let is_of_the_page = || matches!(slot.row().worker().get(), Lives::Elsewhere(_));
    if site == WaitSite::PAGES_TOGETHER || is_of_the_page() && is_short(load.inode().get(), count) {
        return count;
    }
    u32::from(is_of_the_page())
}
/// Whether this thread has asked for what comes next in a directory, and hasn't read the answer yet.
#[inline(always)]
pub fn is_answer_awaited(slot: Slot) -> bool {
    slot.load().first().is(store::LOAD_LIST as u32) && kept_for(slot) != 0
}
/// The page makes its calls again and again, and doesn't say here for what. For a write it may need all of these together.
#[inline(always)]
fn is_short(inode: Option<InodeId>, count: u32) -> bool {
    count <= small_step() && inode.is_some_and(|inode| !is_kept(inode.row().volume().get()))
}
