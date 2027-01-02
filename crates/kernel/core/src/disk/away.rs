//! A directory can have more names than there are rows. Then only some of them are in memory, and a table says which others there are:
//! of each name that is only on the disk its hash and its cookie. So whoever finds no name in memory knows whether there is one, and
//! nobody asks the disk for a name that doesn't exist.
//!
//! The table is in pages of the cache, and one more page has their numbers. Only the disk Worker changes it, so it may read it without
//! the lock. Everybody else reads it under the lock. The disk Worker fills a new one without the lock too, in pages that no directory
//! has yet, and then puts it in the place of the one before in one change. That is how a table grows, and how it gets rid of the places
//! that were given up.
//!
//! The pages belong to the directory. Whoever frees its row ends its table first.
use super::answers::{kept_missing, table_gone, table_there};
use super::cache::{inode_at, is_still};
use super::{Done, WORD, begin};
use abi::layout::{Absent, Errno, FileType, Leaving, map_page, store};
use abi::{Answer, Refusal};
use ground::Cut;
use ground::edit::{Edit, Names, edit};
use ground::held_pages::{HeldPage, Unused, first_for_table, hold_for_table, hold_none_for_table};
use ground::ids::{InodeId, PageId};
use ground::lock::{self, Locked, Quiet};
use ground::tables::store::{PAGE_WORDS, Place, spread};
use ground::word::{Named, Word};

/// So many places are in one page. A table uses at most three quarters of them, so that each search finds an end.
const PLACES: u32 = store::AWAY_PLACES as u32;
const PAGES: u32 = store::AWAY_PAGES as u32;
const FIRST_PAGE: u32 = store::AWAY_FIRST_PAGE as u32;
const MOST_PAGES: u32 = store::AWAY_MOST_PAGES as u32;
const _: () = assert!(PLACES.is_power_of_two() && FIRST_PAGE + MOST_PAGES <= PAGE_WORDS);

/// Data pages in the largest table that can be replaced in this cache.
/// Page zero and the listing answers stay reserved. Each copy, including
/// its index page, has to fit in half of what remains.
#[unsafe(no_mangle)]
pub extern "C" fn name_table_pages(cache: u32) -> u32 {
    let each = cache.saturating_sub(1 + store::ANSWER_PAGES as u32) / 2;
    let room = each.saturating_sub(FIRST_PAGE).min(MOST_PAGES);
    if room == 0 { 0 } else { 1 << room.ilog2() }
}

/// Where a name can be in the table.
#[derive(Clone, Copy)]
struct Spot {
    hash: &'static Word<i32>,
    /// Or that it is empty, or was given up.
    cookie: &'static Word<i32>,
}
impl Spot {
    #[inline(always)]
    fn is_empty(self) -> bool {
        self.cookie.is(store::AWAY_EMPTY)
    }
    #[inline(always)]
    fn is_free(self) -> bool {
        self.is_empty() || self.cookie.is(store::AWAY_GIVEN_UP)
    }
}

#[derive(Clone, Copy)]
pub struct Table {
    directory: InodeId,
    /// The page with the numbers of the others, and how many those are.
    numbers: PageId,
    pages: u32,
}
impl Table {
    #[inline(always)]
    fn of(_: Quiet, directory: InodeId) -> Option<Table> {
        let numbers = directory.row().away().get()?;
        let pages = numbers.map().at(PAGES).raw().get() as u32;
        Some(Table {
            directory,
            numbers,
            pages,
        })
    }
    #[inline(always)]
    fn page(self, at: u32) -> PageId {
        match self.numbers.map().at(FIRST_PAGE + at).get() {
            Place::In(page) => page,
            Place::Hole | Place::OnDisk => self.is_torn(),
        }
    }
    #[cold]
    #[inline(never)]
    fn is_torn(self) -> ! {
        ground::broken(ground::Place::TornNameTable, self.directory.number())
    }
    #[inline(always)]
    fn spot(self, at: u32) -> Spot {
        let page = self.page(at / PLACES).map();
        let first = at % PLACES * store::AWAY_WORDS as u32;
        Spot {
            hash: page.at(first + store::AWAY_HASH as u32).raw(),
            cookie: page.at(first + store::AWAY_COOKIE as u32).raw(),
        }
    }
    /// The first one that `ends` the search, in the order in which a name with this hash looks for one. An empty one always does.
    #[inline(always)]
    fn search(self, hash: u32, mut ends: impl FnMut(Spot) -> bool) -> Spot {
        let (first, places) = (spread(hash), self.pages * PLACES);
        for step in 0..places {
            let spot = self.spot(first.wrapping_add(step) & (places - 1));
            if spot.is_empty() || ends(spot) {
                return spot;
            }
        }
        // It never gets that full.
        self.is_torn();
    }
    /// Whether this name is only on the disk.
    #[inline(always)]
    pub fn has(self, hash: u32, cookie: i32) -> bool {
        !self.search(hash, |spot| spot.cookie.is(cookie)).is_empty()
    }
}
/// Whether a lookup that missed in memory needs to ask the disk.
#[inline(never)]
pub fn has_hash(quiet: Quiet, directory: InodeId, hash: u32) -> bool {
    let Some(table) = Table::of(quiet, directory) else {
        ground::broken(ground::Place::TornNameTable, directory.number());
    };
    !table
        .search(hash, |spot| spot.hash.is(hash as i32) && !spot.is_free())
        .is_empty()
}
/// Whether so many places in use are not too many.
#[inline(always)]
fn has_room(pages: u32, used: u32) -> bool {
    used * store::AWAY_FULL_OF as u32 <= pages * PLACES * store::AWAY_FULL as u32
}
#[inline(always)]
fn is_directory(inode: InodeId, file: u32) -> bool {
    is_still(inode, file) && inode.row().mode().get().is(FileType::Dir)
}

