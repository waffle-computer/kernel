//! What is left in the tables when the disk Worker is gone for good. Nothing is saved or brought any more, but whatever is in memory
//! can still be used.
use super::answers;
use super::aside::stay;
use super::away::give_up;
use super::names::{give_back, show_names};
use crate::calls;
use crate::long_writes::free_held;
use crate::pages::release_page;
use abi::layout::page_state;
use abi::{Answer, Refusal};
use ground::edit::{Edit, edit};
use ground::ids::{Owner, PageId};
use ground::tables::store::{head, page_count};
use ground::word::Named;

/// After `take_over`: the names that were coming are nobody's, so their rows are free again. When all had come and some can be found
/// already, the others follow, because nobody else would bring them. Names that were leaving stay where they are, and whoever looks
/// for one of the others hears that the disk is gone. A page of a file in memory that was to leave stays too, and one that was coming
/// is free again. So are those of a table that was being filled, and of each answer about the names of a directory.
#[unsafe(no_mangle)]
pub extern "C" fn lose_disk(caller: u32) -> Answer {
    let (me, mut outside) = calls::begin(caller);
    edit(&mut outside, me.worker, |edit| {
        match head().coming_in().get() {
            Some(directory) => show_names(edit, directory),
            None => give_back(edit),
        }
        stay(edit);
        free_held(*edit, Owner::DISK);
        give_up(*edit);
        answers::end_all(*edit);
        end_save(edit);
        crate::mappings::disk::lost(edit);
        Ok::<_, Refusal>(())
    })
    .into()
}

/// A save can stop before it publishes its list, or after it has returned some of the pages. Only the marks left in the cache
/// tell which ones it still held. Those still in a file keep their bytes until the file gives them back.
#[inline(always)]
fn end_save(edit: Edit) {
    let high = head().page_high().get().min(page_count());
    for page in (1..high).filter_map(|number| PageId::from_word(number as i32)) {
        let row = page.row();
        let state = row.state().get();
        if state & page_state::FROZEN == 0 {
            continue;
        }
        edit.set(row.state(), 0);
        if state & page_state::DROPPED != 0 {
            release_page(edit, page);
        }
        edit.savepoint();
    }
}
