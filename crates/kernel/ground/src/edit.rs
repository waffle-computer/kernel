//! A change of files. Whoever reads names and inodes takes no lock, so a change opens what it is about to touch, and readers of that wait
//! until it is over. The disk Worker hears of it when there is something to save.
//!
//! Each word is written down before it changes, as with [`crate::lock::with`]. So a call goes from table to table and refuses
//! where it finds no room, and all of it is taken back then.
//!
//! What the end has to do is noted in the Worker's area. So the closure gets one register, and functions may pass it on.
use crate::abi::{Refusal, Small};
use crate::ids::{InodeId, Owner};
use crate::layout::DiskState;
use crate::lock::{Ending, Held, Locked, Outside};
use crate::rows::Cut;
use crate::tables::area::{Area, MOST_OPENED};
use crate::tables::store::{head, page_count};
use crate::word::Word;
use core::ops::Deref;

/// What a change does to names. Whoever has followed a path looks at two numbers to see whether it still leads there.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Names {
    /// There are new ones, so a path that led nowhere may lead somewhere.
    Come,
    /// One goes away or moves, so a path that led somewhere may not do so any more.
    Move,
    /// They stay, but other users may search a directory now, so a path may lead somewhere else for them.
    Stay,
}
/// The bits of `Area::at_end`.
mod at_end {
    /// The disk Worker has something to save.
    pub const TO_SAVE: u32 = 1;
    /// It has to make room.
    pub const ROOM: u32 = 2;
    /// Readers of names wait, and those who remember where a path led.
    pub const NAMES: u32 = 4;
    pub const MOVED: u32 = 8;
}

