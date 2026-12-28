//! What is left in the tables when the disk Worker is gone for good. Nothing is saved or brought any more, but whatever is in memory
//! can still be used.
use super::aside::stay;
use super::names::{give_back, show_names};
use crate::calls;
use crate::long_writes::free_held;
use abi::{Answer, Refusal};
use ground::edit::edit;
use ground::ids::Owner;
use ground::tables::store::head;

/// After `take_over`: the names that were coming are nobody's, so their rows are free again. When all had come and some can be found
/// already, the others follow, because nobody else would bring them. Names that were leaving stay where they are, and whoever looks
/// for one of the others hears that the disk is gone. A page of a file in memory that was to leave stays too, and one that was coming
/// is free again.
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
        Ok::<_, Refusal>(())
    })
    .into()
}
