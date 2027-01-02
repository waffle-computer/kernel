//! Pages that are saved leave memory, and come back when a program needs them. So do the pages of the maps that name them.
//! TypeScript says which ones, and reads and checks what comes from the disk. A page that is on its way back belongs to no file, so
//! nobody can see it before it has its bytes.
use super::kept::PagesKept;
use super::records::number_of;
use super::{Done, WORD, begin};
use crate::pages::{first_behind, missing_map, release_page, word_of, word_of_map};
use abi::layout::{Errno, FileType, area, map_page, store};
use abi::{Answer, Refusal};
use ground::Cut;
use ground::edit::{Edit, edit};
use ground::held_pages::{Aside, Unused, Wanted, first_held, has_held, hold, hold_none};
use ground::ids::{InodeId, PageId};
use ground::tables::store::{Inode, Mode, PAGE_BYTES, PAGE_WORDS, Place, head};
use ground::word::{Named, Word};

/// So many pages of files in memory are named in one call. Somebody has to copy each.
const ASIDE_AT_ONCE: u32 = 64;
/// Behind their numbers on the stage is a bit for each page.
const BITS: u32 = ASIDE_AT_ONCE * WORD;
/// So many pages can come at once.
pub const MOST_EXPECTED: u32 = 64;

/// Looks at the pages behind `hand`, but at no more than `most` and only until `enough` are free. What is saved leaves memory, if
/// nobody has used it since the last look and it doesn't stay [for somebody](PagesKept). A page of a file in memory is frozen, and
/// [`settle_aside`](super::aside) says what becomes of it. Answers at how many it has looked. The rest is in `PagesGone`.
#[unsafe(no_mangle)]
pub extern "C" fn let_pages_go(caller: u32, hand: u32, most: u32, enough: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    let area = me.area();
    if has_held(me) {
        ground::trap();
    }
    edit(&mut outside, me, |edit| {
        let mut frozen = Aside::NONE;
        let spare = area.disk_stage().part(BITS, area::DISK_STAGE_BYTES - BITS);
        let stay = PagesKept::now(edit.quiet(), spare);
        let (mut hand, mut seen, mut gone, mut aside, mut kept) = (hand, 0, 0, 0, 0);
        while seen < most
            && aside < ASIDE_AT_ONCE
            && head().pages_left().get() + (aside as i32) < enough as i32
        {
            seen += 1;
            hand += 1;
            if hand >= head().page_high().get() {
                hand = 1;
            }
            // There is no page 0.
            let Some(page) = PageId::from_word(hand as i32) else {
                continue;
            };
            match let_go(edit, page, stay) {
                Fate::Stays => continue,
                Fate::IsKept => {
                    kept += 1;
                    continue;
                }
                Fate::CouldLeave => {
                    frozen.add(*edit, page);
                    area.disk_stage().put_word(aside * WORD, hand);
                    aside += 1;
                }
                Fate::Gone => gone += 1,
                Fate::MapGone => {}
            }
            edit.savepoint();
        }
        let said = area.pages_gone();
        said.hand().put(hand);
        said.gone().put(gone);
        said.aside().put(aside);
        said.kept().put(kept);
        Ok::<_, Refusal>(Done(seen))
    })
    .into()
}
enum Fate {
    Stays,
    /// It could leave, but for whoever has asked for it.
    IsKept,
    Gone,
    MapGone,
    /// It is of a file in memory, so somebody has to keep its bytes first.
    CouldLeave,
}
#[inline(always)]
fn let_go(edit: Edit, page: PageId, stay: PagesKept) -> Fate {
    let row = page.row();
    // A page that some Worker holds has none.
    let Some(inode) = row.inode().get() else {
        return Fate::Stays;
    };
    if row.index().get() < 0 {
        return let_map_go(edit, page, inode);
    }
    let file = inode.row();
    let is_saved = file.volume().is(store::FIRST_VOLUME);
    let place = row.place().get();
    if !row.state().is(0) || (place == 0 && is_saved) {
        return Fate::Stays;
    }
    if row.used().get() > 0 {
        row.used().put(0);
        return Fate::Stays;
    }
    let is_here = |word: &&'static Word<Place>| word.get() == Place::In(page);
    if !is_saved {
        // A free page still says whose it was, and that row may be anything by now.
        let is_in_file = file.mode().get().is(FileType::File)
            && word_of(file, row.index().get() as u32)
                .filter(is_here)
                .is_some();
        return match is_in_file {
            true if stay.has(page) => Fate::IsKept,
            true => Fate::CouldLeave,
            false => Fate::Stays,
        };
    }
    let Some(word) = word_of(file, row.index().get() as u32).filter(is_here) else {
        ground::broken(ground::Place::PageOutsideItsFile, page.number());
    };
    if stay.has(page) {
        return Fate::IsKept;
    }
    edit.open(inode);
    edit.set(word.raw(), -place);
    release_page(edit, page);
    Fate::Gone
}
/// One can leave when no page that it names is in memory, and the tree has all that it says: nothing was cut off since the last save.
#[inline(always)]
fn let_map_go(edit: Edit, page: PageId, inode: InodeId) -> Fate {
    // The table of a directory goes in another way, see `away`.
    if page.row().index().get() <= map_page::AWAY {
        return Fate::Stays;
    }
    let file = inode.row();
    // The tree knows other files by the numbers of those in memory.
    if !file.volume().is(store::FIRST_VOLUME)
        || !file.dirty().is(0)
        || !file.cut().is(store::NO_CUT as u32)
    {
        return Fate::Stays;
    }
    // One that is free still says which one it was.
    let word = word_of_map(file, page.row().index().get());
    let Some(word) = word.filter(|word| word.get() == Place::In(page)) else {
        return Fate::Stays;
    };
    let names_one = |at: u32| matches!(page.map().at(at).get(), Place::In(_));
    if (0..PAGE_WORDS).any(names_one) {
        return Fate::Stays;
    }
    edit.open(inode);
    edit.set(word, Place::OnDisk);
    release_page(edit, page);
    Fate::MapGone
}

