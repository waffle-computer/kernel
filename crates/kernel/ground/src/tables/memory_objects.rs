//! Files with seals or mappings. A file and its parts share one pool.
use crate::abi::layout::{MemoryObjectKind, memory_object, region};
use crate::free::{HasState, Table};
use crate::ids::{EntryId, InodeId, MemoryObjectId};
use crate::rows::{row, row_at};
use crate::word::{OrZero, Word};

row! {
    MemoryObject at memory_object, memory_object::WORDS, aligned 4 {
        kind: Word<MemoryObjectKind> = KIND;
        file: Word<OrZero<InodeId>> = FILE;
        seals: Word<u32> = SEALS;
        /// A NUL-terminated chain of name pieces for a memfd. Other files have none.
        name: Word<OrZero<EntryId>> = NAME;
        parts: Word<OrZero<MemoryObjectId>> = PARTS;
        writers: Word<u32> = WRITERS;
        waiters: Word<u32> = WAITERS;
        turns: Word<u32> = TURNS;
    }
}
impl Table for MemoryObjectId {
    type Row = MemoryObject;
    #[inline(always)]
    fn row(self) -> &'static MemoryObject {
        const WORD: u32 = size_of::<u32>() as u32;
        const { assert!(memory_object::WORDS == region::MEMORY_OBJECT_WORDS as u32 * WORD) };
        // SAFETY: the fixed region has MOST such rows and the id is below MOST.
        unsafe { row_at(region::MEMORY_OBJECT_BASE as u32 * WORD, self.index()) }
    }
}
impl HasState for MemoryObjectId {
    #[inline(always)]
    fn is_free(self) -> bool {
        self.row().kind().is(MemoryObjectKind::Free)
    }
}
