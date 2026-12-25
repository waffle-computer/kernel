//! Commands and apps that the page has started. Each is its first process and all that came of it, whatever group or session
//! they went to.
use super::processes::Pid;
use crate::abi::layout::{app, feature};
use crate::ids::{AppId, Slot};
use crate::rows::{row, row_at};
use crate::word::Word;

const WORD: u32 = 4;

row! {
    App at app, app::WORDS, aligned 4 {
        /// The number of its first process, which nobody else gets as long as one of them is left. 0 in a free row.
        first: Word<Pid> = FIRST;
        /// The process that started it, which hears when the last one has ended.
        owner: Word<Slot> = OWNER;
        /// How many of its processes have not ended.
        left: Word<u32> = LEFT;
        /// Its first program does not run yet.
        begins: Word<bool> = BEGINS;
    }
}
impl AppId {
    #[inline(always)]
    pub fn row(self) -> &'static App {
        // SAFETY: every memory has `MAX_APPS` rows there, and the number of an app is below that.
        unsafe { row_at(feature::APP_BASE as u32 * WORD, self.index()) }
    }
}