// All pages of a file whose names leave

/// Whether all pages of a file are on disk. Those of its map have no place there, but can be made again.
#[inline(never)]
pub fn is_saved(row: &'static Inode) -> bool {
    if !row.mode().get().is(FileType::File) {
        return true;
    }
    for at in 0..store::DIRECT_PAGES as u32 {
        if !is_page_saved(row.direct().at(at)) {
            return false;
        }
    }
    let Place::In(maps) = row.double().get() else {
        return is_map_saved(row.indirect());
    };
    for at in 0..PAGE_WORDS {
        if !is_map_saved(maps.map().at(at)) {
            return false;
        }
    }
    maps.row().state().is(0) && is_map_saved(row.indirect())
}
/// One page of the map with all that it names.
#[inline(never)]
fn is_map_saved(word: &Word<Place>) -> bool {
    let Place::In(map) = word.get() else {
        return true;
    };
    for at in 0..PAGE_WORDS {
        if !is_page_saved(map.map().at(at)) {
            return false;
        }
    }
    map.row().state().is(0)
}
#[inline(always)]
fn is_page_saved(word: &Word<Place>) -> bool {
    match word.get() {
        Place::In(page) => page.row().state().is(0) && !page.row().place().is(0),
        Place::Hole | Place::OnDisk => true,
    }
}
/// Takes all pages of a file from memory that [`is_saved`]. The file is whole after each step.
#[inline(never)]
pub fn pages_leave(edit: Edit, inode: InodeId) {
    let row = inode.row();
    if !row.mode().get().is(FileType::File) {
        return;
    }
    edit.open(inode);
    for at in 0..store::DIRECT_PAGES as u32 {
        page_leaves(edit, row.direct().at(at));
    }
    map_leaves(edit, inode, row.indirect());
    let Place::In(maps) = row.double().get() else {
        return;
    };
    for at in 0..PAGE_WORDS {
        map_leaves(edit, inode, maps.map().at(at));
    }
    edit.open(inode);
    edit.set(row.double(), Place::OnDisk);
    release_page(edit, maps);
    edit.savepoint();
}
/// One page of the map, and before it all that it names.
#[inline(never)]
fn map_leaves(edit: Edit, inode: InodeId, word: &Word<Place>) {
    let Place::In(map) = word.get() else {
        return;
    };
    edit.open(inode);
    for at in 0..PAGE_WORDS {
        page_leaves(edit, map.map().at(at));
    }
    edit.set(word, Place::OnDisk);
    release_page(edit, map);
    edit.savepoint();
}
#[inline(always)]
fn page_leaves(edit: Edit, word: &Word<Place>) {
    if let Place::In(page) = word.get() {
        edit.set(word.raw(), -page.row().place().get());
        release_page(edit, page);
    }
}

/// The inode that TypeScript names by its row.
#[inline(always)]
pub fn inode_at(row: i32) -> InodeId {
    InodeId::from_word(row).unwrap_or_else(|| ground::trap())
}
/// Whether the row still has the saved file with this number. No other one ever gets it, but a free row still says it.
#[inline(always)]
pub fn is_still(inode: InodeId, file: u32) -> bool {
    let row = inode.row();
    let is_saved = row.volume().is(store::FIRST_VOLUME) && !row.mode().is(Mode::FREE);
    is_saved && number_of(inode) == file
}
/// Where a page is on disk, or nothing. Of a file in memory it is the place where the disk Worker keeps it.
#[inline(always)]
pub fn block_of(row: &'static Inode, index: u32) -> Option<i32> {
    let place = word_of(row, index)?.raw().get();
    (place < 0).then_some(place.wrapping_neg())
}

