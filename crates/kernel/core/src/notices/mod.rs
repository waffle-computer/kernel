//! Watching files, as `inotify` does. Whoever changes a file tells those who watch it, in the same change and with the lock taken.
//! So an event is there exactly when the change is, in the same order, whoever is ended in between. A reader that is too slow
//! loses events, and hears of that after all that came before.
//!
//! This file knows who watches what. What is told of a change is in `telling`, and how it is kept until somebody reads it in
//! `records`. The page watches files with the same calls and rows, but news wake it in another way.
mod calls;
mod last_names;
mod opened;
mod records;
mod telling;
pub use last_names::keep_last_name;
pub use opened::{is_told_of_end, tell_closing, tell_found, tell_opened};
pub use records::{can_read, read};
pub use telling::{By, tell, tell_gone, tell_open};

use crate::path::Who;
use crate::pipes::{allocate, free_block};
use abi::layout::{Errno, FileType, InotifyState, may, watch_bit};
use abi::{Refusal, Small};
use ground::Cut;
use ground::free::Fresh;
use ground::ids::{BlockId, FileWatchId, InodeId, InotifyId};
use ground::lock::Locked;
use ground::tables::files::BlockOwner;
use ground::tables::notices::{BLOCK_ROWS, FileWatch, Heard, watches_near, watching};
use ground::tables::store::head;
use ground::word::{OrZero, Word};
use records::note;

/// What a program calls a watch.
#[derive(Clone, Copy)]
pub struct WatchNumber(i32);
impl Small for WatchNumber {
    #[inline(always)]
    fn small(self) -> u32 {
        self.0 as u32
    }
}

/// A new one for a descriptor.
#[inline(always)]
pub fn make(me: Locked) -> Result<InotifyId, Errno> {
    let free = InotifyId::first(InotifyId::MOST).find_map(|one| Fresh::of(me.quiet(), one));
    let new = free.ok_or(Errno::EMFILE)?;
    new.clear(me.quiet());
    me.set(new.id().row().state(), InotifyState::Descriptor);
    Ok(new.id())
}
/// Before it closes it watches nothing any more. Each watch goes in steps of its own.
#[inline(never)]
pub fn empty(me: Locked, inotify: InotifyId) {
    let row = inotify.row();
    while let Some(watch) = row.watches().get() {
        if let Some(inode) = watch.row().inode().get() {
            leave_files_near(me, inotify, inode);
        }
        me.set(row.watches(), watch.row().next().get());
        free_row(me, watch);
        if row.watches().is(None) && !head().watched().is(0) {
            sum_up(me);
        }
        me.savepoint();
    }
}
/// Nobody has it open any more.
#[inline(never)]
pub fn close(me: Locked, inotify: InotifyId) {
    records::free_all(me, inotify.row());
    me.set(inotify.row().state(), InotifyState::Free);
}

// Watches

/// Watches a file that the program has found, or changes what it hears of it.
#[inline(always)]
fn add(
    me: Locked,
    who: Who,
    inotify: InotifyId,
    inode: InodeId,
    mask: i32,
) -> Result<WatchNumber, Refusal> {
    let mode = inode.row().mode().get();
    if mask & watch_bit::ONLYDIR != 0 && !mode.is(FileType::Dir) {
        return Err(Errno::ENOTDIR.into());
    }
    if !who.may(inode.row(), mode, may::READ) {
        return Err(Errno::EACCES.into());
    }
    let asked = Heard::from_program(mask);
    if let Some(known) = find(inotify, inode) {
        if mask & watch_bit::MASK_CREATE != 0 {
            return Err(Errno::EEXIST.into());
        }
        let row = known.row();
        let heard = if mask & watch_bit::MASK_ADD != 0 {
            asked.and(row.mask().get())
        } else {
            asked
        };
        me.set(row.mask(), heard);
        hear_too(me, asked);
        return Ok(WatchNumber(row.number().get()));
    }
    // TypeScript can make room by taking names out of memory.
    let watch = free_watch(me).ok_or(Refusal::NotHere)?;
    let row = watch.row();
    let owner = inotify.row();
    let number = owner.number().get() + 1;
    let first_here = watches_near(inode);
    me.set(row.owner(), Some(inotify));
    me.set(row.number(), number);
    me.set(row.inode(), Some(inode));
    me.set(row.mask(), asked);
    me.set(row.next_here(), first_here.get());
    me.set(row.next(), owner.watches().get());
    me.set(first_here, Some(watch));
    keep_row(me, inode, true);
    me.set(owner.watches(), Some(watch));
    me.set(owner.number(), number);
    me.add(watching().count(), 1);
    hear_too(me, asked);
    Ok(WatchNumber(number))
}
#[inline(always)]
fn remove(me: Locked, inotify: InotifyId, number: i32) -> Result<(), Errno> {
    let mut next = inotify.row().watches().get();
    while let Some(watch) = next {
        let row = watch.row();
        if row.number().is(number) {
            drop_watch(me, watch);
            return Ok(());
        }
        next = row.next().get();
    }
    Err(Errno::EINVAL)
}
/// The watch of this one on a file.
#[inline(always)]
fn find(inotify: InotifyId, inode: InodeId) -> Option<FileWatchId> {
    let mut next = watches_on(inode);
    while let Some(watch) = next {
        if watch.row().owner().is(Some(inotify)) {
            break;
        }
        next = after(watch, inode);
    }
    next
}

