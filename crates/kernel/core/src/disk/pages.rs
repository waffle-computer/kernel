//! What becomes of the pages that the disk Worker has frozen, once it is done with them.
use super::{Done, WORD, begin};
use crate::pages::release_page;
use abi::layout::page_state;
use abi::{Answer, Refusal};
use ground::edit::{Edit, edit};
use ground::ids::PageId;
use ground::tables::store::head;
use ground::word::Named;

/// A page and the place where it is now, or 0 when it could not be written.
const SETTLED: u32 = 2 * WORD;
/// So many of them are written down before the change.
const AT_ONCE: u32 = 64;

/// The disk Worker is done with the first `count` pages on the stage. Programs may change them in place again, and they may leave
/// memory. Those that could not be written have changed again. Answers how many of them nobody wants any more, because their file has
/// changed meanwhile. The places of these are on the stage then: a save has to keep them until the next one, which says so.
#[unsafe(no_mangle)]
pub extern "C" fn settle_pages(caller: u32, count: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    let stage = me.area().disk_stage();
    // The stage refuses more than it has.
    let given = stage.part(0, count.saturating_mul(SETTLED));
    edit(&mut outside, me, |edit| {
        let mut unwanted = 0;
        for at in 0..count {
            let words = given.part(at * SETTLED, SETTLED);
            let place = words.word(WORD);
            let Some(page) = PageId::from_word(words.word(0) as i32) else {
                ground::trap();
            };
            if !settle(edit, page, place as i32) {
                stage.put_word(unwanted * WORD, place);
                unwanted += 1;
            }
            if at % AT_ONCE == AT_ONCE - 1 {
                edit.savepoint();
            }
        }
        Ok::<_, Refusal>(Done(unwanted))
    })
    .into()
}
/// Whether its file still has it.
#[inline(always)]
fn settle(edit: Edit, page: PageId, place: i32) -> bool {
    let row = page.row();
    let state = row.state().get();
    if state & page_state::FROZEN == 0 {
        ground::broken(ground::Place::PageNotFrozen, page.number());
    }
    if state & page_state::DROPPED != 0 {
        edit.set_hot(row.state(), 0);
        release_page(edit, page);
        return false;
    }
    if place != 0 {
        edit.set_hot(row.state(), 0);
        edit.set_hot(row.place(), place);
        return true;
    }
    let head = head();
    edit.set_hot(row.state(), page_state::DIRTY);
    edit.set_hot(row.next_dirty(), head.dirty_pages().get());
    edit.set_hot(head.dirty_pages(), page.word());
    edit.add_hot(head.dirty_page_count(), 1);
    true
}