/// Takes free pages for those of a file from `first` on that are only on disk and follow each other there, but no more than `most`.
/// Their numbers are on the stage then. Answers how many these are. 0 is for a page that nobody has to read, or whose map has to be
/// brought first, see `PagesExpected`.
#[unsafe(no_mangle)]
pub extern "C" fn expect_pages(caller: u32, inode: i32, first: u32, most: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    let area = me.area();
    let inode = inode_at(inode);
    if has_held(me) {
        ground::trap();
    }
    edit(&mut outside, me, |edit| {
        let said = area.pages_expected();
        let row = inode.row();
        said.map().put(0);
        said.file().put(number_of(inode));
        // The disk Worker has looked whose row it is without the lock. A file in memory can have got it since, and its map names other
        // places.
        if !row.volume().is(store::FIRST_VOLUME) {
            return Ok(Done(0));
        }
        if let Some(map) = missing_map(row, first) {
            said.map().put(map);
            return Ok(Done(0));
        }
        let Some(block) = block_of(row, first) else {
            return Ok(Done(0));
        };
        said.block().put(block);
        let left = head().pages_left().get().max(0) as u32;
        let most = most.min(MOST_EXPECTED).min(left);
        let follows = |at: u32| block_of(row, first + at) == Some(block + at as i32);
        let count = (0..most).find(|&at| !follows(at)).unwrap_or(most);
        if count == 0 {
            return Err(Refusal::from(Errno::ENOSPC));
        }
        let wanted = Wanted {
            count,
            least: count,
            may_be_on_list: false,
            left: 0,
            may_take: 0,
        };
        if hold(*edit, wanted).is_none() {
            ground::broken(ground::Place::FreePagesMissing, 0);
        }
        let mut next = first_held(*edit, me);
        let mut at = 0;
        while let Some(page) = next {
            area.disk_stage().put_word(at * WORD, page.number());
            next = page.next();
            at += 1;
        }
        Ok(Done(count))
    })
    .into()
}
/// The first `count` of the pages that were expected have their bytes now. Each goes to its file, if that still wants it. The others
/// are free again. Answers how many have come.
#[unsafe(no_mangle)]
pub extern "C" fn pages_arrived(
    caller: u32,
    inode: i32,
    file: u32,
    first: u32,
    block: i32,
    count: u32,
) -> Answer {
    let (me, mut outside) = begin(caller);
    let inode = inode_at(inode);
    edit(&mut outside, me, |edit| {
        let row = inode.row();
        let count = if is_still(inode, file) { count } else { 0 };
        let mut unused = Unused::NONE;
        let mut next = first_held(*edit, me);
        let (mut at, mut arrived) = (0, 0);
        while let Some(held) = next {
            next = held.next();
            // Cut off, replaced or brought already: whoever has asked looks again.
            let is_wanted = at < count && block_of(row, first + at) == Some(block + at as i32);
            match word_of(row, first + at).filter(|_| is_wanted) {
                None => unused.add_held(*edit, held),
                Some(word) => {
                    edit.open(inode);
                    let page = held.give_to(*edit, inode, first + at, 0, None);
                    edit.set(page.row().place(), block + at as i32);
                    // The read that has asked for it doesn't count as another use.
                    page.row().used().put(-1);
                    edit.set(word, Place::In(page));
                    arrived += 1;
                }
            }
            at += 1;
        }
        hold_none(*edit, me);
        unused.end(*edit);
        Ok::<_, Refusal>(Done(arrived))
    })
    .into()
}

/// A page of the map of a file is on the stage, as the tree has it.
#[unsafe(no_mangle)]
pub extern "C" fn put_map(caller: u32, inode: i32, file: u32, map: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    let entries = me.area().disk_stage().part(0, PAGE_BYTES);
    let inode = inode_at(inode);
    if has_held(me) {
        ground::trap();
    }
    edit(&mut outside, me, |edit| {
        let row = inode.row();
        // Cut off meanwhile.
        let is_missing = |word: &&'static Word<Place>| word.get() == Place::OnDisk;
        let word = word_of_map(row, map).filter(is_missing);
        let Some(word) = word.filter(|_| is_still(inode, file)) else {
            return Ok(());
        };
        let wanted = Wanted {
            count: 1,
            least: 1,
            may_be_on_list: false,
            left: 0,
            may_take: 0,
        };
        hold(*edit, wanted).ok_or(Errno::ENOSPC)?;
        let Some(held) = first_held(*edit, me) else {
            ground::broken(ground::Place::HeldPagesMissing, 0);
        };
        let cut = row.cut().get();
        for entry in 0..PAGE_WORDS {
            let place = entries.word(entry * WORD);
            if place as i32 > 0 {
                ground::trap();
            }
            // The tree still has what was cut off since the last save.
            let is_there = first_behind(map, entry) < cut;
            let place = if is_there { place } else { 0 };
            held.bytes().put_word(entry * WORD, place);
        }
        let page = held.give_to(*edit, inode, map as u32, 0, None);
        hold_none(*edit, me);
        edit.open(inode);
        edit.set(word, Place::In(page));
        Ok::<_, Refusal>(())
    })
    .into()
}