// A new table

/// Takes `pages` free pages for a table, and one that has their numbers. With the first table come those that are kept for answers, see
/// `answers`. Answers the one with the numbers, or `ENOSPC` when there are fewer. What was in the others before is still there.
#[unsafe(no_mangle)]
pub extern "C" fn expect_away(caller: u32, pages: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    if !pages.is_power_of_two() || pages > MOST_PAGES {
        ground::trap();
    }
    lock::with(&mut outside, me, |locked| {
        if first_for_table(locked).is_some() {
            ground::trap();
        }
        let count = FIRST_PAGE + pages + kept_missing(locked.quiet());
        let numbers = hold_for_table(locked, count).ok_or(Errno::ENOSPC)?;
        numbers.bytes().put_word(PAGES * WORD, pages);
        let mut next = numbers.next();
        for at in FIRST_PAGE..FIRST_PAGE + pages {
            let page = taken(next);
            numbers.bytes().put_word(at * WORD, page.number());
            next = page.next();
        }
        Ok::<_, Refusal>(Done(numbers.number()))
    })
    .into()
}
/// The pages that were taken have all names of this directory that are only on the disk, `names` in number. From here on they are its
/// table, and those of the one before are free. Answers 0 when there is no such directory any more. Then the pages are still taken.
#[unsafe(no_mangle)]
pub extern "C" fn away_there(caller: u32, inode: i32, file: u32, names: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    let inode = inode_at(inode);
    edit(&mut outside, me, |edit| {
        let Some(first) = first_for_table(*edit) else {
            ground::trap();
        };
        if !is_directory(inode, file) {
            return Ok::<_, Refusal>(false);
        }
        let row = inode.row();
        let pages = first.bytes().word(PAGES * WORD);
        // Only this Worker changes how many these are. So a table that was made from another one shows here that the other one counts wrong.
        if names != names_away(inode) {
            ground::broken(ground::Place::TornNameTable, inode.number());
        }
        if !has_room(pages, names) {
            ground::trap();
        }
        edit.open(inode);
        free_pages(edit, inode);
        let numbers = first.give_to(*edit, inode, map_page::AWAY as u32, 0, None);
        let mut next = first.next();
        for at in FIRST_PAGE..FIRST_PAGE + pages {
            let page = taken(next);
            next = page.next();
            page.give_to(*edit, inode, (map_page::AWAY - at as i32) as u32, 0, None);
        }
        hold_none_for_table(*edit);
        if row.away().is(None) {
            table_there(*edit, next);
        }
        edit.set(row.away(), Some(numbers));
        edit.set(row.away_count(), names);
        edit.set(row.away_used(), names);
        edit.set(row.absent(), Absent::Some);
        Ok(true)
    })
    .into()
}
/// The next page of those that were taken.
#[inline(always)]
fn taken(next: Option<HeldPage>) -> HeldPage {
    next.unwrap_or_else(|| ground::broken(ground::Place::HeldPagesMissing, 0))
}
/// How many of its names are only on the disk.
#[inline(always)]
fn names_away(directory: InodeId) -> u32 {
    let row = directory.row();
    match row.absent().get() {
        Some(Absent::None) => 0,
        Some(Absent::All) => row.count().get(),
        Some(Absent::Some) => row.away_count().get(),
        None => ground::broken(ground::Place::TornNameTable, directory.number()),
    }
}
/// Nobody needs the pages that were taken for a table.
#[unsafe(no_mangle)]
pub extern "C" fn give_away_up(caller: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    lock::with(&mut outside, me, |locked| {
        give_up(locked);
        Ok::<_, Refusal>(())
    })
    .into()
}
#[inline(never)]
pub fn give_up(locked: Locked) {
    let mut unused = Unused::NONE;
    let mut next = first_for_table(locked);
    while let Some(page) = next {
        next = page.next();
        unused.add_held(locked, page);
    }
    unused.end(locked);
    hold_none_for_table(locked);
}