/// Proof that this Worker may change files.
#[derive(Clone, Copy)]
pub struct Edit<'held>(Locked<'held>);
impl<'held> Deref for Edit<'held> {
    type Target = Locked<'held>;
    #[inline(always)]
    fn deref(&self) -> &Locked<'held> {
        &self.0
    }
}
/// Does `work` with the lock, and then lets the readers in again. All as in [`crate::lock::with`].
#[inline(always)]
pub fn edit<T, E: Ending>(
    outside: &mut Outside,
    worker: Owner,
    work: impl FnOnce(Edit<'_>) -> Result<T, E>,
) -> Result<T, E> {
    let Some(held) = Held::take_rarely(outside, worker) else {
        return Err(Refusal::Busy.into());
    };
    let edit = Edit(held.changes());
    edit.begin();
    let result = work(edit);
    held.end_edit(matches!(result, Err(ending) if ending.takes_back()));
    result
}
/// The end of a change, see [`edit`].
#[inline(always)]
pub(crate) fn end(held: Held, takes_back: bool) {
    let edit = Edit(held.changes());
    if !takes_back {
        edit.end();
        held.release();
    } else if edit.has_readers() {
        held.give_up_with_readers();
    } else {
        held.give_up();
    }
}
/// [`edit`] with all of it in the caller, for a call that is hot.
#[inline(always)]
pub fn edit_hot<T, E: Ending>(
    outside: &mut Outside,
    worker: Owner,
    work: impl FnOnce(Edit<'_>) -> Result<T, E>,
) -> Result<T, E> {
    let Some(held) = Held::take(outside, worker) else {
        return Err(Refusal::Busy.into());
    };
    let edit = Edit(held.changes());
    edit.begin();
    let result = work(edit);
    match result {
        Err(ending) if ending.takes_back() && edit.has_readers() => held.give_up_with_readers(),
        Err(ending) if ending.takes_back() => held.give_up(),
        _ => {
            edit.end();
            held.release();
        }
    }
    result
}
/// Whether a call has to be made again.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Part {
    More,
    Last,
}
impl Small for Part {
    #[inline(always)]
    fn small(self) -> u32 {
        (self == Part::More) as u32
    }
}
/// As [`edit`], for one of the calls that make a change in parts, each of which leaves the tables whole. When this one `keeps` the
/// lock, it stays with this Worker until the last part is done. JavaScript runs between two calls then, so nobody but the disk Worker
/// uses this. What it does there is short, and if it fails, `abandon` gives the lock back.
#[inline(always)]
pub fn edit_part(
    outside: &mut Outside,
    worker: Owner,
    keeps: bool,
    work: impl FnOnce(Edit<'_>) -> Part,
) -> Result<Part, Refusal> {
    let held = if keeps {
        Held::take_kept(outside, worker)
    } else {
        Held::take_rarely(outside, worker)
    };
    let held = held.ok_or(Refusal::Busy)?;
    let edit = Edit(held.changes());
    edit.begin();
    let part = work(edit);
    if keeps && part == Part::More {
        edit.savepoint();
        held.keep();
    } else {
        held.end_edit(false);
    }
    Ok(part)
}
impl Edit<'_> {
    /// Nobody waits yet, and nothing is noted for the end.
    #[inline(always)]
    fn begin(self) {
        let area = self.area();
        area.opened_count().put(0);
        area.at_end().put(0);
    }
    /// The files are whole here, so what came before need not be undone. The lock stays taken.
    ///
    /// This is not the one of [`Locked`], which knows nothing of readers: it would forget which files are open, and if the change
    /// were refused or cut short after that, their readers would wait for good. Here they are let in first. So a file that
    /// changes once more has to be opened once more.
    #[inline(always)]
    pub fn savepoint(self) {
        self.end();
        self.begin();
    }
    #[inline(always)]
    fn area(self) -> &'static Area {
        self.worker().area()
    }
    #[inline(always)]
    fn at_the_end(self, what: u32) {
        let at_end = self.area().at_end();
        at_end.put(at_end.get() | what);
    }
    /// The disk Worker has something to save.
    #[inline(always)]
    pub fn is_for_disk(self) {
        self.at_the_end(at_end::TO_SAVE);
    }
    /// The disk Worker has to make room, or to look at places that files in memory don't need any more.
    #[inline(always)]
    pub fn is_for_room(self) {
        self.at_the_end(at_end::ROOM);
    }
    /// Whether anybody waits for the end.
    #[inline(always)]
    fn has_readers(self) -> bool {
        const OF_NAMES: u32 = at_end::NAMES | at_end::MOVED;
        !self.area().opened_count().is(0) || self.area().at_end().get() & OF_NAMES != 0
    }
    /// Lets readers of this inode wait from here on. More than once does no harm.
    #[inline(always)]
    pub fn open(self, inode: InodeId) {
        let seq = inode.row().seq();
        if !is_even(seq) {
            return;
        }
        let mut notes = self.notes();
        notes.note_hot(seq);
        notes.mark();
        self.remember(inode);
        bump(seq);
        settle(seq);
    }
    /// Whoever sees without the lock what this change stores from here on also sees what this word says, and what was stored before it.
    /// Only for a word that nobody changes without the lock.
    #[inline(always)]
    pub fn settle(self, word: &Word<i32>) {
        settle(word);
    }
    /// The same for names, and for two inodes, which may be one.
    #[inline(never)]
    pub fn open_names(self, names: Names, one: InodeId, two: InodeId) {
        let (words, seq, other) = (head(), one.row().seq(), two.row().seq());
        let opens_moved = names != Names::Come && is_even(words.moved());
        let opens_names = names != Names::Stay && is_even(words.names());
        let opens_one = is_even(seq);
        let opens_two = two != one && is_even(other);
        let mut notes = self.notes();
        if opens_moved {
            notes.note(words.moved());
        }
        if opens_names {
            notes.note(words.names());
        }
        if opens_one {
            notes.note(seq);
        }
        if opens_two {
            notes.note(other);
        }
        notes.mark();
        if opens_moved {
            bump(words.moved());
            self.at_the_end(at_end::MOVED);
        }
        if opens_names {
            bump(words.names());
            self.at_the_end(at_end::NAMES);
        }
        if opens_one {
            bump(seq);
            self.remember(one);
        }
        if opens_two {
            bump(other);
            self.remember(two);
        }
        settle(seq);
    }
    #[inline(always)]
    fn remember(self, inode: InodeId) {
        let count = self.area().opened_count();
        let place = count.get();
        if place >= MOST_OPENED {
            crate::trap();
        }
        self.area().opened().at(place).put(Some(inode));
        count.put(place + 1);
    }
    /// The change is done.
    #[inline(always)]
    fn end(self) {
        let what = self.area().at_end().get();
        if what & at_end::TO_SAVE != 0 {
            count_change();
        }
        if self.has_readers() {
            self.let_readers_in(what);
        }
        self.0.savepoint();
        if what & at_end::TO_SAVE != 0 {
            tell_disk();
        }
        if what & at_end::ROOM != 0 {
            ask_for_room();
        }
    }
    #[inline(always)]
    fn let_readers_in(self, what: u32) {
        // The mark comes before the first reader can see the change: whoever finds it from here on finishes it.
        self.notes().mark_done();
        let area = self.area();
        for place in 0..area.opened_count().get().min(MOST_OPENED) {
            if let Some(inode) = area.opened().at(place).get() {
                bump(inode.row().seq());
            }
        }
        if what & at_end::MOVED != 0 {
            bump(head().moved());
        }
        if what & at_end::NAMES != 0 {
            bump(head().names());
        }
    }
}
impl Locked<'_> {
    /// The same as [`Edit::is_for_disk`] for a change that no reader waits for, after it has marked what is to be saved. The disk
    /// Worker may wake before the change is over. Then it waits for the lock.
    #[inline(always)]
    pub fn tell_disk(self) {
        count_change();
        tell_disk();
    }
}
#[inline(always)]
fn is_even(word: &Word<i32>) -> bool {
    word.get() & 1 == 0
}
#[inline(always)]
fn bump(word: &Word<i32>) {
    word.put(word.get().wrapping_add(1));
}
/// Nothing that is stored after this is seen before the word is. On ARM a plain store may move above an atomic one, but not above the
/// atomic load behind it.
#[inline(always)]
fn settle(word: &Word<i32>) {
    word.store(word.get());
    word.load();
}
/// While the change can still be undone: one too many does no harm, and one that was not counted would.
#[inline(always)]
fn count_change() {
    bump(head().changes());
}
/// The disk Worker saves changes. Wake it if it sleeps, or if it waits for a quiet moment and too much has piled up.
#[inline(never)]
pub(crate) fn tell_disk() {
    let state = head().disk_state().load();
    let is_asleep = match state {
        Some(DiskState::Idle) => true,
        Some(DiskState::Gathering) => head().dirty_page_count().get() > page_count() / 4,
        Some(DiskState::Awake) | None => false,
    };
    if is_asleep {
        wake_disk(state);
    }
}
/// Wakes it for anything that it does without having something to save.
#[inline(never)]
fn ask_for_room() {
    wake_disk(head().disk_state().load());
}
/// Only the first one that finds it asleep.
#[inline(always)]
fn wake_disk(state: Option<DiskState>) {
    if let Some(state @ (DiskState::Idle | DiskState::Gathering)) = state
        && head().disk_state().exchange(state, DiskState::Awake)
    {
        head().disk_wake().wake();
    }
}
