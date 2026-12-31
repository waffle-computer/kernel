//! Pages of files in memory for which the cache has no room. TypeScript keeps their bytes in the disk Worker's own memory, each at a
//! place. The file names that place below zero, where a saved file names a block, so whoever needs the page asks the disk Worker.
//!
//! The bytes are copied without the lock, so each way has two calls. Only the disk Worker gives places out and takes them back.
//! Between its two calls a file can lose its place, but none can get it.
use super::cache::{MOST_EXPECTED, block_of, inode_at};
use super::{Done, WORD, begin};
use crate::pages::{pages_of, release_page, word_of};
use abi::layout::{Errno, FileType, page_state, store};
use abi::{Answer, Refusal};
use ground::edit::{Edit, edit};
use ground::held_pages::{Unused, Wanted, first_held, has_held, hold, hold_none, next_aside};
use ground::ids::PageId;
use ground::tables::store::{Inode, Place, head};

/// The number of a page, which one of its file it is, and its place.
const EXPECTED: u32 = 3 * WORD;
/// The row of a file, a page of it, and the place that it had.
const KEPT: u32 = 3 * WORD;

/// Whether the row has a file in memory. By now it can have anything.
#[inline(always)]
fn is_in_memory(row: &Inode) -> bool {
    !row.volume().is(store::FIRST_VOLUME) && row.mode().get().is(FileType::File)
}

/// For each page that `let_pages_go` has named, its place is on the stage, or 0 when it has to stay. Answers how many of the places
/// nobody wants, because the file has changed meanwhile. These are on the stage then.
#[unsafe(no_mangle)]
pub extern "C" fn settle_aside(caller: u32, count: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    let stage = me.area().disk_stage();
    let places = stage.part(0, count.saturating_mul(WORD));
    edit(&mut outside, me, |edit| {
        let mut unwanted = 0;
        for at in 0..count {
            let place = places.word(at * WORD);
            let Some(page) = next_aside(*edit) else {
                ground::trap();
            };
            if !settle(edit, page, place as i32) && place != 0 {
                stage.put_word(unwanted * WORD, place);
                unwanted += 1;
            }
            edit.savepoint();
        }
        Ok::<_, Refusal>(Done(unwanted))
    })
    .into()
}
/// Whether its file still has it. With 0 it stays in memory.
#[inline(always)]
fn settle(edit: Edit, page: PageId, place: i32) -> bool {
    let row = page.row();
    let is_dropped = row.state().get() & page_state::DROPPED != 0;
    edit.set(row.state(), 0);
    if is_dropped {
        release_page(edit, page);
        return false;
    }
    if place == 0 {
        return true;
    }
    let Some(inode) = row.inode().get() else {
        ground::broken(ground::Place::PageWithoutInode, page.number());
    };
    let word = word_of(inode.row(), row.index().get() as u32);
    let Some(word) = word.filter(|word| word.get() == Place::In(page)) else {
        ground::broken(ground::Place::PageOutsideItsFile, page.number());
    };
    edit.open(inode);
    edit.set(word.raw(), place.wrapping_neg());
    release_page(edit, page);
    true
}
/// The disk Worker is gone, and nobody has the bytes of these pages but they themselves.
#[inline(always)]
pub fn stay(edit: Edit) {
    while let Some(page) = next_aside(*edit) {
        settle(edit, page, 0);
        edit.savepoint();
    }
}

/// Takes free pages for those of `most` pages of a file from `first` on that have a place. Which ones these are is on the stage then.
/// Answers how many.
#[unsafe(no_mangle)]
pub extern "C" fn expect_aside(caller: u32, inode: i32, first: u32, most: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    let stage = me.area().disk_stage();
    let row = inode_at(inode).row();
    if has_held(me) {
        ground::trap();
    }
    edit(&mut outside, me, |edit| {
        if !is_in_memory(row) {
            return Ok(Done(0));
        }
        let left = head().pages_left().get().max(0) as u32;
        let end = pages_of(row.size().get()).min(first.saturating_add(most.min(MOST_EXPECTED)));
        let mut count = 0;
        for index in first..end {
            let Some(place) = block_of(row, index) else {
                continue;
            };
            if count == left {
                if index == first {
                    return Err(Refusal::from(Errno::ENOSPC));
                }
                break;
            }
            let words = stage.part(count * EXPECTED, EXPECTED);
            words.put_word(WORD, index);
            words.put_word(2 * WORD, place as u32);
            count += 1;
        }
        if count == 0 {
            return Ok(Done(0));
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
        for at in 0..count {
            let Some(page) = next else {
                ground::broken(ground::Place::HeldPagesMissing, 0);
            };
            stage.put_word(at * EXPECTED, page.number());
            next = page.next();
        }
        Ok(Done(count))
    })
    .into()
}
/// These pages have their bytes now, and the stage is as `expect_aside` has left it. Each goes to its file, if that still names the
/// same place. The others are free again: whoever has cut them off has counted their places. Answers how many have come. Their places
/// are on the stage then, and nobody needs them any more.
#[unsafe(no_mangle)]
pub extern "C" fn aside_arrived(caller: u32, inode: i32) -> Answer {
    let (me, mut outside) = begin(caller);
    let stage = me.area().disk_stage();
    let inode = inode_at(inode);
    edit(&mut outside, me, |edit| {
        let row = inode.row();
        let mut unused = Unused::NONE;
        let mut next = first_held(*edit, me);
        let (mut at, mut arrived) = (0, 0);
        while let Some(held) = next {
            next = held.next();
            let words = stage.part(at * EXPECTED, EXPECTED);
            let (index, place) = (words.word(WORD), words.word(2 * WORD) as i32);
            let is_wanted = is_in_memory(row) && block_of(row, index) == Some(place);
            match word_of(row, index).filter(|_| is_wanted) {
                None => unused.add_held(*edit, held),
                Some(word) => {
                    edit.open(inode);
                    let page = held.give_to(*edit, inode, index, 0, None);
                    // The read that has asked for it doesn't count as another use.
                    page.row().used().put(-1);
                    edit.set(word, Place::In(page));
                    stage.put_word(arrived * WORD, place as u32);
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

/// Which of `count` places no file names any more. They are on the stage, each with the page that it was given for, and in the end
/// only those that are lost. What programs have counted until now is forgotten with the first part, when `is_first` isn't 0.
#[unsafe(no_mangle)]
pub extern "C" fn which_are_lost(caller: u32, count: u32, is_first: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    let stage = me.area().disk_stage();
    let kept = stage.part(0, count.saturating_mul(KEPT));
    edit(&mut outside, me, |edit| {
        if is_first != 0 {
            edit.set(head().places_lost(), 0);
        }
        let mut lost = 0;
        for at in 0..count {
            let words = kept.part(at * KEPT, KEPT);
            let place = words.word(2 * WORD);
            let row = inode_at(words.word(0) as i32).row();
            let is_named =
                is_in_memory(row) && block_of(row, words.word(WORD)) == Some(place as i32);
            if !is_named {
                stage.put_word(lost * WORD, place);
                lost += 1;
            }
        }
        Ok::<_, Refusal>(Done(lost))
    })
    .into()
}