// The end of a table

/// The pages of its table are free, if it has one.
#[inline(never)]
fn free_pages(edit: Edit, directory: InodeId) {
    let Some(table) = Table::of(edit.quiet(), directory) else {
        return;
    };
    let mut unused = Unused::NONE;
    unused.add(*edit, table.numbers);
    for at in 0..table.pages {
        unused.add(*edit, table.page(at));
    }
    unused.end(*edit);
}
/// A directory of which no name is in memory has no table any more. Nobody can say then what is in it, unless it is empty. The next
/// file with this row has its pages where the words of a table are.
#[inline(never)]
pub fn lose_table(edit: Edit, directory: InodeId) {
    let row = directory.row();
    if row.away().is(None) {
        return;
    }
    let absent = match row.count().get() {
        0 => Absent::None,
        _ => Absent::All,
    };
    edit.open(directory);
    free_pages(edit, directory);
    table_gone(*edit);
    edit.set(row.away(), None);
    edit.set(row.away_count(), 0);
    edit.set(row.away_used(), 0);
    edit.set(row.absent(), absent);
}
/// Only a table with no resident names can leave. Under pressure, EAGAIN says
/// that all remaining names may leave. The Worker moves them in bounded parts.
#[unsafe(no_mangle)]
pub extern "C" fn let_away_go(
    caller: u32,
    inode: i32,
    file: u32,
    release_names: bool,
    keep: i32,
) -> Answer {
    let (me, mut outside) = begin(caller);
    let inode = inode_at(inode);
    edit(&mut outside, me, |edit| {
        let row = inode.row();
        if !is_directory(inode, file) || row.away().is(None) {
            return Ok::<_, Refusal>(Leaving::NotHere);
        }
        if !release_names && !row.first().is(None) {
            return Ok(Leaving::Stays);
        }
        if !super::names::may_all_go(row, InodeId::from_word(keep)) {
            return Ok(Leaving::Stays);
        }
        if !row.first().is(None) {
            return Err(Errno::EAGAIN.into());
        }
        edit.open_names(Names::Move, inode, inode);
        lose_table(edit, inode);
        Ok(Leaving::Gone)
    })
    .into()
}

// Single names

/// From here on this name is only on the disk. False when too many places are in use. Then nothing has changed, and the table has to be
/// made anew first.
#[inline(always)]
pub(super) fn add(edit: Edit, table: Table, hash: u32, cookie: i32) -> bool {
    let row = table.directory.row();
    let spot = table.search(hash, Spot::is_free);
    let used = row.away_used().get() + spot.is_empty() as u32;
    if !has_room(table.pages, used) {
        return false;
    }
    edit.set(spot.hash, hash as i32);
    edit.set(spot.cookie, cookie);
    edit.set(row.away_used(), used);
    edit.add(row.away_count(), 1);
    true
}
/// It comes into memory. False when it is not in the table.
#[inline(always)]
pub(super) fn remove(edit: Edit, table: Table, hash: u32, cookie: i32) -> bool {
    let spot = table.search(hash, |spot| spot.cookie.is(cookie));
    if spot.is_empty() {
        return false;
    }
    edit.set(spot.cookie, store::AWAY_GIVEN_UP);
    edit.add(table.directory.row().away_count(), -1);
    true
}

/// The cookies of the names with this hash that are only on the disk are on the stage, as many as it has room for. Answers how many.
#[unsafe(no_mangle)]
pub extern "C" fn find_away(caller: u32, inode: i32, file: u32, hash: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    let stage = me.area().disk_stage();
    let inode = inode_at(inode);
    lock::with(&mut outside, me, |locked| {
        let Some(table) = table_of(locked, inode, file) else {
            return Ok::<_, Refusal>(Done(0));
        };
        let mut count = 0;
        table.search(hash, |spot| {
            if spot.hash.is(hash as i32) && !spot.is_free() {
                stage.put_word(count * WORD, spot.cookie.get() as u32);
                count += 1;
            }
            count == stage.len() / WORD
        });
        Ok(Done(count))
    })
    .into()
}
#[inline(always)]
pub fn table_of(locked: Locked, inode: InodeId, file: u32) -> Option<Table> {
    if !is_directory(inode, file) {
        return None;
    }
    Table::of(locked.quiet(), inode)
}
