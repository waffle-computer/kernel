//! What the disk Worker does in the tables. TypeScript decides when and what: it saves, reads and writes the file, and has the tree
//! and the log. Each function here is one stretch for which it needs the lock.
//!
//! What such a call is given beside a few numbers is on the disk Worker's own stage, and so is what it answers.
use crate::calls;
use crate::waits::wake_waiters;
use abi::{Answer, Refusal, Small};
use ground::Cut;
use ground::ids::Owner;
use ground::lock::{self, Outside};
use ground::tables::files::mask_words;
use ground::tables::global;

mod answers;
mod aside;
mod away;
mod cache;
mod kept;
mod listings;
mod lost;
mod names;
mod pages;
mod records;
mod take;
mod unsaved;

pub use answers::{Part, answer_to};
pub use away::{has_hash, name_table_pages};
pub use cache::MOST_EXPECTED;
pub use kept::{answer_over, keep_pages, pages_over, pages_unneeded};
pub use names::is_coming;

const WORD: u32 = 4;

/// How many of what a call was asked for it has done.
struct Done(u32);
impl Small for Done {
    #[inline(always)]
    fn small(self) -> u32 {
        self.0
    }
}

/// The start of one of these calls. Nobody else may make them: another Worker remembers paths where the stage is.
#[inline(always)]
fn begin(caller: u32) -> (Owner, Outside) {
    let (me, outside) = calls::begin(caller);
    if me.worker != Owner::DISK {
        ground::trap();
    }
    (me.worker, outside)
}

/// The disk Worker has answered somebody, so all that wait for it look again. It writes an answer before it calls this, and whoever
/// waits puts itself on the list before it looks for the answer. So one of the two sees the other, and most of the time nobody is
/// there and nobody needs the lock.
#[unsafe(no_mangle)]
pub extern "C" fn disk_answered(caller: u32) -> Answer {
    let (me, mut outside) = begin(caller);
    let waiting = &global::disk_wait().waiting;
    if (0..mask_words()).all(|part| waiting.at(part).load() == 0) {
        return Answer::DONE;
    }
    lock::with(&mut outside, me, |locked| {
        wake_waiters(locked, global::disk_wait());
        Ok::<_, Refusal>(())
    })
    .into()
}