/// The first watch on a file. All that follow are found with [`after`].
#[inline(always)]
fn watches_on(inode: InodeId) -> Option<FileWatchId> {
    follow(watches_near(inode).get(), inode)
}
#[inline(always)]
fn after(watch: FileWatchId, inode: InodeId) -> Option<FileWatchId> {
    follow(watch.row().next_here().get(), inode)
}
/// The first one on this file from there on. Other files are on the same list.
#[inline(always)]
fn follow(mut next: Option<FileWatchId>, inode: InodeId) -> Option<FileWatchId> {
    while let Some(watch) = next {
        let row = watch.row();
        if row.inode().is(Some(inode)) {
            break;
        }
        next = row.next_here().get();
    }
    next
}

/// Its owner is told that it is gone.
#[inline(never)]
fn drop_watch(me: Locked, watch: FileWatchId) {
    note(me, watch, watch_bit::IGNORED, 0, None);
    if let Some(owner) = watch.row().owner().get() {
        let first = owner.row().watches();
        take_out(me, first, watch, FileWatch::next);
    }
    leave_file(me, watch);
    free_row(me, watch);
}
/// Takes it from the list of its file. The row of a file that nobody watches may leave memory again.
#[inline(always)]
fn leave_file(me: Locked, watch: FileWatchId) {
    let Some(inode) = watch.row().inode().get() else {
        return;
    };
    take_out(me, watches_near(inode), watch, FileWatch::next_here);
    if watches_on(inode).is_none() {
        keep_row(me, inode, false);
    }
}
/// Takes all watches of this one from a list at once, because there can be thousands on it, and each would have to be looked for.
#[inline(always)]
fn leave_files_near(me: Locked, inotify: InotifyId, inode: InodeId) {
    let mut link = watches_near(inode);
    while let Some(watch) = link.get() {
        let row = watch.row();
        let Some(inode) = row.inode().get().filter(|_| row.owner().is(Some(inotify))) else {
            link = row.next_here();
            continue;
        };
        me.set(link, row.next_here().get());
        me.set(row.inode(), None);
        if watches_on(inode).is_none() {
            keep_row(me, inode, false);
        }
        me.savepoint();
    }
}
type Link = Word<OrZero<FileWatchId>>;
/// Takes a watch from a list. `next` is the word that leads to the one after it there.
#[inline(always)]
fn take_out(
    me: Locked,
    first: &'static Link,
    watch: FileWatchId,
    next: impl Fn(&'static FileWatch) -> &'static Link,
) {
    let mut link = first;
    while let Some(other) = link.get() {
        if other == watch {
            me.set(link, next(watch.row()).get());
            return;
        }
        link = next(other.row());
    }
}
#[inline(always)]
fn keep_row(me: Locked, inode: InodeId, stays: bool) {
    let (word, bit) = inode.stays();
    let others = word.get() & !bit;
    me.set(word, if stays { others | bit } else { others });
}

// Rows, and the blocks that they and the records are in

/// The last ones are for the page.
fn new_block(me: Locked, owner: BlockOwner) -> Option<BlockId> {
    allocate(me, owner, 1, false)
}
fn free_watch(me: Locked) -> Option<FileWatchId> {
    let all = watching();
    if let Some(free) = all.free().get() {
        me.set(all.free(), free.row().next().get());
        return Some(free);
    }
    let high = all.high().get();
    if high >= FileWatchId::MOST {
        return None;
    }
    let watch = FileWatchId::at(high);
    if let Some(block) = watch.begins_block() {
        let new = new_block(me, BlockOwner::FILE_WATCHES)?;
        me.set(block, Some(new));
    }
    me.set(all.high(), high + 1);
    Some(watch)
}
fn free_row(me: Locked, watch: FileWatchId) {
    let all = watching();
    let row = watch.row();
    me.set(row.owner(), None);
    me.set(row.next(), all.free().get());
    me.set(all.free(), Some(watch));
    me.add(all.count(), -1);
    if !all.count().is(0) {
        return;
    }
    // Nobody watches any more, so none of this has to stay.
    hear(me, 0);
    for part in 0..all.high().get().div_ceil(BLOCK_ROWS) {
        if let Some(block) = all.blocks().at(part).get() {
            free_block(me, block);
        }
    }
    if let Some(block) = all.names().get() {
        free_block(me, block);
        me.set(all.names(), None);
    }
    me.set(all.free(), None);
    me.set(all.high(), 0);
}

// What somebody wants to hear

/// Whether somebody may want to hear of this. Nobody has to look for watches when not. `change` is of the bits in `layout::told`.
#[inline(always)]
pub fn is_heard(change: i32) -> bool {
    head().watched().get() & change != 0
}
#[inline(always)]
fn hear(me: Locked, changes: i32) {
    if !head().watched().is(changes) {
        me.set(head().watched(), changes);
    }
}
#[inline(always)]
fn hear_too(me: Locked, heard: Heard) {
    hear(me, head().watched().get() | heard.wanted());
}
/// Only what those want who are left. Until this has run, something may be told that nobody hears, which only takes time.
fn sum_up(me: Locked) {
    let mut changes = 0;
    for watch in FileWatchId::first(watching().high().get()) {
        let row = watch.row();
        if !row.owner().is(None) {
            changes |= row.mask().get().wanted();
        }
    }
    hear(me, changes);
}
